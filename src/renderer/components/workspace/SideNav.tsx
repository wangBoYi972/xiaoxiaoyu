// 侧栏顶部导航（WorkBuddy 式五入口）+ 大窗口面板
// 新建任务 = 新会话；定时任务/资料库/发现 = 弹出大 Modal（不挤窄侧栏）。
// IDE 侧栏与独立 Agent 窗口共用。
import React, { useState } from 'react';
import { Modal } from 'antd';
import {
  PlusOutlined,
  MessageOutlined,
  ClockCircleOutlined,
  BookOutlined,
  AppstoreOutlined,
} from '@ant-design/icons';
import ScheduledTasksPanel from './ScheduledTasksPanel';
import LibraryPanel from './LibraryPanel';
import DiscoverPanel from './DiscoverPanel';

type PanelKey = 'tasks' | 'library' | 'discover';

interface Props {
  /** 新建任务：IDE 里新建会话标签；Agent 窗口里开新会话 */
  onNewTask?: () => void;
  /** 任务结果生成后刷新会话列表 */
  onConversationsChanged?: () => void;
  /** 是否显示「助理」入口（Agent 窗口内无意义，隐藏） */
  showAssistant?: boolean;
}

const PANEL_TITLES: Record<PanelKey, string> = {
  tasks: '定时任务',
  library: '资料库',
  discover: '发现',
};

export default function SideNav({ onNewTask, onConversationsChanged, showAssistant = true }: Props) {
  const [panel, setPanel] = useState<PanelKey | null>(null);

  const openAssistant = () => {
    void window.electronAPI?.openAgentWindow?.(
      // IDE 场景带上当前工作区；Agent 窗口内不显示该入口
      undefined,
    );
  };

  return (
    <>
      <div className="wb-nav-entries">
        <button type="button" className="wb-nav-entry" onClick={onNewTask}>
          <span className="wb-nav-entry-icon"><PlusOutlined /></span>
          <span>新建任务</span>
        </button>
        {showAssistant && (
          <button type="button" className="wb-nav-entry" onClick={openAssistant}>
            <span className="wb-nav-entry-icon"><MessageOutlined /></span>
            <span>助理</span>
            <span className="wb-nav-beta">BETA</span>
          </button>
        )}
        <button type="button" className="wb-nav-entry" onClick={() => setPanel('tasks')}>
          <span className="wb-nav-entry-icon"><ClockCircleOutlined /></span>
          <span>定时任务</span>
        </button>
        <button type="button" className="wb-nav-entry" onClick={() => setPanel('library')}>
          <span className="wb-nav-entry-icon"><BookOutlined /></span>
          <span>资料库</span>
        </button>
        <button type="button" className="wb-nav-entry" onClick={() => setPanel('discover')}>
          <span className="wb-nav-entry-icon"><AppstoreOutlined /></span>
          <span>发现</span>
        </button>
      </div>

      <Modal
        open={panel !== null}
        onCancel={() => setPanel(null)}
        footer={null}
        width={960}
        title={panel ? PANEL_TITLES[panel] : ''}
        destroyOnClose
        styles={{ body: { height: '70vh', padding: 0, overflow: 'hidden', display: 'flex' } }}
        className="side-nav-modal"
      >
        {panel === 'tasks' && <ScheduledTasksPanel onConversationsChanged={onConversationsChanged} />}
        {panel === 'library' && <LibraryPanel />}
        {panel === 'discover' && <DiscoverPanel />}
      </Modal>
    </>
  );
}
