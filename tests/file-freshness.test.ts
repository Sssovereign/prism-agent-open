import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileFreshnessTracker } from '../src/agent/fileFreshness.js';
import { ModelGatewayServer } from '../src/agent/gatewayServer.js';
import { ModelRequestRegistry } from '../src/agent/modelRequests.js';
import { Supervisor } from '../src/agent/supervisor.js';
import { TicketRegistry } from '../src/agent/tickets.js';
import { CredentialVault } from '../src/models/vault.js';
import { RUNTIME_STREAM_PROFILE } from '../src/models/streamNetwork.js';
import { Db } from '../src/storage/db.js';
import { defaultMigrationsDir, migrate } from '../src/storage/migrate.js';

const runnerEntry = fileURLToPath(new URL('../src/agent/runnerMain.js', import.meta.url));

function sha256(text: string): string {
    return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function sseChunk(delta: Record<string, unknown>, finishReason?: string): string {
    const body: Record<string, unknown> = {
        id: 'chatcmpl-freshness',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test-model',
        choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
    };
    if (finishReason) {
        body.usage = {
            prompt_tokens: 80,
            completion_tokens: 16,
            prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
            completion_tokens_details: { reasoning_tokens: 0 },
        };
    }
    return `data: ${JSON.stringify(body)}\n\n`;
}

test('FileFreshnessTracker: 修改/同毫秒同长度改写/touch/重读/删除/类型变化与容量上限', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prism-freshness-unit-'));
    try {
        let nowMs = 1_000_000;
        const tracker = new FileFreshnessTracker(root, {
            maxTracked: 3,
            maxReminderItems: 2,
            fastPathGraceMs: 2_000,
            maxHashBytes: 2048,
            now: () => nowMs,
        });

        const docPath = join(root, 'doc.md');
        const rulesPath = join(root, 'AGENTS.md');
        writeFileSync(docPath, 'aaa', 'utf8');
        writeFileSync(rulesPath, 'rule-v1', 'utf8');

        await tracker.track('AGENTS.md', sha256('rule-v1'), { displayPath: 'AGENTS.md', kind: 'project_rules' });
        await tracker.track('doc.md', sha256('aaa'), { displayPath: 'doc.md' });
        assert.deepEqual(await tracker.checkStale(), []);

        // 1. 同毫秒、同字节长度改写（aaa -> bbb）：宽限期内必须做哈希核对，不得漏检
        writeFileSync(docPath, 'bbb', 'utf8');
        const stale1 = await tracker.checkStale();
        assert.equal(stale1.length, 1);
        assert.equal(stale1[0]!.displayPath, 'doc.md');
        assert.equal(stale1[0]!.status, 'modified');

        // 2. 重读后刷新已知哈希，过期消除
        await tracker.track('doc.md', sha256('bbb'), { displayPath: 'doc.md' });
        assert.deepEqual(await tracker.checkStale(), []);

        // 3. 仅 touch（mtime 变化但内容相同）：不误报，并刷新 stat 快照
        nowMs += 5_000;
        const future = new Date(Date.now() + 10_000);
        utimesSync(docPath, future, future);
        assert.deepEqual(await tracker.checkStale(), []);

        // 4. AGENTS.md 与普通文件同时过期时，project_rules 排在首位且带规则专属提示
        writeFileSync(rulesPath, 'rule-v2', 'utf8');
        rmSync(docPath);
        const stale2 = await tracker.checkStale();
        assert.deepEqual(stale2.map(s => [s.displayPath, s.kind, s.status]), [
            ['AGENTS.md', 'project_rules', 'modified'],
            ['doc.md', 'file', 'deleted'],
        ]);
        const reminder = tracker.formatReminder(stale2)!;
        assert.match(reminder, /AGENTS\.md（项目规则已修改/);
        assert.match(reminder, /doc\.md（文件已删除）/);

        // 5. 模型重读已删除文件失败后 untrack，不再反复提醒
        tracker.untrack('doc.md');
        const stale3 = await tracker.checkStale();
        assert.deepEqual(stale3.map(s => s.displayPath), ['AGENTS.md']);

        // 6. 普通文件被替换为目录：返回 unreadable 且不抛异常
        const swapPath = join(root, 'swap.txt');
        writeFileSync(swapPath, 'text', 'utf8');
        await tracker.track('swap.txt', sha256('text'), { displayPath: 'swap.txt' });
        rmSync(swapPath);
        mkdirSync(swapPath);
        const stale4 = await tracker.checkStale();
        const swapEntry = stale4.find(s => s.displayPath === 'swap.txt');
        assert.equal(swapEntry?.status, 'unreadable');
        assert.equal(swapEntry?.detail, 'NOT_FILE');

        // 7. 超过 maxHashBytes 的大文件变更：无需整文件哈希也能检出 modified
        const bigPath = join(root, 'big.txt');
        writeFileSync(bigPath, 'x'.repeat(100), 'utf8');
        await tracker.track('big.txt', sha256('x'.repeat(100)), { displayPath: 'big.txt' });
        writeFileSync(bigPath, 'y'.repeat(3000), 'utf8');
        const stale5 = await tracker.checkStale();
        assert.equal(stale5.find(s => s.displayPath === 'big.txt')?.status, 'modified');
        assert.equal(stale5.find(s => s.displayPath === 'big.txt')?.detail, 'EXCEEDS_HASH_LIMIT');

        // 8. 提醒条目上限（maxReminderItems=2）截断提示，且 LRU 淘汰保留 project_rules
        const truncated = tracker.formatReminder(stale5)!;
        assert.match(truncated, /另有 1 个已读文件发生变化/);
        const extraPath = join(root, 'extra.txt');
        writeFileSync(extraPath, 'extra', 'utf8');
        await tracker.track('extra.txt', sha256('extra'), { displayPath: 'extra.txt' });
        assert.equal(tracker.size, 3);
        const stale6 = await tracker.checkStale();
        assert.ok(stale6.some(s => s.displayPath === 'AGENTS.md'), 'LRU 淘汰不应优先驱逐 project_rules');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('端到端：运行中外部修改已读文件与 AGENTS.md 触发重读提醒，重读与自写均不误报', async t => {
    const dataDir = mkdtempSync(join(tmpdir(), 'prism-freshness-e2e-data-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'prism-freshness-e2e-ws-'));
    const certDir = mkdtempSync(join(tmpdir(), 'prism-freshness-e2e-cert-'));
    writeFileSync(join(workspaceDir, 'doc.md'), 'version-1\n', 'utf8');
    writeFileSync(join(workspaceDir, 'AGENTS.md'), 'rule-v1\n', 'utf8');

    const cert = join(certDir, 'cert.pem');
    const key = join(certDir, 'key.pem');
    execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-keyout', key, '-out', cert,
        '-days', '2', '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    ], { stdio: 'ignore' });
    const certPem = readFileSync(cert, 'utf8');

    const requests: string[] = [];
    let turn = 0;
    const server: Server = createHttpsServer({ key: readFileSync(key, 'utf8'), cert: certPem }, (req, res) => {
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString('utf8'); });
        req.on('end', () => {
            requests.push(body);
            turn += 1;
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
            if (turn === 1) {
                // 第1轮：读取 doc.md
                res.write(sseChunk({
                    role: 'assistant',
                    tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'doc.md' }) } }],
                }, 'tool_calls'));
            } else if (turn === 2) {
                // 第2轮：此时尚未外部修改，先触发外部修改 doc.md 与 AGENTS.md，并做一次只读 list_dir 进入第3轮
                writeFileSync(join(workspaceDir, 'doc.md'), 'version-2-external\n', 'utf8');
                writeFileSync(join(workspaceDir, 'AGENTS.md'), 'rule-v2-external\n', 'utf8');
                res.write(sseChunk({
                    role: 'assistant',
                    tool_calls: [{ index: 0, id: 'call-2', type: 'function', function: { name: 'list_dir', arguments: JSON.stringify({ path: '.' }) } }],
                }, 'tool_calls'));
            } else if (turn === 3) {
                // 第3轮：模型应已收到 doc.md 与 AGENTS.md 的变更提醒，先重读 doc.md
                res.write(sseChunk({
                    role: 'assistant',
                    tool_calls: [{ index: 0, id: 'call-3', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'doc.md' }) } }],
                }, 'tool_calls'));
            } else if (turn === 4) {
                // 第4轮：doc.md 已刷新，仅剩 AGENTS.md；重读 AGENTS.md
                res.write(sseChunk({
                    role: 'assistant',
                    tool_calls: [{ index: 0, id: 'call-4', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'AGENTS.md' }) } }],
                }, 'tool_calls'));
            } else if (turn === 5) {
                // 第5轮：提醒应已清空；经 write_file 自写 doc.md（带最新 expected_hash），验证自写不触发误报
                res.write(sseChunk({
                    role: 'assistant',
                    tool_calls: [{
                        index: 0,
                        id: 'call-5',
                        type: 'function',
                        function: {
                            name: 'write_file',
                            arguments: JSON.stringify({
                                path: 'doc.md',
                                content: 'version-3-self-write\n',
                                expected_hash: sha256('version-2-external\n'),
                            }),
                        },
                    }],
                }, 'tool_calls'));
            } else {
                // 第6轮：自写后不应再出现变更提醒，直接结束
                res.write(sseChunk({ role: 'assistant', content: '已完成核对与更新' }, 'stop'));
            }
            res.end('data: [DONE]\n\n');
        });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `https://127.0.0.1:${port}`;

    const db = new Db(join(dataDir, 'workbench.sqlite'));
    migrate(db, defaultMigrationsDir());
    const now = new Date().toISOString();
    const userId = randomUUID();
    const projectId = randomUUID();
    const modelConfigId = randomUUID();
    db.db.prepare(`INSERT INTO users(id,username,password_hash,password_salt,password_params_json,disabled,created_at,updated_at)
        VALUES (?,?,?,'','',0,?,?)`).run(userId, 'freshness-user', 'x', now, now);
    db.db.prepare('INSERT INTO projects(id,owner_user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)')
        .run(projectId, userId, 'freshness-project', now, now);
    db.db.prepare(`INSERT INTO workspace_grants(id,project_id,canonical_root,access,revision,selected_by,excludes_json,created_at,updated_at)
        VALUES (?,?,?,'write',1,?,'[]',?,?)`).run(randomUUID(), projectId, workspaceDir, userId, now, now);
    db.db.prepare(`INSERT INTO model_configs(id,owner_user_id,preset,name,base_url,api_protocol,revision,enabled,search_provider,created_at,updated_at)
        VALUES (?,?,?,?,?,'openai-completions',1,1,'zhipu',?,?)`)
        .run(modelConfigId, userId, 'openai', 'freshness-upstream', baseUrl, now, now);
    db.db.prepare(`INSERT INTO model_entries(id,config_id,model_id,display_name,parameters_json,enabled,created_at,updated_at)
        VALUES (?,?,?,'测试模型','{"contextWindow":16384,"maxOutputTokens":1024}',1,?,?)`)
        .run(randomUUID(), modelConfigId, 'test-model', now, now);

    const sessionId = 'sess-freshness-test';
    const vault = new CredentialVault();
    vault.set(sessionId, modelConfigId, 'sk-test', new Date(Date.now() + 3600_000).toISOString());
    const tickets = new TicketRegistry(db);
    const registry = new ModelRequestRegistry(db, runId => {
        const row = db.db.prepare('SELECT status, cancel_requested_at FROM runs WHERE id=?').get(runId) as
            { status: string; cancel_requested_at: string | null } | undefined;
        return !!row && (row.status === 'cancelling' || !!row.cancel_requested_at);
    });
    const gateway = new ModelGatewayServer({
        db,
        tickets,
        registry,
        vault,
        bindingOf: attemptId => supervisor.bindingFor(attemptId),
        abortOf: attemptId => supervisor.abortSignalFor(attemptId),
        profile: { ...RUNTIME_STREAM_PROFILE, caCertPem: certPem, allowLoopbackForTest: true },
    });
    const supervisor: Supervisor = new Supervisor({
        db,
        dataDir,
        tickets,
        registry,
        vault,
        gateway,
        runnerEntry,
        nodePath: process.execPath,
        bindingCaCertPem: certPem,
    });
    const origSettings = supervisor.runtimeSettings.bind(supervisor);
    supervisor.runtimeSettings = uid => ({ ...origSettings(uid), memoryEnabled: false });
    await gateway.ready;

    t.after(async () => {
        await supervisor.stop().catch(() => {});
        await gateway.close().catch(() => {});
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.close();
        rmSync(dataDir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
        rmSync(certDir, { recursive: true, force: true });
    });

    const created = supervisor.createOrdinaryRun({
        userId,
        sessionId,
        projectId,
        conversationId: null,
        objective: '检查并更新 doc.md',
        modelConfigId,
        modelId: 'test-model',
        approvalMode: 'full',
    });

    const deadline = Date.now() + 30_000;
    let status = '';
    while (Date.now() < deadline) {
        const row = db.db.prepare('SELECT status FROM runs WHERE id=?').get(created.runId) as { status: string } | undefined;
        status = row?.status ?? '';
        if (status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'needs_reconciliation') break;
        await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(status, 'succeeded', `期望 Run 成功完成，实际状态=${status}`);
    assert.equal(requests.length, 6, `期望 6 轮模型请求，实际=${requests.length}`);

    // 第1、2轮：无外部修改，不得出现提醒
    assert.equal(requests[0]!.includes('[平台文件变更提醒'), false);
    assert.equal(requests[1]!.includes('[平台文件变更提醒'), false);

    // 第3轮：外部修改了 doc.md 与 AGENTS.md，必须注入提醒且同时列出两项
    assert.equal(requests[2]!.includes('[平台文件变更提醒'), true);
    assert.equal(requests[2]!.includes('AGENTS.md（项目规则已修改'), true);
    assert.equal(requests[2]!.includes('doc.md（内容已修改）'), true);

    // 第4轮：重读 doc.md 后，提醒仅剩 AGENTS.md，不再包含 doc.md
    assert.equal(requests[3]!.includes('[平台文件变更提醒'), true);
    assert.equal(requests[3]!.includes('AGENTS.md（项目规则已修改'), true);
    assert.equal(requests[3]!.includes('doc.md（内容已修改）'), false);

    // 第5轮：重读 AGENTS.md 后，提醒完全消失
    assert.equal(requests[4]!.includes('[平台文件变更提醒'), false);

    // 第6轮：经 write_file 自写 doc.md 后，不触发误报提醒
    assert.equal(requests[5]!.includes('[平台文件变更提醒'), false);
    assert.equal(readFileSync(join(workspaceDir, 'doc.md'), 'utf8'), 'version-3-self-write\n');

    // 审计事件：应记录 context.files_changed
    const auditEvents = db.db.prepare("SELECT payload_json FROM run_events WHERE run_id=? AND type='context.files_changed' ORDER BY seq ASC")
        .all(created.runId) as Array<{ payload_json: string }>;
    assert.equal(auditEvents.length, 2, '期望记录两次不同的变更快照（doc+AGENTS -> 仅AGENTS）');
    const firstAudit = JSON.parse(auditEvents[0]!.payload_json) as { files: Array<{ path: string; status: string; kind: string }> };
    assert.deepEqual(firstAudit.files, [
        { path: 'AGENTS.md', status: 'modified', kind: 'project_rules' },
        { path: 'doc.md', status: 'modified', kind: 'file' },
    ]);
});
