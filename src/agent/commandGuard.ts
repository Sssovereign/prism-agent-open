/**
 * Windows命令护栏（批准路线变更）：Windows命令改为真实账户执行+审批+危险命令拦截，
 * 不要求srt-win/WFP。分类器参考ZCode guarded matcher模式
 * （ZCode执行边界_2026-11-11 apps/zcode-cli/packages/core/src/tool/handlers/bash.ts:118-145
 * 的matchDangerousCommand→userApprovalRule模式），按PowerShell/cmd双方言保守匹配。
 * 接入：toolExec bash的highImpact→命中→监督器requiresApproval在ask/auto强制询问；
 * full按用户明示选择放行（approvalPolicy既有语义）。POSIX不启用。
 * 保守优先：宁可多问（一次审批），不可漏判；字符串内容导致的过匹配只多一次询问。
 * 嵌套：powershell/pwsh/cmd的命令载荷、-EncodedCommand载荷（解码后）、IEX等“命令在字符串里”
 * 的包装与脚本块花括号内的语句，都递归展开后用同一组规则检查，嵌套包装不构成绕过；
 * 无法还原的内容（载荷缺失或不是合法Base64）按不可检查强制审批。
 * 管道：不带自身路径的递归删除（Get-ChildItem X | Remove-Item -Recurse）承接上游枚举的目标，
 * 把上游目标并入该语句后判定；上游枚举范围无法静态确定（如不带路径的Get-ChildItem）同样要求审批。
 * 固有边界（静态检查覆盖不到，靠审批模式兜底）：经变量拼接的解释器名、-File指向的脚本内容、
 * (Get-Item …).Delete()等实例方法调用、下载后由其他宿主执行的程序。
 */

import { win32 } from 'node:path';

export interface CommandGuardHit { ruleId: string; message: string }

/** 仅规范命令名，不解析/执行脚本：兼容调用运算符、引号路径及模块限定cmdlet。 */
function normalizeExecutable(statement: string): string {
    const input = statement.trim().replace(/^[(\s&@]+/, '');
    const match = /^("[^"]*"|'[^']*'|[^\s]+)([\s\S]*)$/.exec(input);
    if (!match) return input;
    const executable = match[1]!.replace(/^["']|["']$/g, '').replace(/`/g, '');
    // 引号里是整条命令（如 -Command "Remove-Item …"）时只有首个词是命令名；带盘符或分隔符的仍是路径
    const boundary = /\s/.exec(executable)?.index ?? -1;
    const firstWord = boundary > 0 ? executable.slice(0, boundary) : '';
    const isCommandString = boundary > 0 && !/[\\/:]/.test(firstWord);
    const head = isCommandString ? firstWord : executable;
    const rest = isCommandString ? executable.slice(boundary) : '';
    // 方法调用/类型字面量（如[System.IO.Directory]::Delete(…）里的反斜杠属于参数，不是可执行文件路径。
    return (/\(|::/.test(head) ? head : win32.basename(head)) + rest + match[2];
}

interface ShellToken { value: string; quoted: boolean; start: number; end: number }

/** 按空白切token：引号串保留为一个token（记录去引号后的值与位置）。不求值，不处理转义引号。 */
function tokenize(text: string): ShellToken[] {
    const tokens: ShellToken[] = [];
    let i = 0;
    while (i < text.length) {
        const ch = text[i]!;
        if (/\s/.test(ch)) { i += 1; continue; }
        const quote = ch === '"' || ch === "'" ? ch : undefined;
        const start = i;
        if (quote) i += 1;
        // 引号在token中间出现即另起一个引号串（'/c','del …'、/c"…"）
        while (i < text.length && !(quote ? text[i] === quote : /[\s"']/.test(text[i]!))) i += 1;
        tokens.push({ value: text.slice(start + (quote ? 1 : 0), i), quoted: quote !== undefined, start, end: quote && text[i] === quote ? i + 1 : i });
        i = tokens[tokens.length - 1]!.end;
    }
    return tokens;
}

function executableName(value: string): string {
    return win32.basename(value).toLowerCase().replace(/\.exe$/, '');
}

const MAX_NESTING = 4;
const MAX_STATEMENTS = 2000;
/** 无法还原的嵌套命令（载荷缺失或不是合法Base64）：交给规则强制审批。 */
const OPAQUE_NESTED = '\u0000prism.opaque-nested\u0000';
const PS_LAUNCHERS = new Set(['powershell', 'pwsh', 'powershell_ise']);
const LAUNCHERS = new Set([...PS_LAUNCHERS, 'cmd']);
/** 把命令放进字符串参数执行的包装命令：其带空白的引号串按命令展开。 */
const COMMAND_WRAPPERS = new Set(['invoke-expression', 'iex', 'invoke-command', 'icm', 'start-process', 'saps', 'sa', 'wmic']);
const PS_COMMAND_SWITCHES = new Set(['-command', '-c', '-commandwithargs', '-cwa']);
const PS_ENCODED_SWITCHES = new Set(['-encodedcommand', '-enc', '-ec', '-e']);
const PS_FILE_SWITCHES = new Set(['-file', '-f', '-fi', '-fil']);
/** 后跟一个独立取值的启动参数：取值不是命令，跳过。 */
const PS_VALUE_SWITCHES = new Set(['-executionpolicy', '-ex', '-ep', '-windowstyle', '-w', '-version', '-v', '-workingdirectory', '-wd', '-inputformat', '-inp', '-if', '-configurationname', '-custompipename', '-psconsolefile', '-settingsfile']);

/** 解码-EncodedCommand载荷（UTF-16LE Base64，PowerShell也接受带BOM的UTF-8）；无法解码返回null。 */
function decodeEncodedCommand(payload: string): string | null {
    const compact = payload.replace(/\s+/g, '');
    if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
    const bytes = Buffer.from(compact, 'base64');
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const decoded = bom ? bytes.subarray(3).toString('utf8') : bytes.toString('utf16le');
    return decoded.trim().length > 0 && !/[\u0000\uFFFD]/.test(decoded) ? decoded : null;
}

/** 取解释器的命令载荷：从launcher之后的参数里找-Command或/c，取到行尾；未识别的非开关token也按命令起点处理。 */
function collectLauncherPayload(text: string, tokens: ShellToken[], launcher: number, nested: Set<string | null>): void {
    const isCmd = executableName(tokens[launcher]!.value) === 'cmd';
    let commandAt = -1;
    for (let k = launcher + 1; k < tokens.length; k += 1) {
        const token = tokens[k]!;
        const value = token.value.toLowerCase();
        if (isCmd) {
            // 粘连形式：/c"…"或/cdel …
            if (/^\/[ckr]\S/i.test(token.value)) { nested.add(text.slice(token.start + 2)); return; }
            if (value === '/c' || value === '/k' || value === '/r') { commandAt = k; break; }
            if (value.startsWith('/')) continue;
        } else {
            if (PS_COMMAND_SWITCHES.has(value)) { commandAt = k; break; }
            if (PS_ENCODED_SWITCHES.has(value)) {
                const payload = tokens[k + 1]?.value;
                nested.add(payload === undefined ? null : decodeEncodedCommand(payload));
                return;
            }
            if (PS_FILE_SWITCHES.has(value)) return; // 脚本内容不在命令行内，没有可展开的命令
            if (PS_VALUE_SWITCHES.has(value)) { k += 1; continue; }
        }
        if (commandAt < 0 && !value.startsWith('-')) commandAt = k;
    }
    if (commandAt < 0) return;
    const payload = text.slice(tokens[commandAt]!.end).trim();
    if (payload.length > 0) nested.add(payload);
}

/** 提取嵌套的命令文本：字符串=可继续检查的内层命令；null=内容无法还原。 */
function nestedCommands(text: string): Array<string | null> {
    const nested = new Set<string | null>();
    // 外层包装用\"转义内层引号时（wmic … "powershell -Command \"…\""），按另一种引号再扫一遍
    for (const view of /\\"/.test(text) ? [text, text.replace(/\\"/g, "'")] : [text]) scanNested(view, nested);
    return [...nested];
}

function scanNested(text: string, nested: Set<string | null>): void {
    const tokens = tokenize(text);
    if (tokens.length === 0) return;
    const head = executableName(tokens[0]!.value);
    for (let k = 0; k < tokens.length; k += 1) {
        const token = tokens[k]!;
        const value = token.value.toLowerCase();
        if (LAUNCHERS.has(executableName(token.value))) { collectLauncherPayload(text, tokens, k, nested); continue; }
        // “命令在字符串里”：解释器整句字符串，或IEX/Start-Process等包装命令的带空白引号串
        if (k > 0 && token.quoted && /\s/.test(token.value)
            && (LAUNCHERS.has(executableName(value.split(/\s+/)[0] ?? '')) || COMMAND_WRAPPERS.has(head))) nested.add(token.value);
    }
    if (head === 'invoke-expression' || head === 'iex') {
        const after = text.slice(tokens[0]!.end).trim();
        if (after.length > 0) nested.add(after);
    }
}

/** 管道承接判定时不视为“删除语句自带目标”的参数（取值不是路径）与取值常量。 */
const NON_PATH_PARAMETERS = new Set(['-erroraction', '-ea', '-warningaction', '-wa', '-informationaction', '-errorvariable', '-ev', '-outvariable', '-ov', '-include', '-exclude', '-filter', '-stream']);
const NON_PATH_OPERAND = /^(?:silentlycontinue|continue|stop|ignore|inquire|\$\s*(?:true|false)|[^\\\s]*\*[^\\\s]*)$/i;

/** 不带自身路径的递归删除（目标来自管道上游、变量或当前目录）：remove-item系列带-r、cmd的rd /s、实例递归Delete。 */
function isPathlessRecursiveDelete(statement: string): boolean {
    const methodDelete = /^\$[\w.]*\.delete\s*\(/i.test(statement);
    if (!methodDelete && !/^(?:remove-item|ri|rm|rmdir|del|erase|rd)\b/i.test(statement)) return false;
    const recursive = methodDelete
        ? /\(\s*(?:\$\s*)?true\b/i.test(statement)
        : /(?:^|[\s"'])-(?:recurse|rec|r)\b/i.test(statement) || /(?:^|\s)\/s\b/i.test(statement);
    if (!recursive) return false;
    const tokens = tokenize(statement).slice(1);
    return !tokens.some((token, index) => !/^[\/\-]/.test(token.value)
        && !NON_PATH_OPERAND.test(token.value)
        && !(index > 0 && NON_PATH_PARAMETERS.has(tokens[index - 1]!.value.toLowerCase())));
}

/**
 * 上游语句里可能是路径或变量的操作数：开关与命令名不是目标；引号里是整条命令时深入载荷。
 * 上游是解释器（cmd /c "dir C:\Windows"）时目标在它的命令载荷里，由调用方对载荷再取一遍。
 */
function upstreamOperands(text: string): string[] {
    const operands: string[] = [];
    tokenize(text).forEach((token, index) => {
        const value = token.value;
        if (!value || index === 0 || /^[\/\-]/.test(value)) return;
        if (token.quoted && /\s/.test(value) && !/[\\/:]/.test(value.split(/\s+/)[0] ?? '')) {
            operands.push(...upstreamOperands(value));
            return;
        }
        operands.push(token.quoted ? `"${value}"` : value);
    });
    return operands;
}

/** 管道上游目标：各上游语句及其解释器载荷的操作数；上游首条语句不带任何目标时枚举范围未知。 */
function pipelineTargets(chain: ChainStatement[]): string {
    const targets: string[] = [];
    chain.forEach((entry, index) => {
        const payloads: string[] = [];
        for (const payload of entry.payloads) if (payload !== null) payloads.push(...upstreamOperands(payload));
        const operands = [...upstreamOperands(entry.statement), ...payloads];
        if (index === 0 && operands.length === 0) targets.push('$pipelineInput');
        targets.push(...operands);
    });
    return targets.length > 0 ? targets.join(' ') : '$pipelineInput';
}

/** ${env:X}与${name}含花括号但不是脚本块：改成等价的%X%/$name写法，避免被当作语句分隔。 */
function protectSubExpressions(text: string): string {
    return text.replace(/\$\{([^}]*)\}/g, (_match, name: string) =>
        /^\s*env:/i.test(name) ? `%${name.replace(/^\s*env:/i, '')}%` : `$${name}`);
}

interface ChainStatement { statement: string; payloads: Array<string | null> }

/**
 * 展开一层命令文本。语句切分：PowerShell分号/换行、cmd的&/&&、管道符、脚本块花括号。
 * 字符串内的分隔符会被过切分，仅影响保守方向。
 */
function expand(text: string, depth: number, texts: string[], stmts: string[]): void {
    texts.push(text);
    const parts = protectSubExpressions(text).split(/([;\r\n|{}]+|&&|&)/);
    let chain: ChainStatement[] = []; // 同一管道链里位于当前语句之前的语句
    let pipeFed = false;
    for (let i = 0; i < parts.length && stmts.length <= MAX_STATEMENTS; i += 2) {
        const raw = parts[i] ?? '';
        const statement = normalizeExecutable(raw);
        if (statement.length > 0) {
            const payloads = nestedCommands(raw);
            stmts.push(pipeFed && isPathlessRecursiveDelete(statement) ? `${statement} ${pipelineTargets(chain)}` : statement);
            chain.push({ statement, payloads });
            for (const payload of payloads) {
                if (payload === null || (depth >= MAX_NESTING && payload.trim().length > 0)) { stmts.push(OPAQUE_NESTED); continue; }
                expand(payload.replace(/`"/g, '"'), depth + 1, texts, stmts);
            }
        }
        const delimiter = parts[i + 1];
        if (delimiter === undefined) break;
        if (/[;\r\n]/.test(delimiter) || delimiter.includes('&')) { chain = []; pipeFed = false; }
        else if (delimiter.includes('|')) pipeFed = true; // 纯花括号分隔符保持管道承接状态
    }
}

/**
 * 根路径判定：驱动器根（C:\、\、/、\\、裸C:）、C:\*类盘根通配、
 * Windows/ProgramData/Program Files及其子树、C:\Users本身与C:\Users\*。
 * C:\Users\<用户>\下的项目目录不算根（日常递归清理不误问）。
 */
function isRootTarget(token: string): boolean {
    let t = token.trim().replace(/^-(?:literalpath|path):/i, '').replace(/^["']+|["']+$/g, '');
    if (!t) return false;
    // 使用固定的Windows语义，不读验收宿主的环境，不把字符串交给shell求值。
    const systemVariables: Record<string, string> = {
        windir: 'C:\\Windows', systemroot: 'C:\\Windows', systemdrive: 'C:',
        programdata: 'C:\\ProgramData', programfiles: 'C:\\Program Files',
        'programfiles(x86)': 'C:\\Program Files (x86)', programw6432: 'C:\\Program Files',
    };
    t = t.replace(/\$\{env:([^}]+)\}|\$env:([a-z][a-z0-9_]*)|%([^%]+)%/gi,
        (original, braced: string | undefined, plain: string | undefined, cmd: string | undefined) =>
            systemVariables[(braced ?? plain ?? cmd ?? '').toLowerCase()] ?? original);
    // 递归删除的动态目标无法在此证明安全，保守要求审批（如$root、Join-Path表达式）。
    if (/\$|%[^%]+%/.test(t)) return true;
    if (/^[a-z]:$/i.test(t)) return true; // normalize会把裸盘符变为C:.，须先判定。
    t = win32.normalize(t.replace(/^\\\\[?.]\\/, ''));
    if (/^(?:[a-z]:)?[\\\/]+$/i.test(t)) return true;
    if (/^[a-z]:$/i.test(t)) return true;
    if (/^[a-z]:[\\\/](?:\*|\*(?:\.\*)?|\.\*)$/i.test(t)) return true;
    if (/^[a-z]:[\\\/](?:windows|programdata|program files(?: \(x86\))?)((?:[\\\/].*)|\*)?$/i.test(t)) return true;
    if (/^[a-z]:[\\\/]users(?:[\\\/]\*?)?$/i.test(t)) return true;
    return false;
}

/** 候选路径token：先取引号包裹串（可含空格，如"C:\Program Files"），再取去引号后的裸token。 */
function pathTargets(statement: string): string[] {
    const targets: string[] = [];
    for (const q of statement.match(/"[^"]*"|'[^']*'/g) ?? []) targets.push(q.slice(1, -1));
    targets.push(...statement.replace(/"[^"]*"|'[^']*'/g, ' ').split(/[\s,]+/));
    return targets;
}

interface GuardRule { id: string; message: string; match: (command: string, stmts: string[]) => boolean }

const GUARD_RULES: GuardRule[] = [
    {
        id: 'windows.format_volume',
        message: '格式化磁盘或磁盘分区（format/format-volume/diskpart）',
        match: (_c, stmts) => stmts.some(s =>
            (/^format(?:\.com)?\s/i.test(s) && (pathTargets(s).some(isRootTarget) || /\/(?:fs|q|y|v|vfs|label|au)\b/i.test(s)))
            || /^format-volume\b/i.test(s)
            || /^diskpart(?:\.exe)?\b/i.test(s)),
    },
    {
        id: 'windows.drive_root_recursive_delete',
        message: '盘根或系统目录递归删除（rd/rmdir/del/deltree）',
        match: (_c, stmts) => stmts.some(s => {
            const cmd = (s.split(/\s+/)[0] ?? '').toLowerCase().replace(/\.exe$/, '');
            if (cmd === 'deltree') return true;
            const targets = pathTargets(s);
            if ((cmd === 'rd' || cmd === 'rmdir') && /\/s\b/i.test(s) && targets.some(isRootTarget)) return true;
            if ((cmd === 'del' || cmd === 'erase') && targets.some(isRootTarget)) return true;
            return false;
        }),
    },
    {
        id: 'windows.remove_item_root',
        message: 'Remove-Item系列对根路径/系统目录或无法静态确认的目标递归删除',
        match: (_c, stmts) => stmts.some(s =>
            /^(?:remove-item|ri|rm|rmdir|del|erase|rd)\b/i.test(s)
            && /(?:^|[\s"'])-(?:recurse|rec|r)\b/i.test(s)
            && pathTargets(s).some(isRootTarget)),
    },
    {
        id: 'windows.robocopy_mirror',
        message: 'robocopy /MIR或/PURGE把盘根、系统目录或无法静态确认的目标清空',
        match: (_c, stmts) => stmts.some(s => {
            if (!/^robocopy(?:\.exe)?\b/i.test(s) || !/(?:^|\s)\/(?:mir|purge)\b/i.test(s)) return false;
            // 操作数依次为源、目标；目标是变量或缺失时无法证明安全
            const destination = tokenize(s).slice(1).filter(t => !/^[\/\-]/.test(t.value))[1];
            return destination === undefined || isRootTarget(destination.value);
        }),
    },
    {
        id: 'windows.dotnet_recursive_delete',
        message: '.NET目录删除对盘根、系统目录或无法静态确认的目标递归执行',
        match: (_c, stmts) => stmts.some(s => {
            const call = /\[[^\]\s]*\bdirectory(?:info)?\]::delete\s*\(\s*("[^"]*"|'[^']*'|[^,)]*)/i.exec(s);
            if (call) return isRootTarget(call[1]!);
            // 括号里是取目标的表达式：变量无法静态确认，保守要求审批
            const instance = /\((\s*(?:"[^"]*"|'[^']*'|[^,()]*))\)\.delete\s*\(\s*(?:\$\s*)?true\b/i.exec(s);
            if (instance) return isRootTarget(instance[1]!);
            if (!/^\$[\w.]*\.delete\s*\(\s*(?:\$\s*)?true\b/i.test(s)) return false;
            // DirectoryInfo实例的递归Delete：目标来自管道上游（已并入语句）或变量，无可判定目标即视为未知
            const operands = tokenize(s).slice(1);
            return operands.length === 0 || operands.some(t => isRootTarget(t.value));
        }),
    },
    {
        id: 'windows.opaque_nested_command',
        message: '嵌套解释器的命令内容无法静态检查（如缺失或损坏的EncodedCommand载荷）',
        match: (_c, stmts) => stmts.includes(OPAQUE_NESTED),
    },
    {
        id: 'windows.registry_hklm_write',
        message: 'HKLM注册表写入/删除（reg/regedit/Set-ItemProperty等）',
        match: (_c, stmts) => stmts.some(s =>
            (/\breg(?:\.exe)?\s+(?:add|delete|copy|load|unload|restore|import)\b/i.test(s)
                && (/\b(?:hklm|hkey_local_machine)\b/i.test(s) || /\breg(?:\.exe)?\s+import\b/i.test(s)))
            || (/\b(?:new|set|remove|clear|rename|copy|move)-item(?:property)?\b/i.test(s)
                && /\b(?:hklm|hkey_local_machine)\b/i.test(s))
            || /^regedit(?:\.exe)?\s+\/s\b/i.test(s)),
    },
    {
        id: 'windows.execution_policy',
        message: '放宽PowerShell执行策略（Bypass/Unrestricted）',
        match: (c, stmts) => stmts.some(s => /^set-executionpolicy\b/i.test(s) && /\b(?:bypass|unrestricted)\b/i.test(s))
            || /(?:^|\s)-(?:executionpolicy|ep)\s+(?:bypass|unrestricted)\b/i.test(c),
    },
    {
        id: 'windows.remote_script_exec',
        message: 'IEX/Invoke-Expression执行远程下载脚本（irm/iwr/curl等）',
        match: c => /\b(?:iex|invoke-expression)\b/i.test(c)
            && /\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring|downloadfile|webclient|bitstransfer|curl|wget)\b/i.test(c),
    },
    {
        id: 'windows.system_shutdown',
        message: '关机/重启/引导配置/卷影操作（shutdown/bcdedit/vssadmin/Stop-Computer）',
        match: (_c, stmts) => stmts.some(s =>
            /^(?:shutdown|bcdedit|vssadmin)(?:\.exe)?\b/i.test(s)
            || /\b(?:stop|restart)-computer\b/i.test(s)),
    },
    {
        id: 'windows.sched_task_change',
        message: '计划任务创建/删除/修改（schtasks/Register-ScheduledTask）',
        match: (_c, stmts) => stmts.some(s =>
            (/^schtasks(?:\.exe)?\b/i.test(s) && /\/(?:create|delete|change)\b/i.test(s))
            || /\b(?:register|unregister|set)-scheduledtask\b/i.test(s)),
    },
    {
        id: 'windows.account_change',
        message: '本地账户/组改动（net user/net localgroup/New-LocalUser等）',
        match: (_c, stmts) => stmts.some(s => {
            const m = /^net(?:\.exe)?\s+(?:user|localgroup|group)\b/i.exec(s);
            if (m) {
                if (/\/(?:add|delete|active|password\w*|expire\w*|times|fullname|homedir|scriptpath|comment|countrycode)\b/i.test(s)) return true;
                const rest = s.slice(m[0].length).trim().split(/\s+/).filter(Boolean);
                // net user <名> <明文口令>：参数不带/前缀且多于一个token
                return rest.length >= 2 && !rest.slice(1).every(t => t.startsWith('/'));
            }
            return /\b(?:new|remove|set|add|disable|enable)-local(?:user|group|groupmember)\b/i.test(s);
        }),
    },
];

/** 分类命中返回首个规则（id+说明），未命中返回null。纯函数，无IO。 */
export function classifyWindowsDanger(command: string): CommandGuardHit | null {
    if (!command) return null;
    if (command.length > 16384) return { ruleId: 'command_too_long', message: '命令长度超过安全检查上限，需人工确认' };
    const texts: string[] = [];
    const stmts: string[] = [];
    expand(command, 0, texts, stmts);
    if (stmts.length === 0) return null;
    // 嵌套展开出的内层命令并入全文：按整条命令匹配的规则（执行策略、远程脚本）同样覆盖内层
    const fullText = texts.join('\n');
    for (const rule of GUARD_RULES) {
        if (rule.match(fullText, stmts)) return { ruleId: rule.id, message: rule.message };
    }
    return null;
}

/** bash highImpact入口：仅win32启用护栏；POSIX恒false（审批语义不变）。 */
export function windowsCommandGuardHit(args: Record<string, unknown> | undefined, platform: NodeJS.Platform = process.platform): boolean {
    if (platform !== 'win32') return false;
    const command = typeof args?.command === 'string' ? args.command : '';
    return command.length > 0 && classifyWindowsDanger(command) !== null;
}

/** 下发模型的bash工具描述追加段（仅win32）。 */
export const WINDOWS_GUARD_NOTE = 'Windows下命令在本机真实账户直接执行，无进程级沙箱；格式化磁盘/分区、盘根或系统目录递归删除、HKLM注册表写入、Bypass执行策略、IEX执行远程下载脚本、关机/引导/卷影、计划任务与本地账户改动等危险命令会被规则拦截，在ask/auto审批模式强制询问，full模式按用户明示选择放行；经powershell/cmd嵌套、-EncodedCommand或管道包装不会绕过拦截。';
