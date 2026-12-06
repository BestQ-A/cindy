import { formatDuration } from '@cindy/maker-shared/message-render';
import type { GoalStatus, GoalWorkItemStatus } from '../../../shared/goalBoard';
import {
  parseSessionTarget,
  type TaskFlowEdgeKind,
  type TaskFlowNode,
  type TaskFlowNodeKind,
  type TaskFlowNodeStatus,
} from '../../../shared/taskFlowGraph';

export type TaskFlowTimeWindow = '1h' | '6h' | '24h' | '7d' | 'all';
export type TaskFlowViewMode = 'goals' | 'gantt' | 'dag';
export type TaskFlowSwimlaneMode = 'hierarchy' | 'computer' | 'chain';

export const TASK_FLOW_TIME_WINDOW_MS: Record<TaskFlowTimeWindow, number | null> = {
  '1h': 3_600_000,
  '6h': 6 * 3_600_000,
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
  all: null,
};

export function safeTaskFlowTr(
  t: (key: string, opts?: Record<string, unknown>) => string,
  key: string,
  fallback: string,
  opts?: Record<string, unknown>,
): string {
  try {
    const out = t(key, { defaultValue: fallback, ...opts });
    if (!out || out === key || out.includes('undefined')) return fallback;
    return out;
  } catch {
    return fallback;
  }
}

export function formatTaskDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  return formatDuration(ms);
}

export function formatTaskClock(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
  try {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '—';
  }
}

export function formatAxisTick(ms: number, spanMs: number): string {
  try {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    if (spanMs >= 36 * 3_600_000) {
      return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    if (spanMs >= 30 * 60_000) {
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '';
  }
}

export function nodeElapsedMs(node: TaskFlowNode, nowMs: number): number | null {
  const start = node.startedAtMs ?? node.createdAtMs;
  if (!Number.isFinite(start) || start <= 0) return null;
  const end =
    node.status === 'running'
      ? Math.max(nowMs, node.updatedAtMs, start)
      : (node.completedAtMs ?? node.updatedAtMs ?? start);
  return Math.max(0, end - start);
}

export function statusColorVar(status: TaskFlowNodeStatus): string {
  switch (status) {
    case 'running':
      return 'var(--warning-accent)';
    case 'waiting':
      return 'var(--card-status-awaiting)';
    case 'completed':
      return 'var(--card-status-done)';
    case 'failed':
      return 'var(--card-status-error)';
    case 'paused':
    case 'idle':
    default:
      return 'var(--text-tertiary)';
  }
}

export function edgeColorVar(kind: TaskFlowEdgeKind, highlighted: boolean): string {
  if (highlighted) return 'var(--primary)';
  switch (kind) {
    case 'blocked_by':
      return 'var(--warning-accent)';
    case 'handoff':
    case 'delegated':
    case 'orca_dispatch':
      return 'var(--focus-ring)';
    case 'reported':
      return 'var(--card-status-done)';
    default:
      return 'var(--border-default)';
  }
}

export function statusLabel(
  t: (key: string, opts?: Record<string, unknown>) => string,
  status: TaskFlowNodeStatus,
): string {
  const fallbacks: Record<TaskFlowNodeStatus, string> = {
    running: '进行中',
    waiting: '等待中',
    completed: '已完成',
    failed: '失败',
    paused: '已暂停',
    idle: '空闲',
  };
  return safeTaskFlowTr(t, `taskFlow.status.${status}`, fallbacks[status]);
}

export function nodeKindLabel(
  t: (key: string, opts?: Record<string, unknown>) => string,
  kind: TaskFlowNodeKind,
): string {
  const fallbacks: Record<TaskFlowNodeKind, string> = {
    companion: '伙伴',
    session: '任务会话',
    subagent: '子代理',
    orca_worker: '协作执行体',
    group_step: '群聊协同步骤',
    plan_step: '计划步骤',
  };
  return safeTaskFlowTr(t, `taskFlow.nodeKind.${kind}`, fallbacks[kind]);
}

export function edgeKindLabel(
  t: (key: string, opts?: Record<string, unknown>) => string,
  kind: TaskFlowEdgeKind,
): string {
  const fallbacks: Record<TaskFlowEdgeKind, string> = {
    created_task: '发起任务',
    delegated: '委派执行',
    forked: '分叉衍生',
    handoff: '跨会话交接',
    reported: '结果回传',
    orca_dispatch: '团队派发',
    subagent_spawn: '拉起子代理',
    blocked_by: '前置阻塞依赖',
  };
  return safeTaskFlowTr(t, `taskFlow.edgeKind.${kind}`, fallbacks[kind]);
}

export function goalItemStatusColorVar(status: GoalWorkItemStatus): string {
  switch (status) {
    case 'in_progress':
      return 'var(--warning-accent)';
    case 'ready':
      return 'var(--focus-ring)';
    case 'in_review':
      return 'var(--card-status-awaiting)';
    case 'completed':
      return 'var(--card-status-done)';
    case 'blocked':
      return 'var(--card-status-error)';
    case 'pending':
    default:
      return 'var(--text-tertiary)';
  }
}

export function goalItemStatusLabel(
  t: (key: string, opts?: Record<string, unknown>) => string,
  status: GoalWorkItemStatus,
): string {
  const fallbacks: Record<GoalWorkItemStatus, string> = {
    pending: '待前置解锁',
    ready: '可派发',
    in_progress: '进行中',
    in_review: '待验收',
    completed: '已完成',
    blocked: '受阻',
  };
  return safeTaskFlowTr(t, `taskFlow.goalStatus.${status}`, fallbacks[status]);
}

export function goalStatusLabel(
  t: (key: string, opts?: Record<string, unknown>) => string,
  status: GoalStatus,
): string {
  const fallbacks: Record<GoalStatus, string> = {
    active: '推进中',
    paused: '已暂停',
    completed: '已交付',
    archived: '已归档',
  };
  return safeTaskFlowTr(t, `taskFlow.goalRecordStatus.${status}`, fallbacks[status]);
}

export function formatRelativeAge(ms: number | null | undefined, nowMs: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
  const diff = Math.max(0, nowMs - ms);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h前`;
  return `${Math.floor(diff / 86_400_000)}d前`;
}

function nodeMatchesSessionId(node: TaskFlowNode, targetSessionId: string): boolean {
  if (!node.sessionId) return false;
  if (node.sessionId === targetSessionId) return true;
  return parseSessionTarget(node.sessionId, node.deviceId).sessionId === targetSessionId;
}

function nodeMatchesRole(node: TaskFlowNode, roleUpper: string): boolean {
  const name = (node.botName ?? node.title ?? '').toUpperCase();
  return (
    name === roleUpper ||
    name.includes(`（${roleUpper}）`) ||
    name.includes(`(${roleUpper})`)
  );
}

export function findLiveNodeForGoalTarget(
  nodes: readonly TaskFlowNode[],
  target: {
    sessionId?: string | null;
    botId?: string | null;
    role?: string | null;
    deviceId?: string | null;
  },
): TaskFlowNode | null {
  if (nodes.length === 0) return null;

  const explicitDeviceId = target.deviceId?.trim() || null;
  const parsedSession = target.sessionId?.trim()
    ? parseSessionTarget(target.sessionId, explicitDeviceId)
    : null;
  const resolvedSessionId = parsedSession?.sessionId || null;
  const resolvedDeviceId = parsedSession?.deviceId || explicitDeviceId;

  const pickPreferred = (
    predicates: ReadonlyArray<(node: TaskFlowNode) => boolean>,
  ): TaskFlowNode | null => {
    if (resolvedDeviceId) {
      for (const predicate of predicates) {
        const deviceMatched = nodes.find(
          (n) => n.deviceId === resolvedDeviceId && predicate(n),
        );
        if (deviceMatched) return deviceMatched;
      }
      for (const predicate of predicates) {
        const unattributed = nodes.find((n) => !n.deviceId && predicate(n));
        if (unattributed) return unattributed;
      }
    }
    for (const predicate of predicates) {
      const anyMatch = nodes.find(predicate);
      if (anyMatch) return anyMatch;
    }
    return null;
  };

  if (resolvedSessionId) {
    const matched = pickPreferred([
      (n) => n.kind === 'session' && nodeMatchesSessionId(n, resolvedSessionId),
      (n) => nodeMatchesSessionId(n, resolvedSessionId),
    ]);
    if (matched) return matched;
  }

  if (target.botId) {
    const botId = target.botId;
    const matched = pickPreferred([
      (n) => n.kind === 'session' && n.botId === botId,
      (n) => n.kind === 'companion' && n.botId === botId,
    ]);
    if (matched) return matched;
  }

  if (target.role?.trim()) {
    const roleUpper = target.role.trim().toUpperCase();
    const matched = pickPreferred([
      (n) => n.kind === 'session' && nodeMatchesRole(n, roleUpper),
      (n) => nodeMatchesRole(n, roleUpper),
    ]);
    if (matched) return matched;
  }

  return null;
}

export function basenameOfPath(rawPath: string): string {
  const norm = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}
