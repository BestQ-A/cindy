import {
  AlertTriangle,
  Archive,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns3,
  ExternalLink,
  FileText,
  Globe,
  Layers,
  ListTree,
  QrCode,
  Radio,
  RotateCcw,
  ShieldCheck,
  Target,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type {
  GoalItemTransitionInput,
  GoalNextActionsSummary,
  GoalRecord,
  GoalStatus,
  GoalWorkItem,
} from '../../../shared/goalBoard';
import { parseSessionTarget, type TaskFlowNode } from '../../../shared/taskFlowGraph';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { cn } from '@/lib/utils';
import {
  computeGoalLiveStats,
  type GoalGranularityMode,
  type GoalItemStatusFilter,
  type GoalLayoutMode,
} from './goalBoardViewModel';
import {
  findLiveNodeForGoalTarget,
  formatRelativeAge,
  goalItemStatusColorVar,
  goalItemStatusLabel,
  goalStatusLabel,
  safeTaskFlowTr,
  statusColorVar,
  statusLabel,
} from './taskFlowFormat';

export interface TaskFlowGoalBoardViewProps {
  goals: readonly GoalRecord[];
  activeGoal: GoalRecord | null;
  nextActions: GoalNextActionsSummary | null;
  error: string | null;
  snapshotNodes?: readonly TaskFlowNode[];
  selfDeviceId?: string | null;
  nowMs?: number;
  selectedItemId?: string | null;
  onSelectItem?: (itemId: string | null) => void;
  onSelectGoal: (goalId: string) => void;
  onTransitionItem?: (
    input: { goalId: string } & GoalItemTransitionInput,
  ) => Promise<{ ok: boolean; message?: string }>;
  onSetGoalStatus?: (
    goal: GoalRecord,
    status: GoalStatus,
  ) => Promise<{ ok: boolean; message?: string }>;
}

export function TaskFlowGoalBoardView({
  goals,
  activeGoal,
  nextActions,
  error,
  snapshotNodes = [],
  selfDeviceId = null,
  nowMs = Date.now(),
  selectedItemId = null,
  onSelectItem,
  onSelectGoal,
  onTransitionItem,
  onSetGoalStatus,
}: TaskFlowGoalBoardViewProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const [granularity, setGranularity] = useState<GoalGranularityMode>('stages');
  const [layoutMode, setLayoutMode] = useState<GoalLayoutMode>('list');
  const [showArchived, setShowArchived] = useState(false);
  const [showExitCriteria, setShowExitCriteria] = useState(false);
  const [statusFilter, setStatusFilter] = useState<GoalItemStatusFilter>('all');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [onlyCriticalPath, setOnlyCriticalPath] = useState(false);

  const activeGoalsCount = useMemo(
    () => goals.filter((g) => g.status === 'active' || g.status === 'paused').length,
    [goals],
  );
  const archivedOrDoneCount = goals.length - activeGoalsCount;

  const visibleGoals = useMemo(() => {
    if (showArchived || activeGoalsCount === 0) return goals;
    const filtered = goals.filter((g) => g.status === 'active' || g.status === 'paused');
    if (activeGoal && !filtered.some((g) => g.id === activeGoal.id)) {
      return [...filtered, activeGoal];
    }
    return filtered;
  }, [goals, showArchived, activeGoalsCount, activeGoal]);

  const liveNodeByItemId = useMemo(() => {
    const map = new Map<string, TaskFlowNode | null>();
    if (!activeGoal) return map;
    for (const item of activeGoal.items) {
      map.set(
        item.id,
        findLiveNodeForGoalTarget(snapshotNodes, {
          sessionId: item.ownerSessionId,
          botId: item.ownerBotId,
          role: item.ownerRole,
          deviceId: item.ownerDeviceId ?? activeGoal.originDeviceId,
        }),
      );
    }
    return map;
  }, [activeGoal, snapshotNodes]);

  const availableRoles = useMemo(() => {
    if (!activeGoal) return [];
    const set = new Set<string>();
    for (const item of activeGoal.items) {
      if (item.ownerRole) set.add(item.ownerRole);
    }
    return Array.from(set);
  }, [activeGoal]);

  const liveErrorsOnActiveGoal = useMemo(() => {
    if (!activeGoal) return [];
    const out: Array<{ item: GoalWorkItem; node: TaskFlowNode }> = [];
    for (const item of activeGoal.items) {
      if (item.status === 'completed') continue;
      const node = liveNodeByItemId.get(item.id);
      if (node?.lastErrorSummary) {
        out.push({ item, node });
      }
    }
    return out;
  }, [activeGoal, liveNodeByItemId]);

  const filteredItems = useMemo(() => {
    if (!activeGoal) return [];
    return activeGoal.items.filter((item) => {
      if (onlyCriticalPath && !item.isCriticalPath) return false;
      if (roleFilter !== 'all' && item.ownerRole !== roleFilter) return false;
      if (statusFilter === 'active_work') {
        if (item.status !== 'in_progress' && item.status !== 'ready') return false;
      } else if (statusFilter !== 'all' && item.status !== statusFilter) {
        return false;
      }
      return true;
    });
  }, [activeGoal, onlyCriticalPath, roleFilter, statusFilter]);

  const stageGroups = useMemo(() => {
    if (!activeGoal) return [];
    const allByWave = new Map<number, GoalWorkItem[]>();
    for (const item of filteredItems) {
      const wave = item.wave ?? 0;
      const list = allByWave.get(wave) ?? [];
      list.push(item);
      allByWave.set(wave, list);
    }
    return Array.from(allByWave.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([waveIndex, items]) => {
        const allInWave = activeGoal.items.filter((i) => (i.wave ?? 0) === waveIndex);
        const doneInWave = allInWave.filter((i) => i.status === 'completed').length;
        const label =
          activeGoal.stageLabels?.[waveIndex] ??
          items[0]?.stageLabel ??
          `Wave ${waveIndex + 1}`;
        return {
          waveIndex,
          label,
          items,
          totalCount: allInWave.length,
          doneCount: doneInWave,
        };
      });
  }, [activeGoal, filteredItems]);

  const activeGoalLiveStats = useMemo(
    () => (activeGoal ? computeGoalLiveStats(activeGoal, snapshotNodes) : null),
    [activeGoal, snapshotNodes],
  );

  const handleOpenSession = (sessionId: string | undefined, deviceId?: string | null) => {
    if (!sessionId) return;
    const parsed = parseSessionTarget(sessionId, deviceId);
    const rawSessionId = parsed.sessionId;
    if (!rawSessionId) return;
    const targetDeviceId = parsed.deviceId;
    if (targetDeviceId && targetDeviceId !== selfDeviceId) {
      remoteProjectsStore.pinSessionOrigin(targetDeviceId, rawSessionId);
    }
    navigate(`/cc-agent/${encodeURIComponent(rawSessionId)}`);
  };

  const handleOpenPath = (filePath: string) => {
    if (activeGoal?.isRemote) return;
    const openFn = window.electronAPI?.openPath;
    if (typeof openFn === 'function') {
      void openFn(filePath);
    }
  };

  const formatOriginDeviceLabel = (goal: GoalRecord): string =>
    goal.originDeviceName ||
    (goal.originDeviceId
      ? goal.originDeviceId.slice(0, 8)
      : safeTaskFlowTr(t, 'taskFlow.remoteDevice', '远端电脑'));

  if (!activeGoal || !nextActions) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-8 text-center"
        data-testid="task-flow-goal-board"
      >
        <Target className="h-8 w-8 text-[var(--text-tertiary)]" />
        <p className="mt-3 text-sm font-medium text-[var(--text-primary)]">
          {safeTaskFlowTr(t, 'taskFlow.goalBoard.emptyTitle', '暂无共享目标看板')}
        </p>
        <p className="mt-1 max-w-md text-xs text-[var(--text-secondary)]">
          {safeTaskFlowTr(
            t,
            'taskFlow.goalBoard.emptyDesc',
            '当 Cindy 或团队 PM（如 M01）建立里程碑工单或通过 goal_board_upsert 写入波次与依赖后，这里会自动展示推进粒度、实时会话脉搏与阻塞告警。',
          )}
        </p>
      </div>
    );
  }

  const renderItemCard = (item: GoalWorkItem, compactBoardMode: boolean) => {
    const liveNode = liveNodeByItemId.get(item.id) ?? null;
    const targetSessionId = item.ownerSessionId ?? liveNode?.sessionId ?? item.reviewerSessionId;
    const targetSessionDeviceId = item.ownerSessionId
      ? (item.ownerDeviceId ?? liveNode?.deviceId ?? activeGoal.originDeviceId ?? null)
      : liveNode?.sessionId
        ? (liveNode.deviceId ?? item.ownerDeviceId ?? activeGoal.originDeviceId ?? null)
        : (item.reviewerDeviceId ?? activeGoal.originDeviceId ?? null);
    const isSelected = selectedItemId === item.id;
    const isManualGoal = activeGoal.source !== 'workspace_tasks';
    const isOfflineCached = Boolean(activeGoal.isOfflineCached);
    const offlineWriteHint = '来源电脑离线，当前为只读离线缓存，上线后可变更状态';
    const previewSnippet =
      liveNode?.lastErrorSummary
        ? `异常: ${liveNode.lastErrorSummary}`
        : liveNode?.status === 'running' && liveNode.latestActivitySummary
          ? `正在执行: ${liveNode.latestActivitySummary}`
          : item.blockerReason
            ? item.blockerReason
            : item.evidenceSummary ?? item.liveNote ?? liveNode?.latestActivitySummary;

    return (
      <article
        key={item.id}
        data-goal-item-id={item.id}
        tabIndex={0}
        onClick={(e) => {
          if ((e.target as HTMLElement | null)?.closest('button')) return;
          onSelectItem?.(isSelected ? null : item.id);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectItem?.(isSelected ? null : item.id);
          }
        }}
        className={cn(
          'cursor-pointer rounded-lg border bg-[var(--panel-bg)] p-2.5 text-xs transition-colors hover:bg-[var(--surface-hover)]',
          isSelected
            ? 'border-[var(--focus-ring)]'
            : 'border-[var(--border-default)]',
        )}
      >
        {/* Row 1: ID + Title + Status Badges */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: goalItemStatusColorVar(item.status) }}
            />
            <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--text-primary)]">
              {item.id}
            </span>
            <span className="truncate font-medium text-[var(--text-primary)]">{item.title}</span>
            {item.isCriticalPath && (
              <span
                className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] font-medium"
                style={{ color: 'var(--warning-accent)' }}
              >
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.criticalPath', '关键路径')}
              </span>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {liveNode && (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-0.5 text-[10px] font-medium"
                style={{ color: statusColorVar(liveNode.status) }}
              >
                <Radio className="h-2.5 w-2.5" />
                <span>{statusLabel(t, liveNode.status)}</span>
                {Boolean(liveNode.queuedInputCount) && (
                  <span className="font-mono">· 排队{liveNode.queuedInputCount}</span>
                )}
              </span>
            )}
            <span
              className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-elevated)] px-2 py-0.5 text-[10px] font-medium"
              style={{ color: goalItemStatusColorVar(item.status) }}
            >
              {goalItemStatusLabel(t, item.status)}
            </span>
          </div>
        </div>

        {/* Row 2: Role + Deps + Compact Live/Evidence 1-liner + Artifact Count */}
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            {item.ownerRole && (
              <span>
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.ownerLabel', '主责')}: {item.ownerRole}
              </span>
            )}
            {item.backupOwnerRole && (
              <span className="text-[var(--warning-accent)]">
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.backupShort', '兜底')}: {item.backupOwnerRole}
              </span>
            )}
            {item.reviewerRole && (
              <span className="inline-flex items-center gap-0.5">
                <ShieldCheck className="h-3 w-3" />
                {item.reviewerRole}
                {item.reviewVerdict ? ` (${item.reviewVerdict})` : ''}
              </span>
            )}
            {item.blockedBy.length > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[10px]">
                <ArrowRight className="h-2.5 w-2.5" />
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.depsPrefix', '前置')}: {item.blockedBy.join(', ')}
              </span>
            )}
            {item.artifactPaths.length > 0 && (
              <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-[var(--text-tertiary)]">
                <FileText className="h-3 w-3" />
                {item.artifactPaths.length} 产物
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
              {formatRelativeAge(liveNode?.updatedAtMs ?? item.updatedAtMs, nowMs)}
            </span>

            {isManualGoal && onTransitionItem && item.status === 'ready' && (
              <button
                type="button"
                disabled={isOfflineCached}
                title={isOfflineCached ? offlineWriteHint : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isOfflineCached) return;
                  void onTransitionItem({
                    goalId: activeGoal.id,
                    itemId: item.id,
                    status: 'in_progress',
                  });
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.markStart', '标记开始')}
              </button>
            )}
            {isManualGoal && onTransitionItem && item.status === 'in_progress' && (
              <button
                type="button"
                disabled={isOfflineCached}
                title={isOfflineCached ? offlineWriteHint : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isOfflineCached) return;
                  void onTransitionItem({
                    goalId: activeGoal.id,
                    itemId: item.id,
                    status: 'in_review',
                  });
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.submitReview', '提交验收')}
              </button>
            )}
            {isManualGoal && onTransitionItem && item.status === 'in_review' && (
              <button
                type="button"
                disabled={isOfflineCached}
                title={isOfflineCached ? offlineWriteHint : undefined}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isOfflineCached) return;
                  void onTransitionItem({
                    goalId: activeGoal.id,
                    itemId: item.id,
                    status: 'completed',
                    verdict: 'PASS',
                  });
                }}
                className="rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                style={{ color: 'var(--card-status-done)' }}
              >
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.approvePass', '验收通过')}
              </button>
            )}
            {targetSessionId && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  handleOpenSession(targetSessionId, targetSessionDeviceId);
                }}
                className="inline-flex items-center gap-1 rounded bg-[var(--text-primary)] px-2 py-0.5 text-[11px] font-medium text-[var(--surface)] hover:opacity-90"
              >
                <ExternalLink className="h-3 w-3" />
                <span>{safeTaskFlowTr(t, 'taskFlow.goalBoard.openSession', '打开会话')}</span>
              </button>
            )}
          </div>
        </div>

        {/* Single truncated signal line */}
        {previewSnippet && (
          <p
            className={cn(
              'mt-1.5 text-[11px]',
              compactBoardMode ? 'line-clamp-2' : 'truncate',
            )}
            style={{
              color:
                liveNode?.lastErrorSummary || item.blockerReason
                  ? 'var(--card-status-error)'
                  : 'var(--text-tertiary)',
            }}
            title={previewSnippet}
          >
            {previewSnippet}
          </p>
        )}
      </article>
    );
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
      data-testid="task-flow-goal-board"
    >
      {/* Top Granularity & Scope Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 py-2">
        <div
          role="group"
          aria-label="目标推进粒度"
          data-testid="goal-granularity-switcher"
          className="inline-flex rounded-full border border-[var(--border-default)] bg-[var(--panel-bg)] p-0.5"
        >
          <button
            type="button"
            aria-pressed={granularity === 'overview'}
            onClick={() => setGranularity('overview')}
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs transition-colors',
              granularity === 'overview'
                ? 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
            )}
          >
            <Layers className="h-3 w-3" />
            <span>总览 ({goals.length})</span>
          </button>
          <button
            type="button"
            aria-pressed={granularity === 'stages'}
            onClick={() => setGranularity('stages')}
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs transition-colors',
              granularity === 'stages'
                ? 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
            )}
          >
            <ListTree className="h-3 w-3" />
            <span>阶段推进</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {archivedOrDoneCount > 0 && activeGoalsCount > 0 && (
            <button
              type="button"
              aria-pressed={showArchived}
              onClick={() => setShowArchived((v) => !v)}
              className={cn(
                'inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] px-2.5 py-1 text-xs transition-colors',
                showArchived
                  ? 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                  : 'bg-[var(--panel-bg)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
              )}
            >
              <span>显示已交付与归档 ({archivedOrDoneCount})</span>
            </button>
          )}
        </div>
      </div>

      {/* L1: Portfolio / Multi-Goal Overview */}
      {granularity === 'overview' ? (
        <div className="space-y-2.5" data-testid="goal-overview-list">
          {visibleGoals.map((goal) => {
            const stats = computeGoalLiveStats(goal, snapshotNodes);
            const isSelected = goal.id === activeGoal.id;
            const currentStageLabel =
              goal.stageLabels?.[stats.nextActions.currentWave] ??
              `Wave ${stats.nextActions.currentWave + 1}`;
            const isManual = goal.source !== 'workspace_tasks';

            return (
              <section
                key={goal.id}
                data-overview-goal-id={goal.id}
                className={cn(
                  'rounded-xl border bg-[var(--surface-elevated)] p-3.5 transition-colors',
                  isSelected ? 'border-[var(--focus-ring)]' : 'border-[var(--border-default)]',
                )}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full bg-[var(--panel-bg)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                        {goal.source === 'workspace_tasks' ? '工单实时投影' : '手工目标'}
                      </span>
                      <span
                        className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] font-medium"
                        style={{
                          color:
                            goal.status === 'completed'
                              ? 'var(--card-status-done)'
                              : goal.status === 'active'
                                ? 'var(--focus-ring)'
                                : 'var(--text-tertiary)',
                        }}
                      >
                        {goalStatusLabel(t, goal.status)}
                      </span>
                      <span className="rounded-full border border-[var(--border-default)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {currentStageLabel}
                      </span>
                      {(goal.originDeviceName || goal.isRemote) && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--panel-bg)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]"
                          data-testid="goal-origin-device-badge"
                        >
                          <Globe className="h-2.5 w-2.5 shrink-0" />
                          <span>{formatOriginDeviceLabel(goal)}</span>
                        </span>
                      )}
                      {goal.isOfflineCached && (
                        <span
                          className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] font-medium"
                          style={{ color: 'var(--warning-accent)' }}
                          data-testid="goal-offline-cached-badge"
                          title={
                            goal.cachedAtMs
                              ? `离线缓存 · 上次同步 ${formatRelativeAge(goal.cachedAtMs, nowMs)}`
                              : '来源电脑离线，展示本地只读缓存'
                          }
                        >
                          离线缓存
                        </span>
                      )}
                      <h3 className="truncate text-sm font-medium text-[var(--text-primary)]">{goal.title}</h3>
                    </div>
                    <p className="mt-1 truncate text-xs text-[var(--text-secondary)]">{goal.objective}</p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <div className="text-right">
                      <div className="font-mono text-sm font-medium tabular-nums text-[var(--text-primary)]">
                        {stats.nextActions.progressPct}%
                      </div>
                      <div className="text-[10px] text-[var(--text-tertiary)]">
                        {stats.nextActions.completedCount}/{stats.nextActions.totalCount} 项 ·{' '}
                        {formatRelativeAge(goal.updatedAtMs, nowMs)}
                      </div>
                    </div>
                    {goal.pmSessionId && (
                      <button
                        type="button"
                        onClick={() => handleOpenSession(goal.pmSessionId, goal.originDeviceId)}
                        className="rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                      >
                        PM 会话
                      </button>
                    )}
                    {isManual && onSetGoalStatus && (
                      <button
                        type="button"
                        disabled={Boolean(goal.isOfflineCached)}
                        title={
                          goal.isOfflineCached
                            ? '来源电脑当前离线（离线缓存只读），上线后可修改状态'
                            : undefined
                        }
                        onClick={() => {
                          if (goal.isOfflineCached) return;
                          void onSetGoalStatus(goal, goal.status === 'archived' ? 'active' : 'archived');
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        {goal.status === 'archived' ? (
                          <>
                            <RotateCcw className="h-3 w-3" />
                            <span>恢复</span>
                          </>
                        ) : (
                          <>
                            <Archive className="h-3 w-3" />
                            <span>归档</span>
                          </>
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        onSelectGoal(goal.id);
                        onSelectItem?.(null);
                        setGranularity('stages');
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--text-primary)] px-2.5 py-1 text-xs font-medium text-[var(--surface)] hover:opacity-90"
                    >
                      <span>查看推进</span>
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Progress + Live Pulse Strip */}
                <div className="mt-2.5 flex items-center gap-3">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--panel-bg)]">
                    <div
                      className="h-full rounded-full transition-all"
                      style={{
                        width: `${stats.nextActions.progressPct}%`,
                        backgroundColor: 'var(--card-status-done)',
                      }}
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-[11px]">
                    {stats.runningRoles.length > 0 && (
                      <span style={{ color: 'var(--warning-accent)' }}>
                        ● 运行中: {stats.runningRoles.slice(0, 3).join(', ')}
                      </span>
                    )}
                    {stats.failedRoles.length > 0 && (
                      <span style={{ color: 'var(--card-status-error)' }}>
                        ⚠ 异常: {stats.failedRoles.slice(0, 3).join(', ')}
                      </span>
                    )}
                    {stats.blockedCount > 0 && (
                      <span style={{ color: 'var(--card-status-error)' }}>阻塞 {stats.blockedCount}</span>
                    )}
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        /* L2: Stage & Task Progression View */
        <>
          {/* Goal Switcher + Compact Header Summary */}
          <section className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3.5">
            {visibleGoals.length > 1 && (
              <div className="mb-2.5 flex flex-wrap gap-1.5">
                {visibleGoals.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => {
                      onSelectGoal(g.id);
                      onSelectItem?.(null);
                    }}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border border-[var(--border-default)] px-2.5 py-1 text-xs transition-colors',
                      g.id === activeGoal.id
                        ? 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                        : 'bg-[var(--panel-bg)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                    )}
                  >
                    <span className="max-w-[240px] truncate">{g.title}</span>
                    {(g.originDeviceName || g.isRemote) && (
                      <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--surface-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        <Globe className="h-2.5 w-2.5 shrink-0" />
                        <span className="max-w-[96px] truncate">{formatOriginDeviceLabel(g)}</span>
                      </span>
                    )}
                    {g.isOfflineCached && (
                      <span
                        className="rounded-full bg-[var(--surface-elevated)] px-1.5 py-0.5 text-[10px] font-medium"
                        style={{ color: 'var(--warning-accent)' }}
                      >
                        离线缓存
                      </span>
                    )}
                    <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                      {g.items.filter((i) => i.status === 'completed').length}/{g.items.length}
                    </span>
                  </button>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--text-primary)]">
                    Wave {nextActions.currentWave + 1}
                  </span>
                  <span className="rounded-full border border-[var(--border-default)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
                    {activeGoal.source === 'workspace_tasks' ? '工单实时投影' : '手工目标'}
                  </span>
                  {(activeGoal.originDeviceName || activeGoal.isRemote) && (
                    <span
                      className="inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--panel-bg)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]"
                      data-testid="active-goal-origin-device"
                    >
                      <Globe className="h-2.5 w-2.5 shrink-0" />
                      <span>{formatOriginDeviceLabel(activeGoal)}</span>
                    </span>
                  )}
                  {activeGoal.isOfflineCached && (
                    <span
                      className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] font-medium"
                      style={{ color: 'var(--warning-accent)' }}
                      data-testid="active-goal-offline-badge"
                      title={
                        activeGoal.cachedAtMs
                          ? `离线缓存 · 上次同步 ${formatRelativeAge(activeGoal.cachedAtMs, nowMs)}`
                          : '来源电脑当前离线，展示本地只读缓存'
                      }
                    >
                      离线缓存
                    </span>
                  )}
                  <h2 className="truncate text-sm font-medium text-[var(--text-primary)]">{activeGoal.title}</h2>
                  {activeGoal.pmRole && (
                    <span className="rounded-full border border-[var(--border-default)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)]">
                      PM: {activeGoal.pmRole}
                    </span>
                  )}
                </div>
                <p className="mt-1 truncate text-xs text-[var(--text-secondary)]" title={activeGoal.objective}>
                  {activeGoal.objective}
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <div className="text-right">
                  <div className="font-mono text-base font-medium tabular-nums text-[var(--text-primary)]">
                    {nextActions.progressPct}%
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    {nextActions.completedCount}/{nextActions.totalCount}{' '}
                    {safeTaskFlowTr(t, 'taskFlow.goalBoard.itemsDone', '已完成')}
                  </div>
                </div>
                {activeGoal.previewPaths && activeGoal.previewPaths.length > 0 && (
                  <button
                    type="button"
                    disabled={Boolean(activeGoal.isRemote)}
                    title={
                      activeGoal.isRemote
                        ? `预览文件位于 ${formatOriginDeviceLabel(activeGoal)}，无法在本机直接打开`
                        : undefined
                    }
                    onClick={() => handleOpenPath(activeGoal.previewPaths![0])}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <QrCode className="h-3.5 w-3.5" />
                    <span>预览码</span>
                  </button>
                )}
                {activeGoal.pmSessionId && (
                  <button
                    type="button"
                    onClick={() => handleOpenSession(activeGoal.pmSessionId, activeGoal.originDeviceId)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span>{safeTaskFlowTr(t, 'taskFlow.goalBoard.openPmSession', '打开 PM 会话')}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Compact Progress Bar */}
            <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--panel-bg)]">
              <div
                className="h-full rounded-full transition-all"
                style={{
                  width: `${nextActions.progressPct}%`,
                  backgroundColor: 'var(--card-status-done)',
                }}
              />
            </div>

            {/* Compact Action Summary + Collapsible Exit Criteria */}
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--panel-bg)] px-2.5 py-0.5 text-[var(--text-secondary)]">
                  <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: 'var(--focus-ring)' }} />
                  {safeTaskFlowTr(t, 'taskFlow.goalBoard.readyCount', '可立即派发 {{count}}', {
                    count: nextActions.readyToDispatch.length,
                  })}
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--panel-bg)] px-2.5 py-0.5 text-[var(--text-secondary)]">
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{ backgroundColor: 'var(--card-status-awaiting)' }}
                  />
                  {safeTaskFlowTr(t, 'taskFlow.goalBoard.reviewCount', '待独立验收 {{count}}', {
                    count: nextActions.awaitingReview.length,
                  })}
                </span>
                {activeGoalLiveStats && activeGoalLiveStats.runningRoles.length > 0 && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full bg-[var(--panel-bg)] px-2.5 py-0.5"
                    style={{ color: 'var(--warning-accent)' }}
                  >
                    <Radio className="h-3 w-3" />
                    活跃运行: {activeGoalLiveStats.runningRoles.join(', ')}
                  </span>
                )}
              </div>

              {activeGoal.exitCriteria.length > 0 && (
                <button
                  type="button"
                  aria-expanded={showExitCriteria}
                  onClick={() => setShowExitCriteria((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                >
                  {showExitCriteria ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                  <span>验收标准 ({activeGoal.exitCriteria.length})</span>
                </button>
              )}
            </div>

            {showExitCriteria && activeGoal.exitCriteria.length > 0 && (
              <div
                className="mt-2.5 flex flex-wrap gap-1.5 border-t border-[var(--border-default)] pt-2.5 text-[11px]"
                data-testid="goal-exit-criteria-panel"
              >
                {activeGoal.exitCriteria.map((criterion, idx) => (
                  <span
                    key={idx}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1 text-[var(--text-secondary)]"
                  >
                    <CheckCircle2 className="h-3 w-3 shrink-0" />
                    <span>{criterion}</span>
                  </span>
                ))}
              </div>
            )}
          </section>

          {/* Compact Filter + Layout Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['all', '全部'],
                  ['active_work', '推进中'],
                  ['in_review', '待验收'],
                  ['blocked', '阻塞'],
                  ['completed', '已完成'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={statusFilter === key}
                  onClick={() => setStatusFilter(key)}
                  className={cn(
                    'rounded-full border border-[var(--border-default)] px-2.5 py-0.5 text-[11px] transition-colors',
                    statusFilter === key
                      ? 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                      : 'bg-[var(--panel-bg)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                  )}
                >
                  {label}
                </button>
              ))}

              {availableRoles.length > 1 && (
                <select
                  value={roleFilter}
                  onChange={(e) => setRoleFilter(e.target.value)}
                  aria-label="按岗位筛选"
                  className="rounded-full border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-0.5 text-[11px] text-[var(--text-primary)] outline-none"
                >
                  <option value="all">全部岗位</option>
                  {availableRoles.map((role) => (
                    <option key={role} value={role}>
                      {role}
                    </option>
                  ))}
                </select>
              )}

              <button
                type="button"
                aria-pressed={onlyCriticalPath}
                onClick={() => setOnlyCriticalPath((v) => !v)}
                className={cn(
                  'rounded-full border border-[var(--border-default)] px-2.5 py-0.5 text-[11px] transition-colors',
                  onlyCriticalPath
                    ? 'bg-[var(--surface-chip)] font-medium text-[var(--warning-accent)]'
                    : 'bg-[var(--panel-bg)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                )}
              >
                仅关键路径
              </button>
            </div>

            <div className="inline-flex rounded-full border border-[var(--border-default)] bg-[var(--panel-bg)] p-0.5">
              <button
                type="button"
                aria-pressed={layoutMode === 'list'}
                onClick={() => setLayoutMode('list')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] transition-colors',
                  layoutMode === 'list'
                    ? 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                )}
              >
                <ListTree className="h-3 w-3" />
                <span>阶段列表</span>
              </button>
              <button
                type="button"
                aria-pressed={layoutMode === 'board'}
                onClick={() => setLayoutMode('board')}
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] transition-colors',
                  layoutMode === 'board'
                    ? 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                )}
              >
                <Columns3 className="h-3 w-3" />
                <span>波次看板</span>
              </button>
            </div>
          </div>

          {/* Error feedback from transition */}
          {error && (
            <div className="rounded-lg border border-[var(--error-fg)] px-3 py-2 text-xs text-[var(--error-fg)]">
              {error}
            </div>
          )}

          {/* Critical-Path Blocker & Live Session Error Alert */}
          {(nextActions.criticalBlockers.length > 0 || liveErrorsOnActiveGoal.length > 0) && (
            <section
              className="rounded-xl border px-3.5 py-2.5"
              style={{
                borderColor: 'var(--card-status-error)',
                backgroundColor: 'var(--surface-elevated)',
              }}
              data-testid="goal-critical-blocker-alert"
            >
              <div className="flex items-center gap-2 text-xs font-medium" style={{ color: 'var(--card-status-error)' }}>
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  {safeTaskFlowTr(t, 'taskFlow.goalBoard.criticalAlertTitle', '关键路径阻塞 / 异常提醒 ({{count}})', {
                    count: nextActions.criticalBlockers.length + liveErrorsOnActiveGoal.length,
                  })}
                </span>
              </div>
              <div className="mt-2 space-y-1.5">
                {nextActions.criticalBlockers.map((blocker) => (
                  <div
                    key={blocker.itemId}
                    className="rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-medium text-[var(--text-primary)]">
                        [{blocker.itemId}] {blocker.title}
                      </span>
                      {blocker.ownerRole && (
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          {safeTaskFlowTr(t, 'taskFlow.goalBoard.ownerLabel', '主责')}: {blocker.ownerRole}
                        </span>
                      )}
                      {blocker.backupOwnerRole && (
                        <span
                          className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-[11px] font-medium"
                          style={{ color: 'var(--warning-accent)' }}
                        >
                          {safeTaskFlowTr(t, 'taskFlow.goalBoard.backupLabel', '兜底接手')}: {blocker.backupOwnerRole}
                        </span>
                      )}
                    </div>
                    {blocker.blockerReason && (
                      <p className="mt-1 text-[11px] text-[var(--text-secondary)]">{blocker.blockerReason}</p>
                    )}
                    {blocker.fallbackDirective && (
                      <p className="mt-1 text-[11px] text-[var(--warning-accent)]">{blocker.fallbackDirective}</p>
                    )}
                  </div>
                ))}

                {liveErrorsOnActiveGoal.map(({ item, node }) => (
                  <div
                    key={`live-err-${item.id}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-mono font-medium text-[var(--text-primary)]">
                        [{item.id}] {item.ownerRole ?? item.title} · 会话异常中断
                      </span>
                      <p className="mt-0.5 truncate text-[11px]" style={{ color: 'var(--card-status-error)' }}>
                        {node.lastErrorSummary}
                      </p>
                    </div>
                    {node.sessionId && (
                      <button
                        type="button"
                        onClick={() =>
                          handleOpenSession(
                            node.sessionId ?? undefined,
                            node.deviceId ?? item.ownerDeviceId ?? activeGoal.originDeviceId,
                          )
                        }
                        className="shrink-0 rounded bg-[var(--text-primary)] px-2 py-1 text-[11px] font-medium text-[var(--surface)] hover:opacity-90"
                      >
                        打开排查
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Main Task Progression Body */}
          {stageGroups.length === 0 ? (
            <div className="flex min-h-[160px] flex-col items-center justify-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-6 text-center text-xs text-[var(--text-secondary)]">
              当前筛选条件下暂无匹配任务，请切换状态或岗位筛选。
            </div>
          ) : layoutMode === 'list' ? (
            <div className="space-y-3 pb-2" data-testid="goal-stage-list">
              {stageGroups.map((group) => {
                const isCurrentWave = group.waveIndex === nextActions.currentWave;
                return (
                  <section
                    key={group.waveIndex}
                    data-goal-wave={group.waveIndex}
                    className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] px-3.5 py-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-medium text-[var(--text-primary)]">
                          Wave {group.waveIndex + 1}
                        </span>
                        <span className="text-xs text-[var(--text-secondary)]">{group.label}</span>
                        {isCurrentWave && (
                          <span
                            className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] font-medium"
                            style={{ color: 'var(--focus-ring)' }}
                          >
                            {safeTaskFlowTr(t, 'taskFlow.goalBoard.activeWave', '当前推进波次')}
                          </span>
                        )}
                      </div>
                      <span className="font-mono text-[11px] text-[var(--text-tertiary)]">
                        {group.doneCount}/{group.totalCount}
                      </span>
                    </div>
                    <div className="space-y-2 p-3">
                      {group.items.map((item) => renderItemCard(item, false))}
                    </div>
                  </section>
                );
              })}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2" data-testid="goal-wave-columns">
              {stageGroups.map((group) => {
                const isCurrentWave = group.waveIndex === nextActions.currentWave;
                return (
                  <div
                    key={group.waveIndex}
                    className="flex w-80 shrink-0 flex-col rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
                    data-goal-wave={group.waveIndex}
                  >
                    <div className="flex items-center justify-between border-b border-[var(--border-default)] px-3.5 py-2.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0 font-mono text-xs font-medium text-[var(--text-primary)]">
                          Wave {group.waveIndex + 1}
                        </span>
                        <span className="truncate text-[11px] text-[var(--text-secondary)]" title={group.label}>
                          {group.label}
                        </span>
                        {isCurrentWave && (
                          <span
                            className="shrink-0 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-[10px] font-medium"
                            style={{ color: 'var(--focus-ring)' }}
                          >
                            {safeTaskFlowTr(t, 'taskFlow.goalBoard.activeWave', '当前推进波次')}
                          </span>
                        )}
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-[var(--text-tertiary)]">
                        {group.doneCount}/{group.totalCount}
                      </span>
                    </div>

                    <div className="flex-1 space-y-2 overflow-y-auto p-3">
                      {group.items.map((item) => renderItemCard(item, true))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
