import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolveAgentPath } from './toolExec.js';

export type TrackedFileKind = 'file' | 'project_rules';
export type StaleFileStatus = 'modified' | 'deleted' | 'unreadable';

export interface StaleFileEntry {
    path: string;
    displayPath: string;
    kind: TrackedFileKind;
    status: StaleFileStatus;
    detail?: string;
}

interface StatSnapshot {
    ino: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
}

interface TrackedEntry {
    absPath: string;
    displayPath: string;
    kind: TrackedFileKind;
    knownHash: string;
    stat: StatSnapshot | null;
    recordedAtMs: number;
}

export interface FileFreshnessOptions {
    maxTracked?: number;
    maxReminderItems?: number;
    fastPathGraceMs?: number;
    maxHashBytes?: number;
    now?: () => number;
}

const DEFAULT_MAX_TRACKED = 200;
const DEFAULT_MAX_REMINDER_ITEMS = 20;
const DEFAULT_FAST_PATH_GRACE_MS = 2_000;
const DEFAULT_MAX_HASH_BYTES = 8 * 1024 * 1024;

function isNotFoundError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
}

function statSnapshotOf(st: { ino: number; size: number; mtimeMs: number; ctimeMs: number }): StatSnapshot {
    return { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
}

/**
 * 跟踪单次 Run 内模型已读取的文件（及注入的 AGENTS.md 项目规则）版本。
 * 每轮模型请求前核对磁盘现状：若文件被外部或 bash 命令修改/删除，生成临时提醒注入本次上下文；
 * 模型重新 read_file、经 write_file 更新或 delete_file 删除后自动消除过期状态。
 */
export class FileFreshnessTracker {
    private readonly workspaceRoot: string;
    private readonly maxTracked: number;
    private readonly maxReminderItems: number;
    private readonly fastPathGraceMs: number;
    private readonly maxHashBytes: number;
    private readonly now: () => number;
    private readonly entries = new Map<string, TrackedEntry>();

    constructor(workspaceRoot: string, opts: FileFreshnessOptions = {}) {
        this.workspaceRoot = workspaceRoot;
        this.maxTracked = Math.max(1, opts.maxTracked ?? DEFAULT_MAX_TRACKED);
        this.maxReminderItems = Math.max(1, opts.maxReminderItems ?? DEFAULT_MAX_REMINDER_ITEMS);
        this.fastPathGraceMs = Math.max(0, opts.fastPathGraceMs ?? DEFAULT_FAST_PATH_GRACE_MS);
        this.maxHashBytes = Math.max(1024, opts.maxHashBytes ?? DEFAULT_MAX_HASH_BYTES);
        this.now = opts.now ?? (() => Date.now());
    }

    get size(): number {
        return this.entries.size;
    }

    private resolveSafe(inputPath: string): string | null {
        if (!inputPath || inputPath.includes('\0')) return null;
        try {
            return resolveAgentPath(this.workspaceRoot, inputPath);
        } catch {
            return null;
        }
    }

    private evictIfNeeded(): void {
        while (this.entries.size > this.maxTracked) {
            let victimKey: string | null = null;
            for (const [key, entry] of this.entries) {
                if (entry.kind !== 'project_rules') {
                    victimKey = key;
                    break;
                }
            }
            if (!victimKey) victimKey = this.entries.keys().next().value ?? null;
            if (!victimKey) break;
            this.entries.delete(victimKey);
        }
    }

    /** 记录或刷新模型已观测到的文件哈希（read_file / write_file / 启动注入的 AGENTS.md）。 */
    async track(inputPath: string, hash: string, opts?: { displayPath?: string; kind?: TrackedFileKind }): Promise<void> {
        if (!hash) return;
        const absPath = this.resolveSafe(inputPath);
        if (!absPath) return;
        const existing = this.entries.get(absPath);
        const kind = opts?.kind ?? existing?.kind ?? 'file';
        const displayPath = opts?.displayPath || existing?.displayPath || inputPath;
        let snapshot: StatSnapshot | null = null;
        try {
            const st = await stat(absPath);
            if (st.isFile()) snapshot = statSnapshotOf(st);
        } catch {
            // 无法 stat 时保留 null，后续 checkStale 将重新核对磁盘
        }
        // 删除后重插以维持 LRU 顺序
        this.entries.delete(absPath);
        this.entries.set(absPath, {
            absPath,
            displayPath,
            kind,
            knownHash: hash,
            stat: snapshot,
            recordedAtMs: this.now(),
        });
        this.evictIfNeeded();
    }

    /** 取消跟踪（delete_file 成功，或模型重读已删除文件并收到 NOT_FOUND）。 */
    untrack(inputPath: string): void {
        const absPath = this.resolveSafe(inputPath);
        if (!absPath) return;
        this.entries.delete(absPath);
    }

    /** 检查全部已跟踪文件，返回当前已过期（被修改/删除/不可读）的条目；永不抛错。 */
    async checkStale(): Promise<StaleFileEntry[]> {
        if (this.entries.size === 0) return [];
        const currentNow = this.now();
        const stale: StaleFileEntry[] = [];
        for (const entry of this.entries.values()) {
            try {
                let st;
                try {
                    st = await stat(entry.absPath);
                } catch (error) {
                    if (isNotFoundError(error)) {
                        stale.push({ path: entry.absPath, displayPath: entry.displayPath, kind: entry.kind, status: 'deleted' });
                    } else {
                        const code = (error as NodeJS.ErrnoException | null)?.code;
                        stale.push({ path: entry.absPath, displayPath: entry.displayPath, kind: entry.kind, status: 'unreadable', ...(code ? { detail: code } : {}) });
                    }
                    continue;
                }
                if (!st.isFile()) {
                    stale.push({ path: entry.absPath, displayPath: entry.displayPath, kind: entry.kind, status: 'unreadable', detail: 'NOT_FILE' });
                    continue;
                }
                const currentSnap = statSnapshotOf(st);
                if (
                    entry.stat
                    && currentNow - entry.recordedAtMs >= this.fastPathGraceMs
                    && currentSnap.ino === entry.stat.ino
                    && currentSnap.size === entry.stat.size
                    && currentSnap.mtimeMs === entry.stat.mtimeMs
                    && currentSnap.ctimeMs === entry.stat.ctimeMs
                ) {
                    continue;
                }
                if (st.size > this.maxHashBytes) {
                    if (entry.stat && currentSnap.size === entry.stat.size && currentSnap.mtimeMs === entry.stat.mtimeMs) {
                        continue;
                    }
                    stale.push({ path: entry.absPath, displayPath: entry.displayPath, kind: entry.kind, status: 'modified', detail: 'EXCEEDS_HASH_LIMIT' });
                    continue;
                }
                let bytes: Buffer;
                try {
                    bytes = await readFile(entry.absPath);
                } catch (error) {
                    if (isNotFoundError(error)) {
                        stale.push({ path: entry.absPath, displayPath: entry.displayPath, kind: entry.kind, status: 'deleted' });
                    } else {
                        const code = (error as NodeJS.ErrnoException | null)?.code;
                        stale.push({ path: entry.absPath, displayPath: entry.displayPath, kind: entry.kind, status: 'unreadable', ...(code ? { detail: code } : {}) });
                    }
                    continue;
                }
                const diskHash = createHash('sha256').update(bytes).digest('hex');
                if (diskHash === entry.knownHash) {
                    // 内容未变（例如仅 touch），刷新 stat 快照避免后续重复读盘
                    entry.stat = currentSnap;
                    continue;
                }
                stale.push({ path: entry.absPath, displayPath: entry.displayPath, kind: entry.kind, status: 'modified' });
            } catch {
                stale.push({ path: entry.absPath, displayPath: entry.displayPath, kind: entry.kind, status: 'unreadable' });
            }
        }
        stale.sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === 'project_rules' ? -1 : 1;
            return a.displayPath.localeCompare(b.displayPath);
        });
        return stale;
    }

    /** 将过期列表格式化为注入模型的系统提醒文本；无过期项时返回 null。 */
    formatReminder(stale: StaleFileEntry[]): string | null {
        if (stale.length === 0) return null;
        const shown = stale.slice(0, this.maxReminderItems);
        const lines = [
            '[平台文件变更提醒：以下本会话已读取的文档在磁盘上已发生变化，原上下文内容已过期；继续引用、推理或修改前请先重新读取最新内容]',
            ...shown.map(item => {
                if (item.kind === 'project_rules') {
                    if (item.status === 'modified') return `- ${item.displayPath}（项目规则已修改，请重新读取以确认最新约定）`;
                    if (item.status === 'deleted') return `- ${item.displayPath}（项目规则文件已删除）`;
                    return `- ${item.displayPath}（项目规则文件当前无法读取）`;
                }
                if (item.status === 'modified') return `- ${item.displayPath}（内容已修改）`;
                if (item.status === 'deleted') return `- ${item.displayPath}（文件已删除）`;
                return `- ${item.displayPath}（当前无法读取或不再是普通文件）`;
            }),
        ];
        if (stale.length > shown.length) {
            lines.push(`- …另有 ${stale.length - shown.length} 个已读文件发生变化`);
        }
        return lines.join('\n');
    }

    /** 用于审计事件去重的稳定签名。 */
    staleSignature(stale: StaleFileEntry[]): string {
        return stale.map(item => `${item.kind}:${item.displayPath}:${item.status}`).join('|');
    }
}
