// 开源同步的私密扫描：真实个人路径、私钥块与常见令牌必须命中；合成占位值与纯前缀写法不误报；
// 豁免只作用于逐条登记的字面量本身，同一行里的其他命中照常报告。
// 样例一律在运行时拼接：本文件也在扫描范围内，源码里不能出现能被扫描器命中的连续文本。
import { test } from 'node:test';
import assert from 'node:assert/strict';

interface ScanModule {
  scanLine: (line: string) => string[];
  scanText: (text: string) => string[];
  isSensitiveFile: (rel: string) => boolean;
  TEXT_FILE: RegExp;
}
const scan = await import(new URL('../../scripts/release/private-scan.mjs', import.meta.url).href) as ScanModule;
const cat = (...parts: string[]) => parts.join('');
const WIN_SEP = '\\';
const USERS = '/Users/', WIN_USERS = `C:${WIN_SEP}${WIN_SEP}Users${WIN_SEP}`;

test('开源私密扫描：个人路径（macOS与Windows）命中，合成用户名与纯前缀写法不误报', () => {
  for (const line of [
    cat(`const home = '${USERS}sove/prism-agent';`),
    cat(`数据目录：${USERS}zhangsan/Library/Application Support/Prism`),
    cat(`const profile = '${WIN_USERS}dongjl\\AppData\\Roaming\\Prism';`),
    cat('path = "D:', WIN_SEP + WIN_SEP, 'Users', WIN_SEP, 'real.name', WIN_SEP, 'proj";'),
  ]) assert.deepEqual(scan.scanLine(line), ['个人路径'], line);
  for (const line of [
    cat(`assert.equal(env.HOME, '${USERS}example');`),
    cat(`const runner = createRunner('${USERS}example/bin/node');`),
    cat(`if (typeof value === 'string' && value.startsWith('${USERS}')) provenance[key] = 'redacted';`),
    cat('const target = `/Users/${name}/proj`;'),
    cat(`assert.equal(ruleId('Remove-Item -Recurse -Force ${WIN_USERS}me\\proj\\dist'), null);`),
    cat(`assert.equal(env.USERPROFILE, '${WIN_USERS}中文');`),
    `const x = require('/users/example/lib');`,
  ]) assert.deepEqual(scan.scanLine(line), [], line);
});

test('开源私密扫描：私钥块、PGP密钥块与常见服务令牌命中', () => {
  const hits: Array<[string, string]> = [
    [cat('-----BEGIN ', 'RSA PRIVATE KEY-----'), '私钥块'],
    [cat('key = "-----BEGIN ', 'OPENSSH PRIVATE KEY-----\\nMIIEow'), '私钥块'],
    [cat('-----BEGIN ', 'EC PRIVATE KEY-----'), '私钥块'],
    [cat('-----BEGIN ', 'PGP PRIVATE KEY BLOCK-----'), '私钥块'],
    [cat('token: ', 'ghp_', '016AbCdefGHIjklMNopqRSTUvwxYZ123456'), 'GitHub令牌'],
    [cat('auth: ', 'github_pat_', '11ABCDEFG0aBCdefgHIjKLMnopQRstUVwxyz_0123456789ABCDEFGH'), 'GitHub令牌'],
    [cat('apiKey: ', 'sk-', '0123456789abcdefghijklmnopqrstuvwxyzABCD'), '服务密钥'],
    [cat('key = "', 'sk-ant-', 'api03-0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"'), '服务密钥'],
    [cat('AWS_ACCESS_KEY_ID=', 'AKIA', 'IOSFODNN7EXAMPLE'), '服务密钥'],
    [cat('client_key = "', 'AIza', 'SyA1234567890abcdefghijklmnopqrstuv"'), '服务密钥'],
    [cat('token=', 'glpat-', '0123456789abcdefghijklmnopqrst'), '服务密钥'],
    [cat('', 'xoxb-', '123456789012-1234567890123-AbCdEfGhIjKlMnOp'), '服务密钥'],
    [cat('auth = "Bearer ', 'eyJ', 'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"'), 'JWT'],
  ];
  for (const [line, expected] of hits) {
    assert.deepEqual(scan.scanLine(line), [expected], line);
    const wrapped = `${line}  // 行尾注释`;
    assert.deepEqual(scan.scanLine(wrapped), [expected], wrapped);
  }
  // 形似但不是密钥的普通文本不误报
  for (const line of [
    'docs/ask-user-question-auto-resolution.md',
    'animation: zcode-task-interaction-countdown var(--remaining-ms)',
    'adaptation of V4InteractionDialogs.tsx',
    'const model = createModel({ modelId: "sk-unknown-shape" });',
    `const raw = '${USERS}'; const p = 'C:\\\\Users\\\\';`,
  ]) assert.deepEqual(scan.scanLine(line), [], line);
});

test('开源私密扫描：豁免只覆盖逐条登记的合成字面量，同一行的其他命中仍报告', () => {
  assert.deepEqual(scan.scanLine(`const secret = 'sk-fixture-never-persist-0123456789';`), []);
  assert.deepEqual(scan.scanLine(`['renamed.txt','-----BEGIN OPENSSH PRIVATE KEY-----\\nsynthetic placeholder',/敏感文件/],`), []);
  assert.deepEqual(
    scan.scanLine(cat(`const a = 'sk-fixture-never-persist-0123456789'; const b = '`, 'sk-', `0123456789abcdefghijklmnopqrstuvwxyzABCD';`)),
    ['服务密钥'],
    '登记过的占位值旁边出现别的密钥仍要报告',
  );
  assert.deepEqual(
    scan.scanLine(cat('const key = `-----BEGIN ', 'OPENSSH PRIVATE KEY-----\\nMIIEvQIBADANBg`;')),
    ['私钥块'],
    '只豁免登记的占位块，真实形态的私钥头仍报告',
  );
  assert.deepEqual(scan.scanText(cat('line one\n', USERS, 'someone/x\nline three\n-----BEGIN ', 'RSA PRIVATE KEY-----')), ['个人路径 第2行', '私钥块 第4行']);
});

test('开源私密扫描：敏感文件名直接失败，普通源码与公开证书名不误报', () => {
  for (const rel of ['.env', '.env.local', 'config/.env.production', 'deploy/server.pem', 'certs/signing.key', 'bundle.p12', 'bundle.pfx', '.npmrc', 'secrets/id_ed25519', 'store.jks', 'vault.kdbx']) {
    assert.equal(scan.isSensitiveFile(rel), true, rel);
  }
  for (const rel of ['src/server.ts', 'web/src/keys.ts', 'tests/keys.test.ts', 'docs/data-and-access.md', 'public.crt', 'certs/ca.cer', 'desktop/updates/test-key-pair.json']) {
    assert.equal(scan.isSensitiveFile(rel), false, rel);
  }
  assert.equal(scan.TEXT_FILE.test('src/app.ts'), true);
  assert.equal(scan.TEXT_FILE.test('assets/logo.png'), false);
});
