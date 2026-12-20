// 建号脚本的数据目录边界：显式目录直接写入且密码可校验；未显式指定时先打印真实路径并要求确认，
// 拒绝或输入提前结束都不留下任何数据。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Db, defaultDbPath } from '../src/storage/db.js';
import { verifyPassword, type PasswordRecord } from '../src/auth/passwords.js';

const script = fileURLToPath(new URL('../../scripts/create-user.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const DEFAULT_DB = join(repoRoot, '.data', 'workbench.sqlite'); // 脚本未显式指定目录时的默认落点；只做存在性判断，不打开

/** 脚本依赖已编译的 dist/src：按仓库布局从仓库根运行。环境里去掉 DEBATE_DATA_DIR，避免继承回归环境的默认值。 */
function run(args: string[], input: string) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DEBATE_DATA_DIR;
  return spawnSync(process.execPath, [script, ...args], { cwd: repoRoot, env, input, encoding: 'utf8', timeout: 30_000 });
}

test('建号脚本：显式数据目录直接写入，账号可按密码校验，密码不出现在输出里', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-create-user-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const existedBefore = existsSync(DEFAULT_DB);
  const password = 'plain-password-1';
  const result = run(['--data-dir', dir], `Alice\n${password}\n${password}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /已创建账号 alice/);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(password), '密码不应出现在任何输出里');
  const db = new Db(defaultDbPath(dir));
  try {
    type Row = { password_hash: string; password_salt: string; password_params_json: string };
    const row = db.db.prepare('SELECT password_hash, password_salt, password_params_json FROM users WHERE username = ?').get('alice') as Row | undefined;
    assert.ok(row, '账号应写入指定数据目录');
    const record: PasswordRecord = { hash: row.password_hash, salt: row.password_salt, paramsJson: row.password_params_json };
    assert.equal(await verifyPassword(password, record), true);
    assert.equal(await verifyPassword('wrong-password', record), false);
  } finally { db.close(); }
  assert.equal(existsSync(DEFAULT_DB), existedBefore, '显式指定目录时仓库 .data 不应被触碰');
});

test('建号脚本：未显式指定数据目录时先打印真实路径并要求确认，拒绝后不写入任何数据', () => {
  const existedBefore = existsSync(DEFAULT_DB);
  const result = run([], 'n\n');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /将在该数据目录创建账号：\/[^\n]+/);
  assert.match(result.stdout, /--data-dir 或 DEBATE_DATA_DIR/);
  assert.match(result.stderr, /已取消，未写入任何数据/);
  assert.equal(existsSync(DEFAULT_DB), existedBefore, '拒绝确认后不应出现数据库文件');
});

test('建号脚本：标准输入提前关闭时明确失败，不挂起也不建号', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-create-user-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cutOff = run(['--data-dir', dir], 'alice\n');
  assert.equal(cutOff.status, 1);
  assert.match(cutOff.stderr, /标准输入已关闭，未创建账号/);
  assert.equal(existsSync(join(dir, 'workbench.sqlite')), false, '密码未输入完整前不应打开数据库');
  const emptyInput = run([], '');
  assert.equal(emptyInput.status, 1);
  assert.match(emptyInput.stderr, /标准输入已关闭，未创建账号/);
});
