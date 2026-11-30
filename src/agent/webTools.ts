import { request as httpsRequest } from 'node:https';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { ApiError } from '../../contracts/errors.js';
import { createWebSearcher, parseSearchHttpResponse, type SearchHttpRequest } from './searchProviders.js';
import type { EnabledSearchProvider } from '../../contracts/search.js';
export { SEARCH_PROVIDERS, type SearchProvider, type WebSearchToolResult } from '../../contracts/search.js';
import { resolvePinnedAddress, publicAddress } from '../models/network.js';

/**
 * 联网工具（web_fetch / web_search）的可信执行实现。
 * 与文件抓取资源（files/broker.ts）分离：这里面向 Agent 工具返回文本而非入库资源。
 * 安全边界：仅公开 HTTPS；DNS 解析固定首个公开地址（Fake-IP 走公共 DNS 复核）；
 * 重定向逐跳复核，最多 3 跳；响应与正文有大小上限；无 Cookie/凭据外带。
 */

const FETCH_TIMEOUT_MS = 20_000;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS = 20_000;
const MAX_REDIRECT_HOPS = 3;
const SEARCH_TIMEOUT_MS = 25_000;
const MAX_SEARCH_BYTES = 1024 * 1024;


// —— 抓取结果缓存（进程内 LRU，与上游 webfetch cache 语义对齐的最小实现） ——

interface CacheEntry { at: number; result: WebFetchToolResult }
const fetchCache = new Map<string, CacheEntry>();
const FETCH_CACHE_TTL_MS = 10 * 60_000;
const FETCH_CACHE_CAPACITY = 50;

export function clearFetchCache(): void { fetchCache.clear(); }

export interface WebFetchToolResult {
    url: string;
    finalUrl: string;
    status: number;
    contentType: string;
    title: string | null;
    content: string;
    truncated: boolean;
    cache: 'hit' | 'miss';
    fetchedAt: string;
}

interface PinnedResponse { status: number; headers: Headers; bytes: Buffer; url: string }

async function pinnedRequest(url: URL, init: { method: string; headers: Record<string, string>; body?: Buffer; signal: AbortSignal; maxBytes: number; timeoutMs?: number }): Promise<PinnedResponse> {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const chosen = await resolvePinnedAddress(host, init.signal);
    return new Promise<PinnedResponse>((resolve, reject) => {
        const req = httpsRequest(url, {
            method: init.method,
            headers: init.headers,
            signal: init.signal,
            lookup: ((_name: string, opts: { all?: boolean }, callback: (...args: unknown[]) => void) =>
                opts.all ? callback(null, [chosen]) : callback(null, chosen.address, chosen.family)) as never,
        }, response => {
            const chunks: Buffer[] = [];
            let size = 0;
            response.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > init.maxBytes) { req.destroy(); reject(new ApiError('INPUT_TOO_LARGE', `响应超过 ${(init.maxBytes / 1024 / 1024).toFixed(0)}MiB 上限`)); return; }
                chunks.push(chunk);
            });
            response.on('end', () => {
                const headers = new Headers();
                for (const [key, value] of Object.entries(response.headers))
                    if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
                resolve({ status: response.statusCode ?? 502, headers, bytes: Buffer.concat(chunks), url: url.href });
            });
            response.on('error', () => reject(new ApiError('PROVIDER_ERROR', '响应中断，请重试')));
        });
        req.setTimeout(init.timeoutMs ?? FETCH_TIMEOUT_MS, () => req.destroy(new ApiError('MODEL_TIMEOUT', '请求已取消或超时')));
        req.on('error', error => reject(error instanceof ApiError ? error : new ApiError(init.signal.aborted ? 'MODEL_TIMEOUT' : 'PROVIDER_ERROR', init.signal.aborted ? '请求已取消或超时' : `无法连接：${error.message.slice(0, 80)}`)));
        if (init.body) req.write(init.body);
        req.end();
    });
}

function assertFetchableUrl(rawUrl: string): URL {
    let url: URL;
    try { url = new URL(rawUrl.trim()); }
    catch { throw new ApiError('VALIDATION_FAILED', 'URL 无效'); }
    if (url.protocol !== 'https:') throw new ApiError('VALIDATION_FAILED', '仅支持 https:// 地址');
    if (url.username || url.password || url.hash) throw new ApiError('VALIDATION_FAILED', 'URL 不能包含账号信息或锚点');
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (isIPHost(hostname) && !publicAddress(hostname)) throw new ApiError('POLICY_DENIED', '目标地址不受允许（内网/本机地址）');
    return url;
}

/** MCP 远程传输复用同一传输纪律：https/DNS 钉扎/私网拒绝/大小上限。仅 POST JSON；上限对齐 runner 帧 8MiB。 */
export async function pinnedJsonPost(rawUrl: string, headers: Record<string, string>, body: unknown, timeoutMs: number): Promise<PinnedResponse> {
    const url = assertFetchableUrl(rawUrl);
    const maxBytes = 8 * 1024 * 1024;
    const response = await pinnedRequest(url, {
        method: 'POST',
        headers,
        body: Buffer.from(JSON.stringify(body), 'utf8'),
        signal: AbortSignal.timeout(timeoutMs),
        maxBytes,
        timeoutMs,
    });
    const bytes = decompressResponseBytes(response.bytes, response.headers.get('content-encoding'), maxBytes);
    return bytes === response.bytes ? response : { ...response, bytes };
}

function isIPHost(hostname: string): boolean {
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname.includes(':');
}

async function boundedFetchPage(url: URL, hop: number, chain: string[], signal: AbortSignal): Promise<PinnedResponse> {
    if (hop > MAX_REDIRECT_HOPS) throw new ApiError('VALIDATION_FAILED', '重定向次数过多');
    const response = await pinnedRequest(url, {
        method: 'GET',
        headers: { 'user-agent': 'PrismAgent/0.2 web-fetch', accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.6' },
        signal,
        maxBytes: MAX_FETCH_BYTES,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new ApiError('VALIDATION_FAILED', '重定向缺少目标地址');
        const next = new URL(location, url);
        if (next.protocol !== 'https:') throw new ApiError('POLICY_DENIED', '重定向目标须仍为 https://');
        if (next.username || next.password) throw new ApiError('POLICY_DENIED', '重定向目标不能包含账号信息');
        if (chain.includes(next.href)) throw new ApiError('VALIDATION_FAILED', '检测到重定向环');
        const nextHost = next.hostname.replace(/^\[|\]$/g, '');
        if (isIPHost(nextHost) && !publicAddress(nextHost)) throw new ApiError('POLICY_DENIED', '重定向目标不受允许');
        return boundedFetchPage(next, hop + 1, [...chain, url.href], signal);
    }
    if (response.status >= 400) throw new ApiError('PROVIDER_ERROR', `目标返回 HTTP ${response.status}`);
    return response;
}

/** 极简 HTML→文本：去 script/style，块级换行，剥标签，解常用实体。 */
export function extractHtmlText(html: string): { title: string | null; text: string } {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    let text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|blockquote|pre|table|ul|ol)>/gi, '\n')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');
    text = decodeEntities(text).replace(/[ \t\r\f\v]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
        // 内联标签已折叠成空格，会在中文句内留下"回购或 增持计划"式空格——中文不需要它们，
        // 且模型逐字复述引文时会在tokenizer层归一化，留着只会让引文校验误拒（2026-11-22实机4/7拒绝皆此因）。
        .replace(CJK_INLINE_SPACES, '$1');
    return { title: titleMatch ? decodeEntities(titleMatch[1]!).trim().slice(0, 200) : null, text };
}

/** CJK字符类（含中文标点与全角形式），供HTML清洗与引文校验共用。 */
const CJK_CLASS = '\\u4e00-\\u9fff\\u3400-\\u4dbf\\u3000-\\u303f\\uff00-\\uffef';
const CJK_INLINE_SPACES = new RegExp(`([${CJK_CLASS}])[ \\t]+(?=[${CJK_CLASS}])`, 'g');

/** 列表分隔标点等价类：全半宽逗号/顿号/分号/冒号互为变体。tokenizer复述时惯常替换分隔符
 *  （2026-11-23实机：资料「，」被复述为「、」致引文误拒）；句内语气不变，不属实质改写。
 *  终止标点（。！？）与引号不在类内——句界与语气变化仍按逐字失配拒绝。 */
const SEPARATOR_PUNCT = /[，、,;；：:]/g;
const CJK_PUNCT_CLASS = '\\u3000-\\u303f\\uff00-\\uffef';
const SPACE_BEFORE_CJK_PUNCT = new RegExp(`[ \\t\\r\\n\\f\\v\\u00a0\\u3000]+(?=[${CJK_PUNCT_CLASS}])`, 'g');
const SPACE_AFTER_CJK_PUNCT = new RegExp(`([${CJK_PUNCT_CLASS}])[ \\t\\r\\n\\f\\v\\u00a0\\u3000]+`, 'g');
const CJK_ADJACENT_SPACES = new RegExp(`([${CJK_CLASS}])[ \\t\\r\\n\\f\\v\\u00a0\\u3000]+(?=[${CJK_CLASS}])`, 'g');

/** 引文校验侧的归一化：①分隔标点归一到全角逗号；②CJK标点邻接空白剥离（抓取清洗折行/nbsp/全角空格）；
 *  ③CJK汉字邻接空白剥离。改写、换词、拉丁词间空格仍会被逐字校验拒绝。 */
export function normalizeQuoteText(text: string): string {
    return text
        .replace(SEPARATOR_PUNCT, '，')
        .replace(SPACE_BEFORE_CJK_PUNCT, '')
        .replace(SPACE_AFTER_CJK_PUNCT, '$1')
        .replace(CJK_ADJACENT_SPACES, '$1');
}

function decodeEntities(input: string): string {
    return input
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#0?39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, code: string) => {
            const point = Number(code);
            return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
        });
}

export async function fetchUrlText(rawUrl: string, opts: { fresh?: boolean } = {}): Promise<WebFetchToolResult> {
    const url = assertFetchableUrl(rawUrl);
    const cacheKey = url.href;
    if (!opts.fresh) {
        const cached = fetchCache.get(cacheKey);
        if (cached && Date.now() - cached.at < FETCH_CACHE_TTL_MS) {
            fetchCache.delete(cacheKey);
            fetchCache.set(cacheKey, cached); // LRU touch
            return { ...cached.result, cache: 'hit' };
        }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS + 5_000);
    try {
        const response = await boundedFetchPage(url, 0, [url.href], controller.signal);
        const rawContentType = response.headers.get('content-type') ?? 'application/octet-stream';
        const contentType = rawContentType.split(';')[0]!.trim().toLowerCase();
        const body = decompressResponseBytes(response.bytes, response.headers.get('content-encoding'), MAX_FETCH_BYTES);
        let title: string | null = null;
        let text: string;
        if (contentType === 'text/html' || contentType === 'application/xhtml+xml') {
            const extracted = extractHtmlText(decodeResponseText(body, rawContentType, true));
            title = extracted.title;
            text = extracted.text;
        }
        else if (/^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded))/.test(contentType) || contentType === 'application/octet-stream' && looksLikeText(body)) {
            text = decodeResponseText(body, rawContentType, false);
        }
        else {
            throw new ApiError('VALIDATION_FAILED', `不支持的响应类型（${contentType}），仅抓取文本类内容`);
        }
        if (text.includes('\0')) throw new ApiError('VALIDATION_FAILED', '响应疑似二进制内容，已拒绝');
        const truncated = text.length > MAX_TEXT_CHARS;
        const result: WebFetchToolResult = {
            url: url.href,
            finalUrl: response.url,
            status: response.status,
            contentType,
            title,
            content: truncated ? text.slice(0, MAX_TEXT_CHARS) : text,
            truncated,
            cache: 'miss',
            fetchedAt: new Date().toISOString(),
        };
        fetchCache.set(cacheKey, { at: Date.now(), result });
        while (fetchCache.size > FETCH_CACHE_CAPACITY) {
            const oldest = fetchCache.keys().next().value;
            if (oldest === undefined) break;
            fetchCache.delete(oldest);
        }
        return result;
    }
    finally {
        clearTimeout(timer);
    }
}

function looksLikeText(bytes: Buffer): boolean {
    const sample = bytes.subarray(0, Math.min(bytes.length, 4096));
    return !sample.includes(0);
}

/** 限长解压常见 HTTP 压缩响应，避免服务端忽略请求头返回 gzip/br 时直接解出乱码，同时防解压炸弹。 */
export function decompressResponseBytes(bytes: Buffer, contentEncoding: string | null, maxBytes: number): Buffer {
    const encoding = (contentEncoding ?? '').split(',')[0]!.trim().toLowerCase();
    if (!encoding || encoding === 'identity') return bytes;
    try {
        if (encoding === 'gzip' || encoding === 'x-gzip') return gunzipSync(bytes, { maxOutputLength: maxBytes });
        if (encoding === 'deflate') return inflateSync(bytes, { maxOutputLength: maxBytes });
        if (encoding === 'br') return brotliDecompressSync(bytes, { maxOutputLength: maxBytes });
        return bytes;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE') throw new ApiError('INPUT_TOO_LARGE', `解压后响应超过 ${(maxBytes / 1024 / 1024).toFixed(0)}MiB 上限`);
        return bytes;
    }
}

function normalizeCharset(raw: string | null | undefined): string | null {
    if (!raw) return null;
    const cleaned = raw.trim().replace(/^["']|["']$/g, '').toLowerCase();
    if (!cleaned) return null;
    if (/^(gb2312|gb_2312|gb_2312-80|gbk|x-gbk|csgb2312|gb18030)$/.test(cleaned)) return 'gb18030';
    if (/^utf-?8$/.test(cleaned)) return 'utf-8';
    return cleaned;
}

function detectHtmlMetaCharset(bytes: Buffer): string | null {
    const head = bytes.subarray(0, Math.min(bytes.length, 4096)).toString('latin1');
    const direct = /<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i.exec(head);
    if (direct?.[1]) return normalizeCharset(direct[1]);
    const equiv = /<meta[^>]+http-equiv\s*=\s*["']?content-type["']?[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([a-zA-Z0-9._-]+)/i.exec(head);
    if (equiv?.[1]) return normalizeCharset(equiv[1]);
    return null;
}

function tryDecode(bytes: Buffer, label: string, fatal = false): string | null {
    try { return new TextDecoder(label, { fatal }).decode(bytes); }
    catch { return null; }
}

function replacementCount(text: string): number {
    let count = 0;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0xfffd) count++;
    return count;
}

/** 网页文本解码：BOM → HTTP Content-Type charset → HTML meta charset → UTF-8 严格失败时回退 GB18030。 */
export function decodeResponseText(bytes: Buffer, contentTypeHeader: string, isHtml: boolean): string {
    if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes);
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);

    const headerMatch = /charset\s*=\s*([^;\s]+)/i.exec(contentTypeHeader);
    const declared = normalizeCharset(headerMatch?.[1]) ?? (isHtml ? detectHtmlMetaCharset(bytes) : null);
    if (declared && declared !== 'utf-8') {
        const decoded = tryDecode(bytes, declared, false);
        if (decoded !== null) return decoded;
    }
    const strictUtf8 = tryDecode(bytes, 'utf-8', true);
    if (strictUtf8 !== null) return strictUtf8;
    const looseUtf8 = new TextDecoder('utf-8').decode(bytes);
    const gbk = tryDecode(bytes, 'gb18030', false);
    if (gbk !== null && replacementCount(gbk) < replacementCount(looseUtf8)) return gbk;
    return looseUtf8;
}

// —— 搜索 ——

async function requestSearchJson(request: SearchHttpRequest, provider: EnabledSearchProvider): Promise<unknown> {
    const parsed = assertFetchableUrl(request.url);
    const payload = request.body === undefined ? undefined : Buffer.from(request.body, 'utf8');
    if (payload && payload.byteLength > 128 * 1024) throw new ApiError('INPUT_TOO_LARGE', '搜索请求超过大小限制');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    try {
        const response = await pinnedRequest(parsed, {
            method: request.method,
            headers: { 'user-agent': 'PrismAgent/0.2 web-search', ...request.headers },
            body: payload, signal: controller.signal, maxBytes: MAX_SEARCH_BYTES, timeoutMs: SEARCH_TIMEOUT_MS,
        });
        const decoded = decompressResponseBytes(response.bytes, response.headers.get('content-encoding'), MAX_SEARCH_BYTES);
        return parseSearchHttpResponse(response.status, decoded.toString('utf8'), provider);
    }
    finally { clearTimeout(timer); }
}

export const searchWeb = createWebSearcher(requestSearchJson);
