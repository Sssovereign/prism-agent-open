// 联网抓取的安全边界：受限地址（含IPv6各种形态）一律拒绝且不发起连接；DNS只解析一次并固定到连接
// （防重绑定）；重定向逐跳重新校验；响应体流式限额；空闲与总时限覆盖响应体；路由层错误码映射。
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { buildProductApp } from '../src/app.js';
import type { ProductApp } from '../src/app.js';
import { hashPassword } from '../src/auth/passwords.js';
import { clearLoginFailures } from '../src/auth/routes.js';
import { collectBounded, fetchWebResource, MAX_FILE_BYTES, type HostResolver } from '../src/files/broker.js';

interface Env { app: ProductApp['app']; db: ProductApp['db']; dir: string; dataDir: string; projectId: string; username: string }
interface Session { cookie: string; csrf: string }
interface LocalServer { port: number; hits: () => number; close: () => Promise<void> }

async function makeEnv(): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), 'web-fetch-'));
  const dataDir = join(dir, 'data');
  const fx = buildProductApp(dataDir, { serveWeb: false });
  const record = await hashPassword('password-123');
  const uid = randomUUID(); const projectId = randomUUID(); const username = `fetch-${randomUUID()}`;
  const now = new Date().toISOString();
  fx.db.tx(tx => {
    tx.prepare('INSERT INTO users(id, username, password_hash, password_salt, password_params_json, disabled, created_at, updated_at) VALUES (?,?,?,?,?,0,?,?)')
      .run(uid, username, record.hash, record.salt, record.paramsJson, now, now);
    tx.prepare('INSERT INTO projects(id, owner_user_id, name, created_at, updated_at) VALUES (?,?,?,?,?)').run(projectId, uid, '联网抓取测试', now, now);
  });
  return { app: fx.app, db: fx.db, dir, dataDir, projectId, username };
}

/** 整个文件共用一个应用环境：密码哈希约1秒，逐用例重建会让套件无谓变慢。 */
let envPromise: Promise<Env> | undefined;
function sharedEnv(): Promise<Env> {
  return envPromise ??= makeEnv();
}
after(async () => { if (envPromise) await cleanup(await envPromise); });

async function cleanup(env: Env): Promise<void> {
  clearLoginFailures();
  await env.app.close();
  rmSync(env.dir, { recursive: true, force: true });
}

async function loginAs(env: Env): Promise<Session> {
  const res = await env.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: env.username, password: 'password-123' } });
  assert.equal(res.statusCode, 200);
  const raw = res.headers['set-cookie'];
  const line = Array.isArray(raw) ? String(raw[0]) : String(raw);
  return { cookie: line.split(';')[0]!, csrf: (res.json().data as { csrfToken: string }).csrfToken };
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<LocalServer> {
  let hits = 0;
  const server = createServer((req, res) => { hits += 1; handler(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { port, hits: () => hits, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

/** 解析策略：列出的主机名解析到本机测试服务，其余主机名一律按受限地址拒绝。 */
function resolver(...allowed: string[]): HostResolver {
  return async hostname => {
    if (!allowed.includes(hostname)) throw new Error('HOST_DENIED');
    return { address: '127.0.0.1', family: 4 };
  };
}

/** 断言抓取以指定错误失败；不传resolveHost时走生产解析路径。 */
function fetchError(env: Env, rawUrl: string, expected: RegExp, resolveHost?: HostResolver): Promise<void> {
  return assert.rejects(fetchWebResource(env.db, env.dataDir, env.projectId, rawUrl, { resolveHost }), error => expected.test((error as Error).message));
}

test('响应体累计限额：超过上限立即中止，不再继续读取', async () => {
  let pulled = 0;
  async function* stream() { for (let i = 0; i < 100; i += 1) { pulled += 1; yield Buffer.alloc(4, 1); } }
  assert.equal((await collectBounded(stream(), 500)).byteLength, 400, '上限内应完整返回');
  pulled = 0;
  await assert.rejects(collectBounded(stream(), 30), /INPUT_TOO_LARGE/);
  assert.equal(pulled, 8, '第8段累计32字节超过上限30，应在此停止读取');
});

test('固定地址：连接只使用解析步骤给出的地址，系统DNS解析不了的主机名也能取到且结果版本化', async t => {
  const env = await sharedEnv();
  const body = Buffer.from('pinned body 内容');
  const server = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end(body); });
  t.after(() => server.close());
  const result = await fetchWebResource(env.db, env.dataDir, env.projectId, `http://does-not-resolve.test:${server.port}/docs/report.txt`, { resolveHost: resolver('does-not-resolve.test') });
  assert.equal(server.hits(), 1);
  assert.equal(result.sizeBytes, body.byteLength);
  assert.equal(result.contentHash, createHash('sha256').update(body).digest('hex'));
  assert.equal(result.finalUrl, `http://does-not-resolve.test:${server.port}/docs/report.txt`);
  const version = env.db.db.prepare('SELECT r.display_name, v.source_url, v.locator_manifest_json FROM resource_versions v JOIN resources r ON r.id = v.resource_id WHERE v.resource_id = ?').get(result.resourceId) as { display_name: string; source_url: string; locator_manifest_json: string };
  assert.equal(version.display_name, 'report.txt');
  assert.equal(version.source_url, result.finalUrl);
  assert.match(version.locator_manifest_json, /text\/plain/);
});

test('受限地址一律拒绝且不发起连接：回环、内网、链路本地、云元数据与IPv6各种映射形态', async t => {
  const previous = process.env.DEBATE_ALLOW_LOCAL_FETCH;
  delete process.env.DEBATE_ALLOW_LOCAL_FETCH;
  t.after(() => { if (previous !== undefined) process.env.DEBATE_ALLOW_LOCAL_FETCH = previous; });
  const env = await sharedEnv();
  const server = await serve((_req, res) => res.end('should not be reached'));
  t.after(() => server.close());
  for (const rawUrl of [
    `http://127.0.0.1:${server.port}/`, `http://[::1]:${server.port}/`, `http://localhost:${server.port}/`,
    'http://10.0.0.1/', 'http://172.16.0.1/', 'http://192.168.1.1/', 'http://100.64.0.1/', 'http://0.0.0.0/',
    'http://169.254.169.254/latest/meta-data/', 'http://198.18.0.1/',
    'http://[::ffff:127.0.0.1]/', 'http://[2002:7f00:1::]/', 'http://[fc00::1]/', 'http://[fe80::1]/', 'http://[64:ff9b::7f00:1]/',
  ]) await fetchError(env, rawUrl, /HOST_DENIED/);
  assert.equal(server.hits(), 0, '被拒绝的地址不应产生任何连接');
});

test('重定向逐跳重新校验：跳向未授权主机在发起连接前拒绝；跳向授权主机可取到并记录最终地址；成环或超过3跳拒绝', async t => {
  const env = await sharedEnv();
  const secret = await serve((_req, res) => res.end('internal secret'));
  const final = await serve((_req, res) => res.end('final body'));
  let entryPort = 0;
  const entry = await serve((req, res) => {
    const hop = Number((req.url ?? '').slice(2));
    const target = req.url === '/to-internal' ? `http://internal.test:${secret.port}/secret`
      : req.url === '/to-final' ? `http://cdn.test:${final.port}/final.txt`
      : req.url === '/loop' ? `http://public.test:${entryPort}/loop`
      : `http://public.test:${entryPort}/h${hop + 1}`;
    res.writeHead(302, { location: target }); res.end();
  });
  entryPort = entry.port;
  t.after(async () => { await entry.close(); await secret.close(); await final.close(); });
  await fetchError(env, `http://public.test:${entry.port}/to-internal`, /HOST_DENIED/, resolver('public.test'));
  assert.equal(secret.hits(), 0, '内网目标不应被请求');
  const result = await fetchWebResource(env.db, env.dataDir, env.projectId, `http://public.test:${entry.port}/to-final`, { resolveHost: resolver('public.test', 'cdn.test') });
  assert.equal(result.finalUrl, `http://cdn.test:${final.port}/final.txt`);
  assert.equal(result.sizeBytes, 'final body'.length);
  assert.equal(final.hits(), 1);
  await fetchError(env, `http://public.test:${entry.port}/loop`, /URL_INVALID/, resolver('public.test'));
  await fetchError(env, `http://public.test:${entry.port}/h0`, /URL_INVALID/, resolver('public.test'));
});

test('响应体限额：声明超过50MiB不读取即拒绝；分块传输超过50MiB在读到超限处中止连接', { timeout: 30_000 }, async t => {
  const env = await sharedEnv();
  const declared = await serve((_req, res) => { res.writeHead(200, { 'content-length': String(MAX_FILE_BYTES + 1) }); res.write('x'); });
  const chunked = await serve((req, res) => {
    req.socket.on('error', () => undefined); res.on('error', () => undefined);
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    const chunk = Buffer.alloc(1024 * 1024, 7);
    const pump = () => { for (let i = 0; i < 8; i += 1) res.write(chunk); if (!res.destroyed) setImmediate(pump); };
    pump();
  });
  t.after(async () => { await declared.close(); await chunked.close(); });
  await fetchError(env, `http://files.test:${declared.port}/big.bin`, /INPUT_TOO_LARGE/, resolver('files.test'));
  await fetchError(env, `http://files.test:${chunked.port}/big.bin`, /INPUT_TOO_LARGE/, resolver('files.test'));
});

test('超时覆盖响应体：响应头到达后响应体停住按空闲时限失败；持续滴流按总时限失败', { timeout: 30_000 }, async t => {
  const names = ['PRISM_WEB_FETCH_IDLE_MS', 'PRISM_WEB_FETCH_TOTAL_MS'] as const;
  const previous = names.map(name => process.env[name]);
  t.after(() => { names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]!; }); });
  const env = await sharedEnv();
  const stalled = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('partial'); });
  const dripping = await serve((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    const timer = setInterval(() => res.write('.'), 40);
    res.on('close', () => clearInterval(timer));
  });
  t.after(async () => { await stalled.close(); await dripping.close(); });

  const resourceCount = () => (env.db.db.prepare('SELECT COUNT(*) AS n FROM resources').get() as { n: number }).n;
  const resourcesBefore = resourceCount();
  process.env.PRISM_WEB_FETCH_IDLE_MS = '300'; process.env.PRISM_WEB_FETCH_TOTAL_MS = '5000';
  let started = Date.now();
  await fetchError(env, `http://slow.test:${stalled.port}/stall.txt`, /FETCH_FAILED/, resolver('slow.test'));
  assert.ok(Date.now() - started < 4000, '响应体停住应在空闲时限内失败');

  process.env.PRISM_WEB_FETCH_IDLE_MS = '400'; process.env.PRISM_WEB_FETCH_TOTAL_MS = '600';
  started = Date.now();
  await fetchError(env, `http://slow.test:${dripping.port}/drip.txt`, /FETCH_FAILED/, resolver('slow.test'));
  assert.ok(Date.now() - started < 4000, '持续滴流应在总时限内失败');
  assert.equal(resourceCount(), resourcesBefore, '失败的抓取不应留下资源记录');
});

test('路由层错误映射：可抓取地址登记成功，受限地址403、URL不合法400、超限413、上游失败502', async t => {
  const previous = process.env.DEBATE_ALLOW_LOCAL_FETCH;
  t.after(() => { if (previous === undefined) delete process.env.DEBATE_ALLOW_LOCAL_FETCH; else process.env.DEBATE_ALLOW_LOCAL_FETCH = previous; });
  const env = await sharedEnv();
  const ok = await serve((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('route body'); });
  const failing = await serve((_req, res) => { res.writeHead(500); res.end('boom'); });
  const oversized = await serve((_req, res) => { res.writeHead(200, { 'content-length': String(MAX_FILE_BYTES + 1) }); res.write('x'); });
  t.after(async () => { await ok.close(); await failing.close(); await oversized.close(); });
  const session = await loginAs(env);
  const post = async (url: string) => env.app.inject({ method: 'POST', url: `/api/v1/projects/${env.projectId}/web-resources`, headers: { cookie: session.cookie, 'x-csrf-token': session.csrf }, payload: { url } });

  process.env.DEBATE_ALLOW_LOCAL_FETCH = '1'; // 仅测试钩子：放行本机地址
  const success = await post(`http://127.0.0.1:${ok.port}/route.txt`);
  assert.equal(success.statusCode, 201, success.body);
  assert.equal((success.json().data as { sizeBytes: number }).sizeBytes, 'route body'.length);

  delete process.env.DEBATE_ALLOW_LOCAL_FETCH;
  const denied = await post(`http://127.0.0.1:${ok.port}/route.txt`);
  assert.equal(denied.statusCode, 403);
  assert.equal((denied.json().error as { code: string }).code, 'POLICY_DENIED');
  assert.equal(ok.hits(), 1, '被拒绝的请求不应到达服务');
  for (const url of ['ftp://example.com/x', 'file:///etc/passwd', 'not a valid url', 'http://user:pass@example.com/x']) {
    const invalid = await post(url);
    assert.equal(invalid.statusCode, 400, url);
    assert.equal((invalid.json().error as { code: string }).code, 'VALIDATION_FAILED', url);
  }
  process.env.DEBATE_ALLOW_LOCAL_FETCH = '1';
  const tooLarge = await post(`http://127.0.0.1:${oversized.port}/big.bin`);
  assert.equal(tooLarge.statusCode, 413);
  assert.equal((tooLarge.json().error as { code: string }).code, 'INPUT_TOO_LARGE');
  const upstream = await post(`http://127.0.0.1:${failing.port}/fail`);
  assert.equal(upstream.statusCode, 502);
  assert.equal((upstream.json().error as { code: string }).code, 'PROVIDER_ERROR');
});
