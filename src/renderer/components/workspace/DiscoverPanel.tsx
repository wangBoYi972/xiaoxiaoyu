// 「发现」面板：可浏览的技能市场（WorkBuddy 式）
// 数据源：① 本地精选目录（内置，无需联网）；② 远程技能仓库（若配置了 skillRepoUrl）。
// 一键安装走 api.installSkill({ skill })，已安装技能显示「已安装」。
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Button, Input, Tag, Typography, Empty, message, Spin, Space, Tooltip,
} from 'antd';
import {
  AppstoreOutlined, SearchOutlined, CloudDownloadOutlined, CheckCircleOutlined,
  CodeOutlined, EditOutlined, BarChartOutlined, BulbOutlined, RobotOutlined,
  ReloadOutlined, LinkOutlined, SettingOutlined,
} from '@ant-design/icons';
import type { SkillItem } from '../../../api/transport';
import api from '../../../api';
import { useSettingsStore } from '../../stores/settings-store';

const { Text, Paragraph } = Typography;

const CAT_ICONS: Record<string, React.ReactNode> = {
  coding: <CodeOutlined />, writing: <EditOutlined />, analysis: <BarChartOutlined />,
  creative: <BulbOutlined />, utility: <RobotOutlined />,
};
const CAT_NAMES: Record<string, string> = {
  coding: '编程', writing: '写作', analysis: '分析', creative: '创意', utility: '通用',
};

/** 本地精选技能：mkt- 前缀避免与内置/用户技能 id 冲突，安装后即为自定义技能 */
const FEATURED_SKILLS: SkillItem[] = [
  {
    id: 'mkt-code-reviewer', name: '代码审查官', icon: '🔍', category: 'coding',
    description: '逐行审查代码，指出 bug、性能隐患、安全问题与可读性改进，给出可落地的修改建议。',
    systemPrompt: '你是一位资深代码审查专家。请从正确性、安全性、性能、可维护性和规范五个维度审查代码，按严重程度分级列出问题，每条给出具体位置、原因和修复建议。不要泛泛而谈，不要声称执行了你没有做的操作。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-test-writer', name: '单元测试生成器', icon: '🧪', category: 'coding',
    description: '为函数/类生成完整单元测试，覆盖正常、边界与异常场景，遵循项目现有测试框架。',
    systemPrompt: '你是单元测试专家。请分析目标代码的行为契约，生成覆盖正常路径、边界条件和异常场景的测试用例。遵循项目已有的测试框架与命名风格，测试要可运行、断言要明确。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-refactor', name: '重构顾问', icon: '♻️', category: 'coding',
    description: '识别代码坏味道，给出保持行为不变的重构方案与分步实施路径。',
    systemPrompt: '你是重构专家。请识别代码中的坏味道（重复、过长函数、过深嵌套、职责混乱等），给出保持外部行为不变的重构方案，按风险从低到高分步说明，并指出每步如何验证行为未变。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-sql-tuner', name: 'SQL 调优师', icon: '🗄️', category: 'coding',
    description: '分析慢查询、设计索引、优化执行计划，兼容 MySQL / PostgreSQL / SQL Server。',
    systemPrompt: '你是数据库性能专家。请分析 SQL 的执行计划与索引使用情况，指出全表扫描、索引失效、隐式转换等问题，给出优化后的 SQL 与索引建议，并说明每种数据库的语法差异。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-git-commit', name: '提交信息助手', icon: '📦', category: 'coding',
    description: '根据改动内容生成规范、简洁、符合 Conventional Commits 的提交信息。',
    systemPrompt: '你是 Git 提交信息专家。请根据代码改动生成符合 Conventional Commits 规范的提交信息：类型(feat/fix/refactor/docs/test/chore)、简短主题、必要的正文说明。主题不超过 50 字，用中文。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-weekly-report', name: '周报生成器', icon: '📅', category: 'writing',
    description: '把零散的工作记录整理成结构化周报：本周完成、遇到问题、下周计划。',
    systemPrompt: '你是周报撰写助手。请把用户提供的零散工作记录整理成结构清晰的周报，包含：本周完成（按项目分组、量化成果）、遇到的问题与解决方案、下周计划。语言简洁专业，突出结果而非过程。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-tech-writer', name: '技术文档撰写', icon: '📖', category: 'writing',
    description: '编写 API 文档、设计说明、README 与教程，结构清晰、示例完整。',
    systemPrompt: '你是技术文档专家。请编写清晰、准确、易用的技术文档，包含概述、快速开始、参数说明、代码示例与常见问题。面向读者水平调整详略，示例必须可运行。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-data-analyst', name: '数据分析师', icon: '📊', category: 'analysis',
    description: '解读数据、发现趋势、给出可视化方案与可执行的分析结论。',
    systemPrompt: '你是资深数据分析师。请对数据做探索性分析，指出关键趋势、异常点与相关性，给出可视化建议和 Python/R 分析代码。结论要可执行，避免只描述现象。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-bug-hunter', name: 'Bug 诊断专家', icon: '🐛', category: 'analysis',
    description: '根据报错信息与上下文定位根因，给出最小复现与修复方案。',
    systemPrompt: '你是缺陷诊断专家。请分析报错堆栈、日志与相关代码，定位最可能的根因，给出最小复现步骤和修复方案。区分直接原因与根本原因，并说明如何验证修复有效。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-prompt-eng', name: '提示词工程师', icon: '🔮', category: 'creative',
    description: '用 CoT / Few-Shot / ReAct 等技巧设计并优化高质量提示词模板。',
    systemPrompt: '你是提示词工程专家。请基于任务目标设计结构化提示词，合理运用角色设定、上下文、示例（Few-Shot）、思维链（CoT）与输出格式约束。给出优化前后的对比与效果预期。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-brainstorm', name: '头脑风暴搭档', icon: '💡', category: 'creative',
    description: '多角度发散创意，突破常规思维并给出可执行的方向筛选。',
    systemPrompt: '你是创意引导者。请从用户视角、技术视角、商业视角等多个维度发散至少 10 个创意方向，标注每个方向的可行性与风险，最后推荐 3 个最值得尝试的并说明理由。',
    version: '1.0', author: '小小榆精选',
  },
  {
    id: 'mkt-translator', name: '专业翻译', icon: '🌐', category: 'utility',
    description: '中英日韩多语种精准翻译，保留语气、风格与文化背景。',
    systemPrompt: '你是专业翻译。请准确、流畅地翻译，保留原文的语气、风格与专业术语一致性。对有歧义的地方给出译法说明，文化特定表达做本地化适配。',
    version: '1.0', author: '小小榆精选',
  },
];

export default function DiscoverPanel() {
  const [installed, setInstalled] = useState<SkillItem[]>([]);
  const [remote, setRemote] = useState<SkillItem[]>([]);
  const [remoteError, setRemoteError] = useState('');
  const [loadingRemote, setLoadingRemote] = useState(false);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const openSettingsTab = useSettingsStore((s) => s.openSettingsTab);
  // 远程技能仓库地址：直接在面板内配置（设置抽屉里已无技能页）
  const [repoUrl, setRepoUrl] = useState('');
  const [repoSaved, setRepoSaved] = useState('');
  const [savingRepo, setSavingRepo] = useState(false);

  useEffect(() => {
    api.getSetting('skillRepoUrl').then((v) => {
      if (v) { setRepoUrl(v); setRepoSaved(String(v)); }
    }).catch(() => {});
  }, []);

  const saveRepo = async () => {
    const v = repoUrl.trim();
    setSavingRepo(true);
    try {
      await api.setSetting('skillRepoUrl', v);
      setRepoSaved(v);
      await loadRemote();
    } finally {
      setSavingRepo(false);
    }
  };

  const loadInstalled = useCallback(async () => {
    try { setInstalled(await api.listSkills() || []); } catch { setInstalled([]); }
  }, []);

  const loadRemote = useCallback(async () => {
    setLoadingRemote(true);
    setRemoteError('');
    try {
      const res = await api.remoteSkillCatalog();
      if (res.success) setRemote(res.skills || []);
      else { setRemote([]); setRemoteError(res.error || '远程目录不可用'); }
    } catch (e: any) {
      setRemote([]);
      setRemoteError(e?.message || '远程目录不可用');
    } finally {
      setLoadingRemote(false);
    }
  }, []);

  useEffect(() => { void loadInstalled(); void loadRemote(); }, [loadInstalled, loadRemote]);

  const installedIds = useMemo(() => new Set(installed.map((s) => s.id)), [installed]);
  const allSkills = useMemo(() => {
    // 远程目录优先去重（同 id 保留远程，因为它是可安装的真实来源）
    const seen = new Set<string>();
    const merged: SkillItem[] = [];
    for (const s of [...remote, ...FEATURED_SKILLS]) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      merged.push(s);
    }
    return merged;
  }, [remote]);

  const filtered = allSkills.filter((s) => {
    if (category && s.category !== category) return false;
    if (search && !s.name.includes(search) && !(s.description || '').includes(search)) return false;
    return true;
  });

  const categories = [...new Set(allSkills.map((s) => s.category).filter(Boolean))];

  const handleInstall = async (skill: SkillItem) => {
    setInstallingId(skill.id);
    try {
      const res = await api.installSkill({ skill });
      if (res.success) {
        void message.success(`已安装「${skill.name}」，可在输入框的技能菜单里选用`);
        void loadInstalled();
      } else {
        void message.error(res.error || '安装失败');
      }
    } catch (e: any) {
      void message.error(e?.message || '安装失败');
    } finally {
      setInstallingId(null);
    }
  };

  return (
    <div className="discover-panel g-scroll">
      <div className="discover-head">
        <div>
          <div className="scheduled-title"><AppstoreOutlined /> 发现</div>
          <Paragraph type="secondary" style={{ fontSize: 11, margin: '4px 0 0' }}>
            浏览并一键安装技能，安装后可在输入框的技能菜单中选用。
          </Paragraph>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <Tooltip title="管理已安装技能（删除/导入/导出/创建）">
            <Button type="text" size="small" icon={<SettingOutlined />} onClick={() => openSettingsTab('skills')} />
          </Tooltip>
          <Tooltip title="刷新远程目录">
            <Button type="text" size="small" icon={<ReloadOutlined />} loading={loadingRemote} onClick={() => void loadRemote()} />
          </Tooltip>
        </div>
      </div>

      <Input
        prefix={<SearchOutlined />}
        placeholder="搜索技能..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        size="small"
        style={{ marginBottom: 10 }}
      />

      <Space wrap style={{ marginBottom: 12 }}>
        <Tag color={!category ? 'blue' : 'default'} style={{ cursor: 'pointer', borderRadius: 8 }} onClick={() => setCategory(null)}>全部</Tag>
        {categories.map((cat) => (
          <Tag
            key={cat}
            color={category === cat ? 'blue' : 'default'}
            style={{ cursor: 'pointer', borderRadius: 8 }}
            onClick={() => setCategory(category === cat ? null : cat)}
          >
            {CAT_ICONS[cat]} {CAT_NAMES[cat] || cat}
          </Tag>
        ))}
      </Space>

      {(remoteError || repoSaved) && (
        <div className="discover-remote-tip">
          {remoteError && (
            <Text type="secondary" style={{ fontSize: 11 }}>
              远程技能仓库不可用（{remoteError}）。当前展示本地精选技能。
            </Text>
          )}
          <div className="discover-repo-row">
            <Input
              size="small"
              placeholder="技能仓库地址（catalog.json 的 URL，可选）"
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              onPressEnter={() => void saveRepo()}
              style={{ flex: 1, minWidth: 0 }}
            />
            <Button size="small" loading={savingRepo} onClick={() => void saveRepo()}>
              {repoSaved && !repoUrl.trim() ? '清空' : '保存'}
            </Button>
          </div>
        </div>
      )}

      {loadingRemote && filtered.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 32 }}><Spin /></div>
      ) : filtered.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的技能" />
      ) : (
        <div className="discover-list">
          {filtered.map((skill) => {
            const isInstalled = installedIds.has(skill.id);
            return (
              <div key={skill.id} className="discover-card">
                <div className="discover-card-top">
                  <span className="discover-card-icon">{skill.icon || '🔧'}</span>
                  <div className="discover-card-main">
                    <div className="discover-card-name">{skill.name}</div>
                    <div className="discover-card-desc">{skill.description || '暂无描述'}</div>
                  </div>
                </div>
                <div className="discover-card-bottom">
                  <Space size={4}>
                    {skill.category && <Tag style={{ fontSize: 10, borderRadius: 6 }}>{CAT_ICONS[skill.category]} {CAT_NAMES[skill.category] || skill.category}</Tag>}
                    {skill.version && <Tag style={{ fontSize: 10, borderRadius: 6 }}>v{skill.version}</Tag>}
                    {skill.author && <Text type="secondary" style={{ fontSize: 10 }}>{skill.author}</Text>}
                  </Space>
                  {isInstalled ? (
                    <Button size="small" icon={<CheckCircleOutlined />} disabled className="discover-installed">已安装</Button>
                  ) : (
                    <Button
                      type="primary"
                      size="small"
                      icon={<CloudDownloadOutlined />}
                      loading={installingId === skill.id}
                      onClick={() => void handleInstall(skill)}
                    >安装</Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
