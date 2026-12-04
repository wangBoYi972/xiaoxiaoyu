/**
 * 技能地址解析自检：白名单 / 各类地址形态 → 候选直链 / SKILL.md frontmatter 解析。
 * 不联网。运行：node _test/skill-url-check.cjs
 */
const path = require('path');
const { isSkillUrlAllowed, resolveSkillSourceUrl, parseSkillMarkdown, skillFromMarkdown } = require(path.join(__dirname, '../dist/main/ipc/skill-remote.js'));

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

// ===== 白名单 =====
check('github.com 允许', isSkillUrlAllowed('https://github.com/anthropics/skills'));
check('raw 直链允许', isSkillUrlAllowed('https://raw.githubusercontent.com/o/r/main/SKILL.md'));
check('gitee 允许', isSkillUrlAllowed('https://gitee.com/o/r'));
check('jsdelivr 允许', isSkillUrlAllowed('https://cdn.jsdelivr.net/gh/o/r@main/SKILL.md'));
check('http 被拒', !isSkillUrlAllowed('http://github.com/o/r'));
check('任意域名被拒', !isSkillUrlAllowed('https://evil.example.com/skill.json'));
check('内网地址被拒', !isSkillUrlAllowed('https://localhost/skill.json'));

// ===== GitHub 仓库根 =====
const r1 = resolveSkillSourceUrl('https://github.com/anthropics/skills');
check('仓库根解析成功', !!r1);
check('仓库根候选含 HEAD/main/master raw', !!r1 && r1.candidates.some((c) => c.includes('raw.githubusercontent.com/anthropics/skills/HEAD/SKILL.md')));
check('仓库根候选含 jsDelivr 镜像', !!r1 && r1.candidates.some((c) => c.includes('cdn.jsdelivr.net/gh/anthropics/skills@main/SKILL.md')));
check('仓库根 fallbackId', !!r1 && r1.fallbackId === 'skills', r1 && r1.fallbackId);

// ===== GitHub tree 目录 =====
const r2 = resolveSkillSourceUrl('https://github.com/o/r/tree/main/skills/pdf');
check('tree 目录 → SKILL.md', !!r2 && r2.candidates.includes('https://raw.githubusercontent.com/o/r/main/skills/pdf/SKILL.md'), r2 && r2.candidates[0]);

// ===== GitHub blob 文件 =====
const r3 = resolveSkillSourceUrl('https://github.com/o/r/blob/main/docs/SKILL.md');
check('blob 文件直链', !!r3 && r3.candidates.includes('https://raw.githubusercontent.com/o/r/main/docs/SKILL.md'));

// ===== raw 直链 =====
const r4 = resolveSkillSourceUrl('https://raw.githubusercontent.com/o/r/main/skills/x/SKILL.md');
check('raw 直链透传', !!r4 && r4.candidates.length === 1 && r4.candidates[0].endsWith('skills/x/SKILL.md'));

// ===== Gitee =====
const r5 = resolveSkillSourceUrl('https://gitee.com/o/r/blob/master/skills/x');
check('gitee blob → raw', !!r5 && r5.candidates.includes('https://gitee.com/o/r/raw/master/skills/x/SKILL.md'), r5 && r5.candidates[0]);
const r5b = resolveSkillSourceUrl('https://gitee.com/o/r');
check('gitee 仓库根默认 master', !!r5b && r5b.candidates[0] === 'https://gitee.com/o/r/raw/master/SKILL.md');

// ===== jsDelivr 目录 =====
const r6 = resolveSkillSourceUrl('https://cdn.jsdelivr.net/gh/o/r@main/skills/x');
check('jsdelivr 目录补 SKILL.md', !!r6 && r6.candidates[0] === 'https://cdn.jsdelivr.net/gh/o/r@main/skills/x/SKILL.md');

// ===== 非法形态 =====
check('http 地址返回 null', resolveSkillSourceUrl('http://github.com/o/r') === null);
check('未知域名返回 null', resolveSkillSourceUrl('https://gitlab.com/o/r') === null);
check('格式错误的 jsdelivr 返回 null', resolveSkillSourceUrl('https://cdn.jsdelivr.net/npm/react') === null);

// ===== SKILL.md frontmatter =====
const md = `---
name: pdf 处理
description: PDF 读取与生成
version: 2.0
---

你是 PDF 专家。第一步：读文件。第二步：处理。`;
const parsed = parseSkillMarkdown(md);
check('frontmatter 解析 name', parsed.meta.name === 'pdf 处理');
const skill = skillFromMarkdown(md, 'https://github.com/o/r', 'r');
check('frontmatter 转 Skill id（中文被过滤，仅安全字符）', /^[a-z0-9_-]+$/.test(skill.id) && skill.id.length > 0, skill.id);
check('frontmatter 转 Skill name', skill.name === 'pdf 处理');
check('正文进 systemPrompt', skill.systemPrompt.includes('第一步：读文件'));
check('元信息填充', skill.version === '2.0' && skill.description === 'PDF 读取与生成');

// 无 frontmatter 的 md：全文当正文
const skill2 = skillFromMarkdown('直接干活：写快一点。', 'https://x/y', 'y');
check('无 frontmatter 全文当指令', skill2.systemPrompt.includes('写快一点') && skill2.id === 'y');

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);
