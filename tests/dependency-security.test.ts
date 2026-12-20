import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';

const require = createRequire(import.meta.url);
const sandboxRequire = createRequire(require.resolve('@anthropic-ai/sandbox-runtime'));

/**
 * 生产依赖里曾有安全公告、靠 pnpm-workspace.yaml 的 overrides 钉住的包。
 * 只检查 overrides 覆盖到的大版本线：[包名, 覆盖的最低大版本, 修复版本, 公告内容]
 */
const PINNED_PACKAGES: Array<[string, number, string, string]> = [
  ['cross-spawn', 7, '7.1.2', 'Windows批处理命令注入与反斜杠参数注入'],
  ['ws', 8, '8.23.0', '自动pong响应导致内存耗尽'],
  ['semver', 7, '7.8.6', '版本范围解析ReDoS'],
  ['builder-util-runtime', 9, '9.7.0', '跨源重定向泄露PRIVATE-TOKEN'],
  ['dompurify', 3, '3.5.0', 'SAFE_FOR_TEMPLATES绕过'],
  ['node-forge', 1, '1.4.4', '多素数RSA私钥被按两素数读取'],
  ['minimatch', 7, '11.0.10', '通配模式二次方编译与缓存问题'],
];

function compareVersion(left: string, right: string): number {
  const parts = (version: string) => version.replace(/[-+].*$/, '').split('.').map(Number);
  const a = parts(left); const b = parts(right);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.includes('-') ? -1 : 0;
}

test('依赖安全：生产依赖的已知漏洞版本被overrides钉在修复版本之上（以lockfile实际解析结果为准）', () => {
  const lockfile = readFileSync(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8');
  const workspace = readFileSync(new URL('../../pnpm-workspace.yaml', import.meta.url), 'utf8');
  for (const [name, major, fixed, advisory] of PINNED_PACKAGES) {
    const versions = [...new Set([...lockfile.matchAll(new RegExp(`^\\s{2,}'?${name}@([0-9][^'(:\\s]*)`, 'gm'))].map(match => match[1]!))]
      .filter(version => Number(version.split('.')[0]) >= major);
    assert.ok(versions.length > 0, `${name} 不在依赖树里时应从本检查移除`);
    for (const version of versions) {
      assert.ok(compareVersion(version, fixed) >= 0, `${name}@${version} 低于修复版本 ${fixed}（${advisory}）`);
    }
    assert.match(workspace, new RegExp(`'${name}@[<>]=?[^']*':\\s*(\\d+)\\.\\d+\\.\\d+`), `${name} 应保留 overrides 条目`);
  }
});

test('依赖安全：vite开发服务器修复版本已安装（网络暴露的开发服务器可被远程执行代码）', () => {
  const packageJson = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { devDependencies: Record<string, string> };
  assert.ok(compareVersion(packageJson.devDependencies.vite ?? '0.0.0', '7.3.8') >= 0);
});

test('依赖安全：超长数组／Map／Set在逐元素校验前拒绝，避免错误数量放大', () => {
  const { z } = sandboxRequire('zod/v4');
  let visited = 0;
  const element = () => z.unknown().refine(() => { visited++; return false; });
  const cases = [
    [z.array(element()).max(1), Array.from({ length: 1024 }, () => null)],
    [z.map(element(), z.unknown()).max(1), new Map(Array.from({ length: 1024 }, (_, i) => [i, null]))],
    [z.set(element()).max(1), new Set(Array.from({ length: 1024 }, (_, i) => i))],
  ];
  for (const [schema, input] of cases) {
    visited = 0;
    const result = schema.safeParse(input);
    assert.equal(result.success, false);
    assert.equal(visited, 0, '容器超限后不应继续解析元素');
    assert.equal(result.error.issues.length, 1);
    assert.equal(result.error.issues[0].code, 'too_big');
  }
});

test('依赖兼容：Zod升级后沙箱旧接口保留拒绝外网与文件配置语义', async () => {
  const sandbox = await import(pathToFileURL(require.resolve('@anthropic-ai/sandbox-runtime')).href);
  const config = {
    filesystem: { denyRead: [], allowWrite: ['/'], denyWrite: [] },
    network: { allowedDomains: [], deniedDomains: [], httpProxyPort: 1, socksProxyPort: 1 },
  };
  const parsed = sandbox.SandboxRuntimeConfigSchema.safeParse(config);
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.data.network.allowedDomains, []);
  assert.deepEqual(parsed.data.filesystem.allowWrite, ['/']);
  assert.equal(sandbox.SandboxRuntimeConfigSchema.safeParse({ ...config, network: { ...config.network, allowedDomains: [42] } }).success, false);
});

test('依赖兼容：静态服务通配与glob预扫描均保留GET／HEAD／Range及目录边界', async () => {
  const root = mkdtempSync(join(tmpdir(), 'prism-dependency-static-'));
  mkdirSync(join(root, 'public/nested'), { recursive: true });
  writeFileSync(join(root, 'outside.txt'), 'private outside marker');
  writeFileSync(join(root, 'public/nested/probe.txt'), '0123456789');
  try {
    for (const wildcard of [true, false]) {
      const app = Fastify();
      try {
        await app.register(staticFiles, { root: join(root, 'public'), prefix: '/assets/', wildcard });
        const get = await app.inject('/assets/nested/probe.txt');
        assert.equal(get.statusCode, 200); assert.equal(get.body, '0123456789');
        const head = await app.inject({ method: 'HEAD', url: '/assets/nested/probe.txt' });
        assert.equal(head.statusCode, 200); assert.equal(head.headers['content-length'], '10'); assert.equal(head.body, '');
        const range = await app.inject({ url: '/assets/nested/probe.txt', headers: { range: 'bytes=2-5' } });
        assert.equal(range.statusCode, 206); assert.equal(range.body, '2345');
        const traversal = await app.inject('/assets/../outside.txt');
        assert.equal(traversal.statusCode, 404); assert.ok(!traversal.body.includes('private outside marker'));
      } finally { await app.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
