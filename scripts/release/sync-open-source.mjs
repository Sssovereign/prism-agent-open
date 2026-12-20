// 开源快照同步：从私有仓指定提交导出可构建源码，按 R94 首发同款筛选规则写入开源镜像仓。
// 排除内部文档与状态文件；三份公开文档做机械链接剥离（指向被排除文件的链接保留文字）；
// 私密扫描（个人路径、私钥块、常见令牌；只有逐条登记的合成占位值豁免）。默认 dry-run 打印计划，--apply 才写入 open 仓工作树。
// 用法：node scripts/release/sync-open-source.mjs --ref <git-ref> [--open <open仓路径>] [--apply]
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, dirname, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSensitiveFile, scanText, TEXT_FILE } from './private-scan.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const argOf = name => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const flag = name => process.argv.includes(name);
const ref = argOf('--ref') ?? `v${JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version}`;
const openDir = resolve(argOf('--open') ?? join(root, '.cache', 'open-repo'));
if (!existsSync(join(openDir, '.git'))) { console.error(`open 仓不存在：${openDir}（先 git clone git@github.com:Sssovereign/prism-agent-open.git）`); process.exit(2); }

// —— 1. 导出快照（git archive 只含已提交内容，工作树未提交改动不进入） ——
const commit = execFileSync('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
if (!commit) { console.error(`ref 不存在：${ref}`); process.exit(2); }
const snap = join(root, '.cache', 'packaging', `open-snap-${commit.slice(0, 12)}`);
rmSync(snap, { recursive: true, force: true }); mkdirSync(snap, { recursive: true });
spawnSync('tar', ['-x', '-C', snap], { input: execFileSync('git', ['-C', root, 'archive', commit], { maxBuffer: 512 * 1024 * 1024 }) });
if (!existsSync(join(snap, 'package.json'))) throw new Error('快照导出失败');

// —— 2. 筛选：docs 只保留三份公开文档；排除内部状态与手记（R94 口径） ——
const KEEP_DOCS = new Set(['architecture.md', 'data-and-access.md', 'research-protocol.md']);
const docsDir = join(snap, 'docs');
for (const name of readdirSync(docsDir)) {
  if (KEEP_DOCS.has(name)) continue;
  rmSync(join(docsDir, name), { recursive: true, force: true });
}
rmSync(join(snap, 'AGENTS.md'), { force: true });
rmSync(join(snap, 'PROJECT_STATE.md'), { force: true });

// —— 3. 链接剥离：保留文档里指向已排除文件的相对链接降级为纯文字 ——
const keptFiles = new Set();
(function walk(dir, prefix = '') {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name), rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(p).isDirectory()) walk(p, rel); else keptFiles.add(rel);
  }
})(snap);
let strippedLinks = 0;
for (const doc of KEEP_DOCS) {
  const file = join(docsDir, doc);
  const text = readFileSync(file, 'utf8').replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (whole, label, target) => {
    if (/^(https?:|mailto:|#)/.test(target)) return whole;
    const path = target.split('#')[0];
    if (!path) return whole;
    const resolved = posix.normalize(posix.join('docs', path));
    if (keptFiles.has(resolved)) return whole;
    strippedLinks += 1;
    return label;
  });
  writeFileSync(file, text);
}

// —— 4. 私密扫描（规则见 private-scan.mjs）：个人路径、私钥块、常见令牌，敏感文件名不读内容直接失败 ——
const offenders = [];
for (const rel of keptFiles) {
  if (isSensitiveFile(rel)) { offenders.push(`敏感文件 ${rel}`); continue; }
  if (!TEXT_FILE.test(rel)) continue;
  for (const hit of scanText(readFileSync(join(snap, rel), 'utf8'))) offenders.push(`${hit}  ${rel}`);
}
if (offenders.length) { console.error(`私密扫描未通过：\n${offenders.join('\n')}`); process.exit(1); }

// —— 5. 计划与写入：open 自维护文件（README/NOTICE/LICENSE/.gitignore）永不被快照覆盖或删除 ——
const OPEN_MAINTAINED = new Set(['README.md', 'NOTICE.md', 'LICENSE', '.gitignore']);
const openFiles = new Set();
(function walkOpen(dir, prefix = '') {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.name === '.git') continue;
    const rel = prefix ? `${prefix}/${name.name}` : name.name;
    if (name.isDirectory()) walkOpen(join(dir, name.name), rel); else openFiles.add(rel);
  }
})(openDir);
const updates = [], adds = [], deletes = [];
for (const rel of keptFiles) {
  if (OPEN_MAINTAINED.has(rel)) continue;
  const target = join(openDir, rel);
  if (!existsSync(target)) adds.push(rel);
  else if (!readFileSync(target).equals(readFileSync(join(snap, rel)))) updates.push(rel);
}
for (const rel of openFiles) {
  if (!OPEN_MAINTAINED.has(rel) && !keptFiles.has(rel)) deletes.push(rel);
}
console.log(`快照：${commit.slice(0, 12)}（${ref}）  筛选后 ${keptFiles.size} 文件（docs 剥离链接 ${strippedLinks} 份）`);
for (const [label, list] of [['新增', adds], ['更新', updates], ['删除', deletes]]) {
  for (const rel of list) console.log(`  ${label}：${rel}`);
  if (!list.length) console.log(`  ${label}：无`);
}
if (!flag('--apply')) { console.log('dry-run结束：未写入 open 仓；确认后加 --apply。'); process.exit(0); }
for (const rel of [...adds, ...updates]) {
  mkdirSync(dirname(join(openDir, rel)), { recursive: true });
  cpSync(join(snap, rel), join(openDir, rel));
}
for (const rel of deletes) rmSync(join(openDir, rel), { force: true });
console.log(`已写入 ${openDir}。提交建议（open 仓内）：`);
console.log(`  git add -A && git commit -m "chore: 同步源码快照 ${commit.slice(0, 12)}" && git push`);
