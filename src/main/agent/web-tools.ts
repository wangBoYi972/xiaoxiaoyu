/**
 * 联网工具：web_fetch / web_search。
 *
 * 为什么必须有：模型对没见过的报错、新版本 API、冷门库的行为会编造。
 * 能自己去读官方文档，比任何提示词工程都有效。
 *
 * 安全边界：
 *   - 只允许 http/https
 *   - 拒绝 localhost / 回环 / 私有网段字面量（防 SSRF 打到内网服务）
 *   - 响应体截断，不把整页 HTML 灌进上下文
 */

const FETCH_TIMEOUT_MS = 20_000;
const MAX_BODY_CHARS = 24_000;
const MAX_HTML_BYTES = 3 * 1024 * 1024;

const PRIVATE_HOST_RE = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/i;

function assertPublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`URL 不合法: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`只支持 http/https，收到 ${url.protocol}`);
  }
  if (PRIVATE_HOST_RE.test(url.hostname)) {
    throw new Error(`拒绝访问内网/本机地址: ${url.hostname}`);
  }
  return url;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

/** 极简 HTML 转文本：去掉脚本样式，块级标签转换行，其余标签剥掉 */
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<\/(p|div|section|article|li|tr|h[1-6]|pre|blockquote)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

export interface FetchResult {
  url: string;
  title?: string;
  contentType: string;
  text: string;
  truncated: boolean;
}

export async function webFetch(rawUrl: string, maxChars = MAX_BODY_CHARS): Promise<FetchResult> {
  const url = assertPublicUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
        'accept': 'text/html,application/json,text/plain,*/*',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText} — ${url.toString()}`);
    }

    const contentType = response.headers.get('content-type') || 'unknown';
    const raw = await response.text();
    const clipped = raw.length > MAX_HTML_BYTES ? raw.slice(0, MAX_HTML_BYTES) : raw;

    const isHtml = /html/i.test(contentType);
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(clipped);
    let text = isHtml ? htmlToText(clipped) : clipped;
    const truncated = text.length > maxChars;
    if (truncated) text = `${text.slice(0, maxChars)}\n…(内容已截断，原文 ${text.length} 字符)`;

    return {
      url: response.url || url.toString(),
      title: titleMatch ? decodeEntities(titleMatch[1]).trim().slice(0, 200) : undefined,
      contentType,
      text,
      truncated,
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface SearchItem {
  title: string;
  url: string;
  snippet: string;
}

function normalizeBingUrl(href: string): string {
  // Bing 常返回 /ck/a?...&u=a1aHR0cHM6... 的跳转链接，解开 base64 目标
  try {
    const u = new URL(href, 'https://cn.bing.com');
    const encoded = u.searchParams.get('u');
    if (encoded && encoded.startsWith('a1')) {
      const decoded = Buffer.from(encoded.slice(2), 'base64').toString('utf8');
      if (/^https?:\/\//.test(decoded)) return decoded;
    }
    return u.toString();
  } catch {
    return href;
  }
}

async function searchBing(query: string): Promise<SearchItem[]> {
  const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN&ensearch=0`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
      'accept-language': 'zh-CN,zh;q=0.9',
    },
  });
  if (!res.ok) throw new Error(`Bing 返回 HTTP ${res.status}`);
  const html = await res.text();

  const items: SearchItem[] = [];
  const blockRe = /<li class="b_algo"[\s\S]*?<\/li>/gi;
  const blocks = html.match(blockRe) || [];
  for (const block of blocks) {
    const linkMatch = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!linkMatch) continue;
    const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    items.push({
      title: htmlToText(linkMatch[2]).slice(0, 160),
      url: normalizeBingUrl(linkMatch[1]),
      snippet: snippetMatch ? htmlToText(snippetMatch[1]).slice(0, 300) : '',
    });
    if (items.length >= 8) break;
  }
  return items;
}

async function searchDuckDuckGo(query: string): Promise<SearchItem[]> {
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: `q=${encodeURIComponent(query)}`,
  });
  if (!res.ok) throw new Error(`DuckDuckGo 返回 HTTP ${res.status}`);
  const html = await res.text();

  const items: SearchItem[] = [];
  const linkRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;

  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html)) !== null) snippets.push(htmlToText(sm[1]).slice(0, 300));

  let lm: RegExpExecArray | null;
  while ((lm = linkRe.exec(html)) !== null) {
    let href = lm[1];
    const uddg = /[?&]uddg=([^&]+)/.exec(href);
    if (uddg) {
      try { href = decodeURIComponent(uddg[1]); } catch { /* 保留原值 */ }
    }
    items.push({
      title: htmlToText(lm[2]).slice(0, 160),
      url: href,
      snippet: snippets[items.length] || '',
    });
    if (items.length >= 8) break;
  }
  return items;
}

export async function webSearch(query: string): Promise<{ items: SearchItem[]; engine: string }> {
  const trimmed = query.trim();
  if (!trimmed) throw new Error('缺少查询词');

  const engines: Array<{ name: string; run: (q: string) => Promise<SearchItem[]> }> = [
    { name: 'bing', run: searchBing },
    { name: 'duckduckgo', run: searchDuckDuckGo },
  ];
  const errors: string[] = [];
  for (const engine of engines) {
    try {
      const items = await engine.run(trimmed);
      if (items.length > 0) return { items, engine: engine.name };
      errors.push(`${engine.name}: 无结果`);
    } catch (error: any) {
      errors.push(`${engine.name}: ${error?.message || String(error)}`);
    }
  }
  throw new Error(`所有搜索源都失败（${errors.join('；')}）。可改用 web_fetch 直接访问已知文档地址。`);
}
