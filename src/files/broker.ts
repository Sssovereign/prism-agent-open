// 受控读取代理：授权内目录列表、不可变文件快照、上传与联网抓取的版本化。
// 越界/软链/超限一律明确失败；错误信息不含绝对路径、Key或原始headers。
import { createHash, randomUUID } from 'node:crypto';
import { readdir, stat, readFile, mkdir, writeFile } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, basename } from 'node:path';
import { resolvePinnedAddress } from '../models/network.js';
import type { Db } from '../storage/db.js';
import { PathDenied, normalizeRelative, resolveWithinGrant, isInside } from './paths.js';
import { getGrant, type GrantRow } from './picker.js';

export const MAX_FILE_BYTES = 50 * 1024 * 1024;

function nowIso(): string { return new Date().toISOString(); }

export class GrantDenied extends Error {}

/** 校验项目归属+有效授权；他人/不存在/已撤销同形404（GrantDenied由路由转NOT_FOUND）。 */
export function requireActiveGrant(db: Db, projectId: string, grantId: string): GrantRow {
  const row = getGrant(db, projectId, grantId);
  if (!row || row.revoked_at !== null) throw new GrantDenied('授权无效');
  return row;
}

/** excludes语义与listFiles一致：命中即PathDenied；供资料导入等受控读取复用。 */
export function checkExcludes(grant: GrantRow, relativePath: string): void {
  for (const excluded of JSON.parse(grant.excludes_json) as string[]) {
    if (isInside(excluded, relativePath)) throw new PathDenied('路径无效');
  }
}

export interface FileEntry { name: string; type: 'file' | 'directory'; sizeBytes: number | null }

/** 只列授权范围：每项都经软链/越界校验，错误统一"路径无效"。 */
export async function listFiles(grant: GrantRow, relativePath: string): Promise<{ path: string; entries: FileEntry[] }> {
  const rel = relativePath === '.' || relativePath === '' ? '' : normalizeRelative(relativePath);
  checkExcludes(grant, rel);
  const dirReal = await resolveWithinGrant(grant.canonical_root, rel === '' ? '.' : rel);
  const dirents = await readdir(dirReal, { withFileTypes: true });
  const entries: FileEntry[] = [];
  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) continue; // 软链不列出，防止借目录名探测
    const childRel = rel === '' ? dirent.name : `${rel}/${dirent.name}`;
    try {
      checkExcludes(grant, childRel);
    } catch { continue; }
    if (dirent.isDirectory()) entries.push({ name: dirent.name, type: 'directory', sizeBytes: null });
    else if (dirent.isFile()) {
      const st = await stat(join(dirReal, dirent.name)).catch(() => null);
      entries.push({ name: dirent.name, type: 'file', sizeBytes: st?.size ?? null });
    }
  }
  entries.sort((a, b) => a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'directory' ? -1 : 1);
  return { path: rel, entries };
}

function fileStorePath(dataDir: string, resourceId: string, version: number, hash: string): string {
  return join(dataDir, 'files', resourceId, String(version), hash);
}

async function persistBytes(db: Db, dataDir: string, input: {
  projectId: string; grantId: string | null; kind: 'upload' | 'local' | 'web';
  displayName: string; bytes: Buffer; sourceUrl?: string; locator: Record<string, unknown>;
}): Promise<{ resourceId: string; version: number; contentHash: string; sizeBytes: number }> {
  const contentHash = createHash('sha256').update(input.bytes).digest('hex');
  const sizeBytes = input.bytes.byteLength;
  const id = randomUUID();
  const ts = nowIso();
  const storedPath = fileStorePath(dataDir, id, 1, contentHash);
  await mkdir(join(dataDir, 'files', id, '1'), { recursive: true, mode: 0o700 });
  await writeFile(storedPath, input.bytes); // 数据库与文件不跨介质原子提交：先落盘登记（孤立文件启动清理后续任务）
  db.tx(tx => {
    tx.prepare(`INSERT INTO resources(id, project_id, grant_id, kind, display_name, current_version, visibility, created_at, updated_at)
                VALUES (?,?,?,?,?,1,'private',?,?)`)
      .run(id, input.projectId, input.grantId, input.kind, input.displayName, ts, ts);
    tx.prepare(`INSERT INTO resource_versions(id, resource_id, version, content_hash, locator_manifest_json, source_url, fetched_at, stored_path, size_bytes, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(randomUUID(), id, 1, contentHash, JSON.stringify(input.locator), input.sourceUrl ?? null, input.kind === 'web' ? ts : null, storedPath, sizeBytes, ts, ts);
  });
  return { resourceId: id, version: 1, contentHash, sizeBytes };
}

/** ReadBroker快照：读取授权内文件实际字节，登记不可变resource/version/hash。 */
export async function snapshotFile(db: Db, dataDir: string, projectId: string, grantId: string, relativePath: string): Promise<{ resourceId: string; version: number; displayName: string; sizeBytes: number; contentHash: string }> {
  const grant = requireActiveGrant(db, projectId, grantId);
  const rel = normalizeRelative(relativePath);
  checkExcludes(grant, rel);
  const target = await resolveWithinGrant(grant.canonical_root, rel);
  const st = await stat(target).catch(() => { throw new PathDenied('对象不存在或越界'); });
  if (!st.isFile()) throw new PathDenied('仅支持文件');
  if (st.size > MAX_FILE_BYTES) {
    const error = new Error('文件超过50MiB上限') as Error & { code?: string };
    error.code = 'INPUT_TOO_LARGE';
    throw error;
  }
  const bytes = await readFile(target);
  return persistBytes(db, dataDir, {
    projectId, grantId, kind: 'local', displayName: basename(rel),
    bytes, locator: { grantId, relativePath: rel, snapshotAt: nowIso() },
  }).then(r => ({ ...r, displayName: basename(rel) }));
}

/** 上传：已由multipart层限制50MiB；此处登记并落盘。 */
export async function saveUpload(db: Db, dataDir: string, projectId: string, filename: string, bytes: Buffer): Promise<{ resourceId: string; version: number; contentHash: string; sizeBytes: number }> {
  const safeName = basename(filename).replace(/[\r\n]/g, '').slice(0, 200) || '未命名';
  return persistBytes(db, dataDir, { projectId, grantId: null, kind: 'upload', displayName: safeName, bytes, locator: { originalName: safeName, uploadedAt: nowIso() } });
}

// —— 联网抓取：拒绝本地/内网地址；DNS只解析一次并固定到连接（防重绑定）；逐跳重新校验（防重定向绕过） ——

const FETCH_USER_AGENT = 'DebateWorkbench/0.2 resource-fetch';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface PinnedAddress { address: string; family: number }
/** 把主机名解析成一个已校验的公开地址；连接层只使用这个结果，不再查DNS。 */
export type HostResolver = (hostname: string, signal: AbortSignal) => Promise<PinnedAddress>;

/** 域名只解析一次：结果经公开地址校验后固定给连接使用；受限地址与解析失败一律HOST_DENIED。 */
const resolvePublicHost: HostResolver = async (hostname, signal) => {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (process.env.DEBATE_ALLOW_LOCAL_FETCH === '1') { // 仅测试钩子，回执如实记录
    if (isIP(host)) return { address: host, family: isIP(host) };
    const [first] = await lookup(host, { all: true, verbatim: true }).catch(() => []);
    if (!first) throw new Error('HOST_DENIED');
    return first;
  }
  try { return await resolvePinnedAddress(host, signal); }
  catch { throw new Error(signal.aborted ? 'FETCH_ABORTED' : 'HOST_DENIED'); }
};

/** 用固定地址发请求：连接层不再查DNS；TLS的SNI与证书校验仍按主机名进行。 */
function requestPinned(url: URL, chosen: PinnedAddress, signal: AbortSignal): Promise<IncomingMessage> {
  const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = transport(url, {
      method: 'GET', signal, headers: { 'user-agent': FETCH_USER_AGENT, accept: '*/*', connection: 'close' },
      lookup: ((_name: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) =>
        options.all ? callback(null, [chosen]) : callback(null, chosen.address, chosen.family)) as never,
    }, resolve);
    request.on('error', reject);
    request.end();
  });
}

/** 累计读取响应体：超过上限立即中止连接，不等整个响应体落地再判断。 */
export async function collectBounded(stream: AsyncIterable<unknown>, limit: number, onChunk: () => void = () => undefined): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += bytes.byteLength;
    if (size > limit) throw new Error('INPUT_TOO_LARGE');
    chunks.push(bytes);
    onChunk();
  }
  return Buffer.concat(chunks, size);
}

/** 等待响应头与响应体每一段数据的空闲上限、整次抓取（含重定向）的总上限；测试用环境变量覆盖。 */
function fetchLimits(): { idleMs: number; totalMs: number } {
  const idleMs = Number(process.env.PRISM_WEB_FETCH_IDLE_MS ?? 20_000);
  const totalMs = Number(process.env.PRISM_WEB_FETCH_TOTAL_MS ?? 60_000);
  return { idleMs: idleMs > 0 ? idleMs : 20_000, totalMs: totalMs > 0 ? totalMs : 60_000 };
}

/** 超时覆盖整次抓取：总时限封顶，空闲时限在收到响应头与每段响应体数据时续期；超时按抓取失败上报。 */
async function withDeadline<T>(run: (signal: AbortSignal, renew: () => void) => Promise<T>): Promise<T> {
  const { idleMs, totalMs } = fetchLimits();
  const controller = new AbortController();
  let idle: NodeJS.Timeout | undefined;
  const renew = () => { clearTimeout(idle); idle = setTimeout(() => controller.abort(), idleMs); };
  renew();
  const total = setTimeout(() => controller.abort(), totalMs);
  try { return await run(controller.signal, renew); }
  catch (error) {
    if (controller.signal.aborted) throw new Error('FETCH_FAILED');
    throw error;
  } finally { clearTimeout(idle); clearTimeout(total); }
}

export interface WebFetchResult { resourceId: string; version: number; contentHash: string; sizeBytes: number; finalUrl: string }

/** 抓取并版本化：逐跳解析并固定地址（防重定向绕回内网与DNS重绑定）；仅http/https；≤50MiB。 */
export async function fetchWebResource(db: Db, dataDir: string, projectId: string, rawUrl: string, options: { resolveHost?: HostResolver } = {}): Promise<WebFetchResult> {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error('URL_INVALID'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('URL_INVALID');
  if (url.username || url.password) throw new Error('URL_INVALID');

  const { headers, bytes, finalUrl } = await withDeadline((signal, renew) => boundedFetch(url, options.resolveHost ?? resolvePublicHost, signal, renew));
  const contentType = headers.get('content-type') ?? 'application/octet-stream';
  const saved = await persistBytes(db, dataDir, {
    projectId, grantId: null, kind: 'web', displayName: basename(url.pathname) || url.hostname,
    bytes, sourceUrl: finalUrl,
    locator: { finalUrl, contentType, fetchedAt: nowIso() },
  });
  return { ...saved, finalUrl };
}

async function boundedFetch(url: URL, resolveHost: HostResolver, signal: AbortSignal, renew: () => void, hop = 0, redirectChain: string[] = []): Promise<{ headers: Headers; bytes: Buffer; finalUrl: string }> {
  if (hop > 3) throw new Error('URL_INVALID');
  const chosen = await resolveHost(url.hostname, signal);
  const response = await requestPinned(url, chosen, signal);
  renew();
  const status = response.statusCode ?? 0;
  if (REDIRECT_STATUSES.has(status)) {
    const location = response.headers.location;
    response.destroy();
    if (!location) throw new Error('URL_INVALID');
    let next: URL;
    try { next = new URL(location, url); } catch { throw new Error('URL_INVALID'); }
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error('URL_INVALID');
    if (redirectChain.includes(next.href)) throw new Error('URL_INVALID'); // 重定向环
    // 下一跳在boundedFetch开头重新解析并校验，不允许绕回内网
    return boundedFetch(next, resolveHost, signal, renew, hop + 1, [...redirectChain, url.href]);
  }
  if (status < 200 || status >= 300) { response.destroy(); throw new Error('FETCH_FAILED'); }
  if (Number(response.headers['content-length'] ?? '0') > MAX_FILE_BYTES) { response.destroy(); throw new Error('INPUT_TOO_LARGE'); }
  const bytes = await collectBounded(response, MAX_FILE_BYTES, renew);
  const headers = new Headers();
  for (const [key, value] of Object.entries(response.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  return { headers, bytes, finalUrl: url.href };
}

// —— 资源列表与版本读取 ——

export interface ResourceRow { id: string; project_id: string; grant_id: string | null; kind: string; display_name: string; current_version: number; visibility: string; created_at: string; updated_at: string }
export interface ResourceVersionRow { id: string; resource_id: string; version: number; content_hash: string; locator_manifest_json: string; source_url: string | null; fetched_at: string | null; stored_path: string; size_bytes: number; created_at: string }

export interface ResourceView {
  id: string; projectId: string; grantId: string | null; kind: string; displayName: string;
  currentVersion: number; visibility: string; createdAt: string; updatedAt: string;
  versions: Array<{ version: number; contentHash: string; sizeBytes: number; sourceUrl: string | null; fetchedAt: string | null }>;
}

export function listResources(db: Db, projectId: string): ResourceView[] {
  const rows = db.db.prepare('SELECT * FROM resources WHERE project_id = ? ORDER BY created_at DESC, id').all(projectId) as unknown as ResourceRow[];
  return rows.map(row => ({
    id: row.id, projectId: row.project_id, grantId: row.grant_id, kind: row.kind, displayName: row.display_name,
    currentVersion: row.current_version, visibility: row.visibility, createdAt: row.created_at, updatedAt: row.updated_at,
    versions: (db.db.prepare('SELECT * FROM resource_versions WHERE resource_id = ? ORDER BY version DESC').all(row.id) as unknown as ResourceVersionRow[])
      .map(v => ({ version: v.version, contentHash: v.content_hash, sizeBytes: v.size_bytes, sourceUrl: v.source_url, fetchedAt: v.fetched_at })),
  }));
}

export function getResourceVersion(db: Db, projectId: string, resourceId: string, version: number): { resource: ResourceRow; file: ResourceVersionRow } | undefined {
  if (!/^[0-9a-f-]{36}$/.test(resourceId)) return undefined;
  const resource = db.db.prepare('SELECT * FROM resources WHERE id = ?').get(resourceId) as unknown as ResourceRow | undefined;
  if (!resource || resource.project_id !== projectId) return undefined;
  const file = db.db.prepare('SELECT * FROM resource_versions WHERE resource_id = ? AND version = ?').get(resourceId, version) as unknown as ResourceVersionRow | undefined;
  if (!file) return undefined;
  return { resource, file };
}

export function storedFileExists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}
