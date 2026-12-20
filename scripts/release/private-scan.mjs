// 开源快照私密扫描：纯函数模块，供 sync-open-source.mjs 调用并由回归测试覆盖。
// 个人路径只放行合成值与代码里的纯前缀／占位符；私钥与常见令牌按已知前缀匹配，
// 只豁免逐条登记的合成字面量——不再按整文件白名单跳过检查。
export const TEXT_FILE = /\.(?:ts|cjs|mjs|js|vue|md|json|sql|css|html|yml|yaml|command|sh|ps1|txt)$/;

/** 敏感文件名：环境变量文件、密钥容器与常见凭据文件，命中即失败（不读内容）。 */
export function isSensitiveFile(rel) {
  return /(?:^|\/)(?:\.env(?:\..+)?|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|kdbx|ppk|jks|keystore|mobileprovision))$/.test(rel);
}

// 放行：/Users/example（合成值），以及 /Users/ 后紧跟引号、反引号、< 或 $ 的纯前缀／占位符写法
const PERSONAL_PATH = /\/Users\/(?!(?:example(?![\w.-])|['"`<$]))\S/;
// Windows 用户目录同理；me、中文、test 等是测试里的合成用户名。用户名首字符不能是引号、反斜杠或通配符，
// 避免 "C:\\Users\\"、"C:\Users\*" 这种纯前缀／通配字面量经回溯被当成路径。
const WINDOWS_USER_PATH = /[A-Za-z]:[\\]+Users[\\]+(?!(?:example|me|中文|test|tester)(?![\w.-]))[^\s'"`<)}\]\\*][^\s'"`<)}\]]*/;

const SECRET_PATTERNS = [
  ['私钥块', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|-----BEGIN PGP (?:PUBLIC|PRIVATE) KEY BLOCK-----/g],
  ['GitHub令牌', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
  ['服务密钥', /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{36}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})\b/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
];

/** 逐条登记的合成字面量（测试占位值，均非真实密钥）：命中文本落在这些字面量之内才豁免。 */
const KNOWN_SYNTHETIC = [
  'sk-fixture-never-persist-0123456789',
  '-----BEGIN OPENSSH PRIVATE KEY-----\\nsynthetic placeholder',
];

// 源码里写作转义序列的字面量（如 \n 在文件中是反斜杠加 n）与登记值对齐：比较前把连续两个反斜杠折叠成一个
const collapseBackslashes = text => text.replace(/\\\\/g, '\\');

/** 扫描一行，返回命中的类别（去重）；无命中返回空数组。 */
export function scanLine(line) {
  const hits = [];
  if (PERSONAL_PATH.test(line) || WINDOWS_USER_PATH.test(line)) hits.push('个人路径');
  const flat = collapseBackslashes(line);
  for (const [label, pattern] of SECRET_PATTERNS) {
    for (const match of line.matchAll(pattern)) {
      if (KNOWN_SYNTHETIC.some(literal => flat.includes(collapseBackslashes(literal)) && literal.includes(match[0]))) continue;
      hits.push(label);
      break;
    }
  }
  return hits;
}

/** 扫描一段文本，返回 `类别 行号` 形式的违规项。 */
export function scanText(text) {
  const found = [];
  text.split('\n').forEach((line, index) => { for (const hit of scanLine(line)) found.push(`${hit} 第${index + 1}行`); });
  return found;
}
