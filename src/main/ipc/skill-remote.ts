import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import { app } from 'electron';
import { logger } from '../utils/logger';

/**
 * 技能远程安装：把用户（或 Agent）提供的地址解析成候选直链，
 * 下载 SKILL.md / 技能 JSON，写入用户技能库（userData/skills/*.json）。
 *
 * 支持的地址形态：
 * - GitHub 仓库/目录：github.com/o/r、/tree/<branch>/<dir>、/blob/<branch>/<path>
 * - raw 直链：raw.githubusercontent.com/o/r/<ref>/<path>（路径可省略 SKILL.md）
 * - jsDelivr 镜像：cdn.jsdelivr.net/gh/o/r@<ref>/<path>（GitHub 不可达时的替代）
 * - Gitee：gitee.com/o/r[/blob/<branch>/<path>]（国内可达）
 * - 白名单域名的技能 JSON 直链
 *
 * 安全：仅 HTTPS + 域名白名单 + 重定向域名校验 + 2MB 上限；
 * 只解析文本写入 JSON，不执行任何下载内容。
 */

export interface Skill {
  id: string; name: string; description: string; icon: string;
  category: string; systemPrompt: string; temperature?: number;
  maxTokens?: number; version: string; author?: string; downloadUrl?: string;
}

const SKILL_URL_HOSTS = [
  'raw.githubusercontent.com', 'gist.githubusercontent.com', 'cdn.jsdelivr.net',
  'github.com', 'api.github.com', 'objects.githubusercontent.com',
  'gitee.com',
];

const REDIRECT_HOSTS = ['raw.githubusercontent.com', 'cdn.jsdelivr.net', 'objects.githubusercontent.com', 'gitee.com'];

export function isSkillUrlAllowed(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    return SKILL_URL_HOSTS.some((d) => parsed.hostname === d || parsed.hostname.endsWith('.' + d));
  } catch { return false; }
}

export function httpGet(url: string, timeout = 10000, allowedRedirectHosts?: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, { timeout }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        const loc = res.headers.location;
        res.resume();
        if (!loc) return reject(new Error('重定向缺少目标'));
        // 跟随重定向时校验目标域名（防白名单 URL 302 跳内网）
        if (allowedRedirectHosts) {
          try {
            const host = new URL(loc).hostname;
            if (!allowedRedirectHosts.some((d) => host === d || host.endsWith('.' + d))) {
              return reject(new Error(`重定向到非白名单域名: ${host}`));
            }
          } catch { return reject(new Error('重定向目标无效')); }
        }
        return httpGet(loc, timeout, allowedRedirectHosts).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      let body = '';
      res.on('data', (chunk: Buffer) => body += chunk.toString());
      res.on('end', () => resolve(body));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

interface ResolvedSkillSource { candidates: string[]; fallbackId: string; redirectHosts: string[] }

function slugify(input: string): string {
  // 只留安全字符（中文会被过滤），与 isValidSkillId 的规则保持一致，否则装完删不掉
  const s = input.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/^-+|-+$/g, '');
  return s || 'skill';
}

export function resolveSkillSourceUrl(rawUrl: string): ResolvedSkillSource | null {
  let u: URL;
  try { u = new URL(rawUrl); } catch { return null; }
  if (u.protocol !== 'https:') return null;

  const seg = u.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);

  // raw / jsdelivr / gitee 直链：已有文件路径就直接用，目录则补 SKILL.md
  if (u.hostname === 'cdn.jsdelivr.net') {
    // /gh/o/r@ref/path
    const m = seg.join('/').match(/^gh\/([^/]+)\/([^/@]+)@([^/]+)\/(.*)$/);
    if (!m) return null;
    const p = m[4];
    const file = p ? (/\.[a-z]+$/i.test(p) ? p : `${p}/SKILL.md`) : 'SKILL.md';
    return { candidates: [`https://cdn.jsdelivr.net/gh/${m[1]}/${m[2]}@${m[3]}/${file}`], fallbackId: slugify(m[2] + '-' + m[3]), redirectHosts: REDIRECT_HOSTS };
  }
  if (u.hostname === 'gitee.com') {
    // o/r/raw/<ref>/<path> 已是 raw；o/r[/blob/<ref>/<path>] 需转换
    let ref = 'master';
    let p = seg.slice(2).join('/');
    if (seg[2] === 'raw' || seg[2] === 'blob') { ref = seg[3]; p = seg.slice(4).join('/'); }
    const file = p ? (/\.[a-z]+$/i.test(p) ? p : `${p}/SKILL.md`) : 'SKILL.md';
    return { candidates: [`https://gitee.com/${seg[0]}/${seg[1]}/raw/${ref}/${file}`], fallbackId: slugify(seg[1]), redirectHosts: REDIRECT_HOSTS };
  }
  if (u.hostname === 'raw.githubusercontent.com') {
    // o/r/<ref>/<path>
    const [o, r, ref, ...rest] = seg;
    if (!o || !r || !ref) return null;
    const p = rest.join('/');
    const file = p ? (/\.[a-z]+$/i.test(p) ? p : `${p}/SKILL.md`) : 'SKILL.md';
    return { candidates: [`https://raw.githubusercontent.com/${o}/${r}/${ref}/${file}`], fallbackId: slugify(r), redirectHosts: REDIRECT_HOSTS };
  }

  // github.com 页面地址
  if (u.hostname === 'github.com' || u.hostname === 'www.github.com') {
    const [o, r, kind, ...rest] = seg;
    if (!o || !r) return null;
    const candidates: string[] = [];
    let branch: string | null = null;
    let dir = '';
    if ((kind === 'tree' || kind === 'blob') && rest.length > 0) {
      branch = rest[0];
      dir = rest.slice(1).join('/');
    }
    const mkPath = () => (dir ? (/\.[a-z]+$/i.test(dir) ? dir : `${dir}/SKILL.md`) : 'SKILL.md');
    const refs = branch ? [branch] : ['HEAD', 'main', 'master'];
    for (const ref of refs) candidates.push(`https://raw.githubusercontent.com/${o}/${r}/${ref}/${mkPath()}`);
    if (!branch) {
      // jsDelivr 不认 HEAD：给 main / master 两条国内可达的镜像
      for (const ref of ['main', 'master']) candidates.push(`https://cdn.jsdelivr.net/gh/${o}/${r}@${ref}/${mkPath()}`);
    }
    return { candidates: [...new Set(candidates)], fallbackId: slugify(r), redirectHosts: REDIRECT_HOSTS };
  }

  return null;
}

/** SKILL.md frontmatter 解析（不引依赖，够用就好） */
export function parseSkillMarkdown(md: string): { meta: Record<string, string>; body: string } {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: md };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_-]+)\s*:\s*(.*)$/);
    if (kv) meta[kv[1].trim().toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: m[2] || '' };
}

export function skillFromMarkdown(md: string, sourceUrl: string, fallbackId: string): Skill {
  const { meta, body } = parseSkillMarkdown(md);
  const name = meta.name || fallbackId;
  const id = slugify(meta.name || fallbackId);
  const instruction = body.trim() || `围绕「${name}」为用户提供专业帮助。`;
  return {
    id,
    name,
    description: meta.description || `从 ${sourceUrl} 安装的技能`,
    icon: meta.icon || '🧩',
    category: meta.category || 'utility',
    systemPrompt: `你正在使用「${name}」技能。严格按以下说明行事：\n\n${instruction}`,
    version: meta.version || '1.0',
    author: meta.author || new URL(sourceUrl).hostname,
    downloadUrl: sourceUrl,
  };
}

function getSkillsDir(): string {
  const dir = path.join(app.getPath('userData'), 'skills');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 从地址下载并安装技能：JSON 直链或 SKILL.md（GitHub/Gitee/jsDelivr 均可，自动尝试镜像） */
export async function installSkillFromUrl(url: string): Promise<{ success: boolean; error?: string; skill?: Skill }> {
  if (!isSkillUrlAllowed(url)) {
    return { success: false, error: 'URL 不在允许的域名列表中（支持 github.com / gitee.com / raw.githubusercontent.com / cdn.jsdelivr.net）' };
  }
  const resolved = resolveSkillSourceUrl(url);
  if (!resolved) return { success: false, error: '无法识别的技能地址格式' };

  let lastErr = '';
  let raw = '';
  let finalUrl = '';
  for (const candidate of resolved.candidates) {
    try {
      raw = await httpGet(candidate, 30000, resolved.redirectHosts);
      finalUrl = candidate;
      break;
    } catch (e) {
      lastErr = (e as Error).message;
    }
  }
  if (!raw) {
    return { success: false, error: `下载失败（${lastErr}）。已尝试 ${resolved.candidates.length} 个地址；国内网络建议改用 gitee 或 jsDelivr 链接` };
  }
  if (raw.length > 2 * 1024 * 1024) return { success: false, error: '内容过大（>2MB）' };

  try {
    let skill: Skill;
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      skill = JSON.parse(trimmed) as Skill;
      if (!skill.id || !skill.name || !/^[a-zA-Z0-9_-]{1,64}$/.test(skill.id)) return { success: false, error: '技能 JSON 格式无效（需要合法的 id/name）' };
    } else {
      skill = skillFromMarkdown(raw, finalUrl, resolved.fallbackId);
    }
    if (!skill.systemPrompt?.trim()) return { success: false, error: '技能没有可用内容（缺 systemPrompt 或正文）' };
    const filePath = path.join(getSkillsDir(), `${skill.id}.json`);
    fs.writeFileSync(filePath, JSON.stringify(skill, null, 2), 'utf-8');
    logger.info(`技能已从地址安装: ${skill.id} <- ${finalUrl}`);
    return { success: true, skill };
  } catch (e) {
    return { success: false, error: `解析失败: ${(e as Error).message}` };
  }
}
