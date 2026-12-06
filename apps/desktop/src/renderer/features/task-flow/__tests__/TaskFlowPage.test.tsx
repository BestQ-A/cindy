// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskFlowSnapshot } from '../../../../shared/taskFlowGraph';
import { findLiveNodeForGoalTarget } from '../taskFlowFormat';
import { TaskFlowPage } from '../TaskFlowPage';

const mocks = vi.hoisted(() => ({
  pinSessionOrigin: vi.fn(),
  snapshotFn: vi.fn<() => Promise<TaskFlowSnapshot>>(),
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    pinSessionOrigin: mocks.pinSessionOrigin,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      const tpl = typeof opts?.defaultValue === 'string' ? opts.defaultValue : key;
      return tpl.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(opts?.[k] ?? ''));
    },
  }),
}));

function LocationEcho() {
  const loc = useLocation();
  return <output data-testid="router-location">{loc.pathname}</output>;
}

const now = 1_700_000_120_000;
const sampleSnapshot: TaskFlowSnapshot = {
  selfDeviceId: 'local-pc',
  selfDeviceName: '主控电脑',
  observedAt: now,
  hiddenScheduledCount: 2,
  nodes: [
    {
      id: 'bot:local-pc:bot-cindy',
      kind: 'companion',
      title: 'Cindy',
      subtitle: '主协调官',
      status: 'running',
      deviceId: 'local-pc',
      deviceName: '主控电脑',
      botId: 'bot-cindy',
      botName: 'Cindy',
      folderId: 'f-coord',
      folderBreadcrumb: ['万界团队', '协调中枢'],
      createdAtMs: now - 100_000,
      startedAtMs: now - 100_000,
      updatedAtMs: now,
    },
    {
      id: 'session:local-pc:s-lead',
      kind: 'session',
      title: '主控调度会话',
      status: 'running',
      deviceId: 'local-pc',
      deviceName: '主控电脑',
      botId: 'bot-cindy',
      botName: 'Cindy',
      folderId: 'f-coord',
      folderBreadcrumb: ['万界团队', '协调中枢'],
      sessionId: 's-lead',
      stepCounts: { completed: 1, total: 2 },
      progressPct: 50,
      createdAtMs: now - 80_000,
      startedAtMs: now - 75_000,
      updatedAtMs: now - 5_000,
      internalSteps: [
        {
          stepId: '1',
          content: '拉取本地日志',
          status: 'completed',
          createdAtMs: now - 75_000,
          startedAtMs: now - 75_000,
          completedAtMs: now - 50_000,
        },
        {
          stepId: '2',
          content: '汇总跨机结果',
          status: 'in_progress',
          blockedBy: ['1'],
          owner: 'cindy-alpha',
          createdAtMs: now - 75_000,
          startedAtMs: now - 49_000,
        },
      ],
    },
    {
      id: 'session:mac-mini:s-remote',
      kind: 'session',
      title: '远端性能分析',
      status: 'completed',
      deviceId: 'mac-mini',
      deviceName: 'Mac Mini 节点',
      botName: '算力伙伴',
      folderBreadcrumb: ['研发群', 'Mac 节点'],
      sessionId: 's-remote',
      isCrossDevice: true,
      createdAtMs: now - 60_000,
      startedAtMs: now - 58_000,
      completedAtMs: now - 20_000,
      updatedAtMs: now - 20_000,
    },
  ],
  edges: [
    {
      id: 'e-create',
      from: 'bot:local-pc:bot-cindy',
      to: 'session:local-pc:s-lead',
      kind: 'created_task',
      timestampMs: now - 80_000,
    },
    {
      id: 'e-handoff',
      from: 'session:local-pc:s-lead',
      to: 'session:mac-mini:s-remote',
      kind: 'handoff',
      timestampMs: now - 60_000,
      isCrossDevice: true,
    },
    {
      id: 'e-report',
      from: 'session:mac-mini:s-remote',
      to: 'session:local-pc:s-lead',
      kind: 'reported',
      timestampMs: now - 20_000,
      isCrossDevice: true,
    },
  ],
};

beforeEach(() => {
  mocks.pinSessionOrigin.mockReset();
  mocks.snapshotFn.mockReset();
  mocks.snapshotFn.mockResolvedValue(sampleSnapshot);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      localDb: {
        taskFlow: {
          snapshot: mocks.snapshotFn,
        },
      },
    },
  });
});

afterEach(() => {
  cleanup();
});

describe('TaskFlowPage', () => {
  it('renders Gantt swimlanes, switches to DAG topology, inspects lineage & internal steps, and opens remote session', async () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent/task-flow']}>
        <TaskFlowPage />
        <LocationEcho />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getAllByText('主控调度会话').length).toBeGreaterThan(0);
    });

    // Gantt view active with SVG edges and internal plan step nodes expanded
    const gantt = screen.getByTestId('task-flow-gantt');
    expect(gantt).toBeTruthy();
    expect(gantt.querySelectorAll('svg path').length).toBeGreaterThan(0);
    expect(screen.getAllByText('汇总跨机结果').length).toBeGreaterThan(0);

    // Switch to DAG topology tab
    const dagTab = screen.getByRole('tab', { name: '依赖拓扑图' });
    await act(async () => {
      fireEvent.click(dagTab);
    });

    const dag = screen.getByTestId('task-flow-dag');
    expect(dag).toBeTruthy();
    expect(dag.querySelectorAll('svg path').length).toBeGreaterThan(0);

    // Select the remote session node inside DAG
    const remoteNodeBtn = dag.querySelector('[data-dag-node-id="session:mac-mini:s-remote"]') as HTMLButtonElement;
    expect(remoteNodeBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(remoteNodeBtn);
    });

    const inspector = screen.getByTestId('task-flow-inspector');
    expect(inspector.textContent).toContain('Mac Mini 节点');
    expect(inspector.textContent).toContain('研发群 / Mac 节点');
    expect(inspector.textContent).toContain('主控调度会话');

    // Open remote session in Cindy -> should pin remote origin first and navigate
    const openBtn = screen.getByRole('button', { name: '在 Cindy 中打开' });
    await act(async () => {
      fireEvent.click(openBtn);
    });

    expect(mocks.pinSessionOrigin).toHaveBeenCalledWith('mac-mini', 's-remote');
    expect(screen.getByTestId('router-location').textContent).toBe('/cc-agent/s-remote');
  });

  it('shows active goal banner, switches to Goal Board tab with critical blocker fallback, and opens item session', async () => {
    const goalGetMock = vi.fn(async () => ({
      ownerId: 'owner-1',
      config: {
        version: 1 as const,
        updatedAtMs: now,
        goals: [
          {
            id: 'goal-m0',
            title: 'M0 可玩切片封板',
            objective: '完成 A–G 收口并通过 G-M0',
            pmRole: 'M01',
            pmSessionId: 's-m01',
            status: 'active' as const,
            exitCriteria: ['G-M0 PASS'],
            items: [
              {
                id: 'A',
                title: '范围基线定稿',
                status: 'completed' as const,
                blockedBy: [],
                ownerRole: 'M01',
                reviewerRole: 'Q01',
                reviewVerdict: 'PASS' as const,
                artifactPaths: ['design/06_production/m0-scope-baseline-20261116.md'],
                wave: 0,
                isCriticalPath: false,
                updatedAtMs: now - 10_000,
              },
              {
                id: 'B',
                title: '核心循环差距核对',
                status: 'in_review' as const,
                blockedBy: ['A'],
                ownerRole: 'D01',
                ownerSessionId: 's-d01',
                reviewerRole: 'M01',
                artifactPaths: ['design/02_gdd/m0-acceptance-slice-20261116.md'],
                wave: 1,
                isCriticalPath: true,
                updatedAtMs: now - 5_000,
              },
              {
                id: 'E',
                title: '固定可玩候选包',
                status: 'blocked' as const,
                blockedBy: ['A', 'B'],
                ownerRole: 'HB05',
                backupOwnerRole: 'HB01',
                reviewerRole: 'Q01',
                blockerReason: 'HB05 会话模型 token 上限报错',
                artifactPaths: ['build-wx/m0-review-20261116/'],
                wave: 2,
                isCriticalPath: true,
                updatedAtMs: now - 1_000,
              },
            ],
            createdAtMs: now - 20_000,
            updatedAtMs: now,
          },
        ],
      },
    }));

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        localDb: {
          taskFlow: {
            snapshot: mocks.snapshotFn,
          },
          goalBoard: {
            get: goalGetMock,
            transitionItem: vi.fn(),
          },
        },
      },
    });

    render(
      <MemoryRouter initialEntries={['/cc-agent/task-flow']}>
        <TaskFlowPage />
        <LocationEcho />
      </MemoryRouter>,
    );

    const strip = await screen.findByTestId('active-goal-strip');
    expect(strip.textContent).toContain('M0 可玩切片封板');
    expect(strip.textContent).toContain('Wave 2');

    const goalTab = screen.getByRole('tab', { name: /目标看板/ });
    await act(async () => {
      fireEvent.click(goalTab);
    });

    const board = await screen.findByTestId('task-flow-goal-board');
    expect(board).toBeTruthy();

    const blockerAlert = screen.getByTestId('goal-critical-blocker-alert');
    expect(blockerAlert.textContent).toContain('HB01');
    expect(blockerAlert.textContent).toContain('固定可玩候选包');

    const bCard = board.querySelector('[data-goal-item-id="B"]') as HTMLElement;
    expect(bCard).toBeTruthy();
    const openBtn = bCard.querySelector('button:last-of-type') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(openBtn);
    });
    expect(screen.getByTestId('router-location').textContent).toBe('/cc-agent/s-d01');
  });

  it('supports L1/L2 granularity switching, live telemetry overlay, L3 inspector drill-down, and archived goal toggle', async () => {
    const openPathMock = vi.fn(async () => ({ ok: true }));
    mocks.snapshotFn.mockResolvedValue({
      ...sampleSnapshot,
      nodes: [
        ...sampleSnapshot.nodes,
        {
          id: 'session:local-pc:s-p02',
          kind: 'session',
          title: '万界｜渲染（P02）',
          status: 'running',
          botId: 'bot-p02',
          botName: '万界｜渲染（P02）',
          sessionId: 's-p02',
          latestActivitySummary: 'edit_file: src/live/app.js',
          createdAtMs: now - 30_000,
          updatedAtMs: now - 5_000,
        },
        {
          id: 'session:local-pc:s-m01',
          kind: 'session',
          title: '万界｜制作人（M01）',
          status: 'failed',
          botId: 'bot-m01',
          botName: '万界｜制作人（M01）',
          sessionId: 's-m01',
          lastErrorSummary: 'Repeated tool calls (12) tool_use_loop_detected',
          queuedInputCount: 2,
          createdAtMs: now - 40_000,
          updatedAtMs: now - 2_000,
        },
      ],
    });

    const goalGetMock = vi.fn(async () => ({
      ownerId: 'owner-1',
      config: {
        version: 1 as const,
        updatedAtMs: now,
        goals: [
          {
            id: 'ws:m08-ui',
            title: 'M0.8 玄墨古玉 UI 重构工单',
            objective: '完成开局真居中与三页签暂停面板美化',
            source: 'workspace_tasks' as const,
            pmRole: 'M01',
            pmSessionId: 's-m01',
            status: 'active' as const,
            exitCriteria: ['全视口真居中 <= 1px', '三页签满载零截断'],
            stageLabels: { 0: 'Step 1 · 视觉定标', 1: 'Step 2 · 渲染落地' },
            items: [
              {
                id: 'A05-W1',
                title: 'UI 坐标与色板定标',
                status: 'completed' as const,
                blockedBy: [],
                ownerRole: 'A05',
                ownerSessionId: 's-a05',
                artifactPaths: ['E:/tasks/m08/a05-spec.md'],
                wave: 0,
                stageLabel: 'Step 1 · 视觉定标',
                isCriticalPath: false,
                updatedAtMs: now - 10_000,
              },
              {
                id: 'P02-W2',
                title: '玄墨古玉面板渲染改造',
                status: 'in_progress' as const,
                blockedBy: ['A05-W1'],
                ownerRole: 'P02',
                ownerBotId: 'bot-p02',
                ownerSessionId: 's-p02',
                artifactPaths: ['E:/tasks/m08/prompts/p02-m08.txt'],
                wave: 1,
                stageLabel: 'Step 2 · 渲染落地',
                isCriticalPath: true,
                updatedAtMs: now - 4_000,
              },
              {
                id: 'M01-W3',
                title: '终验归档收口',
                status: 'pending' as const,
                blockedBy: ['P02-W2'],
                ownerRole: 'M01',
                ownerBotId: 'bot-m01',
                ownerSessionId: 's-m01',
                artifactPaths: [],
                wave: 2,
                stageLabel: 'Step 3 · 终验收口',
                isCriticalPath: true,
                updatedAtMs: now - 2_000,
              },
            ],
            createdAtMs: now - 50_000,
            updatedAtMs: now,
          },
          {
            id: 'old-archived-goal',
            title: '已归档历史目标 11/18',
            objective: '旧目标应默认折叠',
            status: 'archived' as const,
            exitCriteria: [],
            items: [],
            createdAtMs: now - 500_000,
            updatedAtMs: now - 500_000,
          },
        ],
      },
    }));

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openPath: openPathMock,
        localDb: {
          taskFlow: {
            snapshot: mocks.snapshotFn,
          },
          goalBoard: {
            get: goalGetMock,
            transitionItem: vi.fn(),
          },
        },
      },
    });

    render(
      <MemoryRouter initialEntries={['/cc-agent/task-flow']}>
        <TaskFlowPage />
        <LocationEcho />
      </MemoryRouter>,
    );

    const goalTab = await screen.findByRole('tab', { name: /目标看板/ });
    await act(async () => {
      fireEvent.click(goalTab);
    });

    const board = await screen.findByTestId('task-flow-goal-board');
    // Default L2 stages mode shows active M0.8, collapses exit criteria, hides archived goal
    expect(board.textContent).toContain('M0.8 玄墨古玉 UI 重构工单');
    expect(board.textContent).not.toContain('已归档历史目标 11/18');
    expect(screen.queryByTestId('goal-exit-criteria-panel')).toBeNull();

    // Live error from M01 session surfaces inside blocker alert
    const blockerAlert = screen.getByTestId('goal-critical-blocker-alert');
    expect(blockerAlert.textContent).toContain('tool_use_loop_detected');

    // Expand exit criteria on click
    const exitBtn = screen.getByRole('button', { name: /验收标准 \(2\)/ });
    await act(async () => {
      fireEvent.click(exitBtn);
    });
    expect(screen.getByTestId('goal-exit-criteria-panel').textContent).toContain('全视口真居中 <= 1px');

    // Click A05-W1 row -> opens L3 GoalItemInspector with deps and clickable artifact
    const a05Card = board.querySelector('[data-goal-item-id="A05-W1"]') as HTMLElement;
    await act(async () => {
      fireEvent.click(a05Card);
    });
    const inspector = screen.getByTestId('goal-item-inspector');
    expect(inspector.textContent).toContain('a05-spec.md');
    expect(inspector.textContent).toContain('P02-W2');
    const artifactBtn = inspector.querySelector('button[title="E:/tasks/m08/a05-spec.md"]') as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(artifactBtn);
    });
    expect(openPathMock).toHaveBeenCalledWith('E:/tasks/m08/a05-spec.md');

    // Switch to L1 总览 and toggle archived visibility
    const overviewBtn = screen.getByRole('button', { name: /总览/ });
    await act(async () => {
      fireEvent.click(overviewBtn);
    });
    expect(screen.getByTestId('goal-overview-list').textContent).not.toContain('已归档历史目标 11/18');

    const toggleArchivedBtn = screen.getByRole('button', { name: /显示已交付与归档/ });
    await act(async () => {
      fireEvent.click(toggleArchivedBtn);
    });
    expect(screen.getByTestId('goal-overview-list').textContent).toContain('已归档历史目标 11/18');
  });

  it('renders cross-device peer status pill and device filter when peers/multiple devices exist, and filters graph by computer', async () => {
    mocks.snapshotFn.mockResolvedValue({
      ...sampleSnapshot,
      peers: [
        {
          deviceId: 'mac-mini',
          deviceName: 'Mac Mini 节点',
          transport: 'tailscale',
          online: true,
          tailscaleIp: '100.64.0.12',
        },
        {
          deviceId: 'studio-box',
          deviceName: 'Studio 渲染机',
          transport: 'cache',
          online: false,
          cachedAtMs: now - 120_000,
        },
      ],
    });

    render(
      <MemoryRouter initialEntries={['/cc-agent/task-flow']}>
        <TaskFlowPage />
        <LocationEcho />
      </MemoryRouter>,
    );

    const badge = await screen.findByTestId('task-flow-cross-device-badge');
    expect(badge.textContent).toContain('1/2 远端在线');
    expect(badge.textContent).toContain('Tailscale');
    expect(badge.textContent).toContain('离线缓存');
    expect(badge.getAttribute('title')).toContain('Mac Mini 节点');
    expect(badge.getAttribute('title')).toContain('Studio 渲染机');
    expect(badge.getAttribute('title')).toContain('Tailscale');
    expect(badge.getAttribute('title')).toContain('离线缓存');

    const deviceSelect = screen.getByTestId('task-flow-device-filter') as HTMLSelectElement;
    const optionLabels = Array.from(deviceSelect.options).map((o) => o.textContent);
    expect(optionLabels).toContain('全部电脑');
    expect(optionLabels).toContain('主控电脑');
    expect(optionLabels).toContain('Mac Mini 节点');
    expect(optionLabels).toContain('Studio 渲染机');

    // Filter to Mac Mini only -> local node disappears, remote node stays
    await act(async () => {
      fireEvent.change(deviceSelect, { target: { value: 'mac-mini' } });
    });

    const gantt = screen.getByTestId('task-flow-gantt');
    expect(gantt.textContent).toContain('远端性能分析');
    expect(gantt.textContent).not.toContain('主控调度会话');
  });

  it('shows remote origin/offline-cached badges, pins remote session origin on open, disables cached writes, and blocks local openPath for remote artifacts', async () => {
    const openPathMock = vi.fn(async () => ({ ok: true }));
    const transitionMock = vi.fn(async () => ({ ok: true }));
    const clipboardWriteMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWriteMock },
    });

    mocks.snapshotFn.mockResolvedValue({
      ...sampleSnapshot,
      nodes: [
        ...sampleSnapshot.nodes,
        {
          id: 'session:local-pc:s-m01-local',
          kind: 'session',
          title: '本地｜制作人（M01）',
          status: 'running',
          deviceId: 'local-pc',
          deviceName: '主控电脑',
          botName: '本地｜制作人（M01）',
          sessionId: 's-m01-local',
          latestActivitySummary: 'local-m01-activity',
          createdAtMs: now - 30_000,
          updatedAtMs: now - 2_000,
        },
        {
          id: 'session:mac-mini:s-m01-mac',
          kind: 'session',
          title: '远端｜制作人（M01）',
          status: 'waiting',
          deviceId: 'mac-mini',
          deviceName: 'Mac Mini 节点',
          botName: '远端｜制作人（M01）',
          sessionId: 's-m01-mac',
          latestActivitySummary: 'mac-m01-activity',
          isCrossDevice: true,
          isOfflineCached: true,
          createdAtMs: now - 30_000,
          updatedAtMs: now - 4_000,
        },
      ],
      peers: [
        {
          deviceId: 'mac-mini',
          deviceName: 'Mac Mini 节点',
          transport: 'cache',
          online: false,
          cachedAtMs: now - 60_000,
        },
      ],
    });

    const goalGetMock = vi.fn(async () => ({
      ownerId: 'owner-1',
      config: {
        version: 1 as const,
        updatedAtMs: now,
        goals: [
          {
            id: 'mac-mini::goal-remote',
            title: 'Mac Mini 离线构建目标',
            objective: '远端缓存目标只读展示',
            originDeviceId: 'mac-mini',
            originDeviceName: 'Mac Mini 节点',
            isRemote: true,
            isOfflineCached: true,
            cachedAtMs: now - 60_000,
            pmRole: 'M01',
            pmSessionId: 'mac-mini::s-pm-mac',
            status: 'active' as const,
            exitCriteria: [],
            items: [
              {
                id: 'R1',
                title: '远端构建任务',
                status: 'in_progress' as const,
                blockedBy: [],
                ownerRole: 'M01',
                ownerSessionId: 'mac-mini::s-remote-r1',
                ownerDeviceId: 'mac-mini',
                reviewerRole: 'Q01',
                reviewerSessionId: 's-remote-q01',
                reviewerDeviceId: 'mac-mini',
                artifactPaths: ['/Users/dev/builds/report.md'],
                wave: 0,
                isCriticalPath: true,
                updatedAtMs: now - 10_000,
              },
            ],
            createdAtMs: now - 40_000,
            updatedAtMs: now - 5_000,
          },
          {
            id: 'goal-local',
            title: '本机目标',
            objective: '本机目标用于触发选择器药丸',
            originDeviceId: 'local-pc',
            originDeviceName: '主控电脑',
            isRemote: false,
            status: 'active' as const,
            exitCriteria: [],
            items: [],
            createdAtMs: now - 50_000,
            updatedAtMs: now - 20_000,
          },
        ],
      },
    }));

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        openPath: openPathMock,
        localDb: {
          taskFlow: {
            snapshot: mocks.snapshotFn,
          },
          goalBoard: {
            get: goalGetMock,
            transitionItem: transitionMock,
          },
        },
      },
    });

    render(
      <MemoryRouter initialEntries={['/cc-agent/task-flow']}>
        <TaskFlowPage />
        <LocationEcho />
      </MemoryRouter>,
    );

    const goalTab = await screen.findByRole('tab', { name: /目标看板/ });
    await act(async () => {
      fireEvent.click(goalTab);
    });

    const board = await screen.findByTestId('task-flow-goal-board');
    expect(screen.getByTestId('active-goal-origin-device').textContent).toContain('Mac Mini 节点');
    expect(screen.getByTestId('active-goal-offline-badge').textContent).toContain('离线缓存');

    const r1Card = board.querySelector('[data-goal-item-id="R1"]') as HTMLElement;
    expect(r1Card).toBeTruthy();

    // Write button is disabled when goal is offline-cached
    const submitReviewBtn = Array.from(r1Card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('提交验收'),
    ) as HTMLButtonElement;
    expect(submitReviewBtn).toBeTruthy();
    expect(submitReviewBtn.disabled).toBe(true);
    await act(async () => {
      fireEvent.click(submitReviewBtn);
    });
    expect(transitionMock).not.toHaveBeenCalled();

    // Clicking "打开会话" on remote goal item pins remote deviceId and strips <dev>:: prefix
    const openSessionBtn = Array.from(r1Card.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('打开会话'),
    ) as HTMLButtonElement;
    expect(openSessionBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(openSessionBtn);
    });
    expect(mocks.pinSessionOrigin).toHaveBeenCalledWith('mac-mini', 's-remote-r1');
    expect(screen.getByTestId('router-location').textContent).toBe('/cc-agent/s-remote-r1');

    // Open L3 GoalItemInspector for R1
    await act(async () => {
      fireEvent.click(r1Card);
    });
    const inspector = screen.getByTestId('goal-item-inspector');
    expect(screen.getByTestId('inspector-origin-device').textContent).toContain('Mac Mini 节点');
    expect(screen.getByTestId('inspector-offline-cache-notice').textContent).toContain('离线缓存');

    // Inspector transition button is also disabled for offline-cached goal
    const inspectorSubmitBtn = Array.from(inspector.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('提交验收'),
    ) as HTMLButtonElement;
    expect(inspectorSubmitBtn.disabled).toBe(true);

    // Remote goal artifact must NOT call local window.electronAPI.openPath
    const remoteArtifactBtn = inspector.querySelector(
      'button[data-remote-artifact-path="/Users/dev/builds/report.md"]',
    ) as HTMLButtonElement;
    expect(remoteArtifactBtn).toBeTruthy();
    expect(remoteArtifactBtn.textContent).toContain('Mac Mini 节点');
    await act(async () => {
      fireEvent.click(remoteArtifactBtn);
    });
    expect(openPathMock).not.toHaveBeenCalled();
    expect(clipboardWriteMock).toHaveBeenCalledWith('/Users/dev/builds/report.md');

    // Clicking reviewer session in inspector also pins remote device origin
    mocks.pinSessionOrigin.mockClear();
    const reviewerBtn = Array.from(inspector.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Q01'),
    ) as HTMLButtonElement;
    expect(reviewerBtn).toBeTruthy();
    await act(async () => {
      fireEvent.click(reviewerBtn);
    });
    expect(mocks.pinSessionOrigin).toHaveBeenCalledWith('mac-mini', 's-remote-q01');
    expect(screen.getByTestId('router-location').textContent).toBe('/cc-agent/s-remote-q01');
  });

  it('findLiveNodeForGoalTarget disambiguates same role across computers and handles <deviceId>::<sessionId>', () => {
    const nodes = [
      {
        id: 'session:local-pc:s-1',
        kind: 'session' as const,
        title: '制作人（M01）',
        status: 'running' as const,
        deviceId: 'local-pc',
        botName: '制作人（M01）',
        sessionId: 's-1',
        createdAtMs: now - 10_000,
        updatedAtMs: now,
      },
      {
        id: 'session:mac-mini:s-1',
        kind: 'session' as const,
        title: '制作人（M01）',
        status: 'waiting' as const,
        deviceId: 'mac-mini',
        botName: '制作人（M01）',
        sessionId: 's-1',
        createdAtMs: now - 10_000,
        updatedAtMs: now,
      },
    ];

    expect(
      findLiveNodeForGoalTarget(nodes, { role: 'M01', deviceId: 'mac-mini' })?.id,
    ).toBe('session:mac-mini:s-1');
    expect(
      findLiveNodeForGoalTarget(nodes, { role: 'M01', deviceId: 'local-pc' })?.id,
    ).toBe('session:local-pc:s-1');
    expect(
      findLiveNodeForGoalTarget(nodes, { sessionId: 'mac-mini::s-1' })?.id,
    ).toBe('session:mac-mini:s-1');
  });
});
