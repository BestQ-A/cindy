import {
  AlertTriangle,
  ArrowRight,
  Copy,
  ExternalLink,
  FileText,
  Globe,
  Radio,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type {
  GoalItemTransitionInput,
  GoalRecord,
  GoalWorkItem,
} from '../../../shared/goalBoard';
import { parseSessionTarget, type TaskFlowNode } from '../../../shared/taskFlowGraph';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  basenameOfPath,
  formatRelativeAge,
  formatTaskClock,
  goalItemStatusColorVar,
  goalItemStatusLabel,
  safeTaskFlowTr,
  statusColorVar,
  statusLabel,
} from './taskFlowFormat';

export interface GoalItemInspectorProps {
  goal: GoalRecord | null;
  item: GoalWorkItem | null;
  liveNode: TaskFlowNode | null;
  reviewerNode: TaskFlowNode | null;
  selfDeviceId?: string | null;
  nowMs: number;
  onSelectItem: (itemId: string) => void;
  onTransitionItem?: (
    input: { goalId: string } & GoalItemTransitionInput,
  ) => Promise<{ ok: boolean; message?: string }>;
  onClose: () => void;
}

export function GoalItemInspector({
  goal,
  item,
  liveNode,
  reviewerNode,
  selfDeviceId = null,
  nowMs,
  onSelectItem,
  onTransitionItem,
  onClose,
}: GoalItemInspectorProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  const itemsById = useMemo(() => {
    const map = new Map<string, GoalWorkItem>();
    for (const gItem of goal?.items ?? []) map.set(gItem.id, gItem);
    return map;
  }, [goal]);

  const downstreamItems = useMemo(() => {
    if (!goal || !item) return [];
    return goal.items.filter((candidate) => candidate.blockedBy.includes(item.id));
  }, [goal, item]);

  if (!goal || !item) return null;

  const isWorkspaceProjected = goal.source === 'workspace_tasks';
  const isOfflineCached = Boolean(goal.isOfflineCached);
  const offlineWriteHint = '来源电脑当前离线（离线缓存只读），上线后可变更状态';
  const originComputerLabel =
    goal.originDeviceName ||
    (goal.originDeviceId
      ? goal.originDeviceId.slice(0, 8)
      : safeTaskFlowTr(t, 'taskFlow.remoteDevice', '远端电脑'));
  const targetSessionId = item.ownerSessionId ?? liveNode?.sessionId ?? undefined;
  const targetSessionDeviceId = item.ownerSessionId
    ? (item.ownerDeviceId ?? liveNode?.deviceId ?? goal.originDeviceId ?? null)
    : (liveNode?.deviceId ?? item.ownerDeviceId ?? goal.originDeviceId ?? null);
  const reviewerSessionId = item.reviewerSessionId ?? reviewerNode?.sessionId ?? undefined;
  const reviewerSessionDeviceId = item.reviewerSessionId
    ? (item.reviewerDeviceId ?? reviewerNode?.deviceId ?? goal.originDeviceId ?? null)
    : (reviewerNode?.deviceId ?? item.reviewerDeviceId ?? goal.originDeviceId ?? null);
  const stageText = item.stageLabel ?? goal.stageLabels?.[item.wave ?? 0] ?? `Wave ${(item.wave ?? 0) + 1}`;

  const handleOpenSession = (sessionId: string | undefined, deviceId?: string | null) => {
    if (!sessionId) return;
    const parsed = parseSessionTarget(sessionId, deviceId);
    const rawSessionId = parsed.sessionId;
    if (!rawSessionId) return;
    const resolvedDeviceId = parsed.deviceId;
    if (resolvedDeviceId && resolvedDeviceId !== selfDeviceId) {
      remoteProjectsStore.pinSessionOrigin(resolvedDeviceId, rawSessionId);
    }
    navigate(`/cc-agent/${encodeURIComponent(rawSessionId)}`);
  };

  const handleOpenArtifact = (artifactPath: string) => {
    if (goal.isRemote) {
      const writeText = navigator.clipboard?.writeText;
      if (typeof writeText === 'function') {
        void Promise.resolve(writeText.call(navigator.clipboard, artifactPath))
          .then(() => {
            setCopiedPath(artifactPath);
            window.setTimeout(() => {
              setCopiedPath((prev) => (prev === artifactPath ? null : prev));
            }, 1500);
          })
          .catch(() => {});
      }
      return;
    }
    const openFn = window.electronAPI?.openPath;
    if (typeof openFn === 'function') {
      void openFn(artifactPath);
    }
  };

  return (
    <aside
      className="flex w-80 xl:w-96 shrink-0 flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
      aria-label={safeTaskFlowTr(t, 'taskFlow.goalBoard.inspectorTitle', '任务执行下钻')}
      data-testid="goal-item-inspector"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 border-b border-[var(--border-default)] px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className="inline-block h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: goalItemStatusColorVar(item.status) }}
            />
            <span
              className="text-[11px] font-medium"
              style={{ color: goalItemStatusColorVar(item.status) }}
            >
              {goalItemStatusLabel(t, item.status)}
            </span>
            <span className="rounded bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-primary)]">
              {item.id}
            </span>
            {item.isCriticalPath && (
              <span
                className="rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] font-medium"
                style={{ color: 'var(--warning-accent)' }}
              >
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.criticalPath', '关键路径')}
              </span>
            )}
          </div>
          <h2 className="mt-1.5 text-sm font-medium leading-snug text-[var(--text-primary)]">{item.title}</h2>
          <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
            {stageText} · {isWorkspaceProjected ? '工单实时投影' : '手工目标看板'}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={safeTaskFlowTr(t, 'taskFlow.inspector.close', '关闭详情')}
          className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 space-y-4 overflow-y-auto px-3.5 py-3 text-xs">
        {isOfflineCached && (
          <div
            className="rounded-lg border px-2.5 py-2 text-[11px]"
            style={{
              borderColor: 'var(--warning-accent)',
              backgroundColor: 'var(--panel-bg)',
              color: 'var(--warning-accent)',
            }}
            data-testid="inspector-offline-cache-notice"
          >
            来源电脑（{originComputerLabel}）当前离线，正在展示只读离线缓存
            {goal.cachedAtMs ? `（上次同步 ${formatRelativeAge(goal.cachedAtMs, nowMs)}）` : ''}
            ，上线后可继续变更状态。
          </div>
        )}

        {/* Session / Transition Action Row */}
        <div className="flex flex-wrap gap-1.5">
          {targetSessionId && (
            <button
              type="button"
              onClick={() => handleOpenSession(targetSessionId, targetSessionDeviceId)}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--text-primary)] px-3 py-1.5 text-xs font-medium text-[var(--surface)] transition-opacity hover:opacity-90"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span>
                {item.ownerRole
                  ? safeTaskFlowTr(t, 'taskFlow.goalBoard.openRoleSession', '打开 {{role}} 会话', {
                      role: item.ownerRole,
                    })
                  : safeTaskFlowTr(t, 'taskFlow.goalBoard.openSession', '打开会话')}
              </span>
            </button>
          )}
          {reviewerSessionId && reviewerSessionId !== targetSessionId && (
            <button
              type="button"
              onClick={() => handleOpenSession(reviewerSessionId, reviewerSessionDeviceId)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>{item.reviewerRole ?? '验收岗'}</span>
            </button>
          )}
        </div>

        {!isWorkspaceProjected && onTransitionItem && (
          <div className="flex flex-wrap gap-1.5">
            {item.status === 'ready' && (
              <button
                type="button"
                disabled={isOfflineCached}
                title={isOfflineCached ? offlineWriteHint : undefined}
                onClick={() => {
                  if (isOfflineCached) return;
                  void onTransitionItem({
                    goalId: goal.id,
                    itemId: item.id,
                    status: 'in_progress',
                  });
                }}
                className="rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.markStart', '标记开始')}
              </button>
            )}
            {item.status === 'in_progress' && (
              <button
                type="button"
                disabled={isOfflineCached}
                title={isOfflineCached ? offlineWriteHint : undefined}
                onClick={() => {
                  if (isOfflineCached) return;
                  void onTransitionItem({
                    goalId: goal.id,
                    itemId: item.id,
                    status: 'in_review',
                  });
                }}
                className="rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.submitReview', '提交验收')}
              </button>
            )}
            {item.status === 'in_review' && (
              <button
                type="button"
                disabled={isOfflineCached}
                title={isOfflineCached ? offlineWriteHint : undefined}
                onClick={() => {
                  if (isOfflineCached) return;
                  void onTransitionItem({
                    goalId: goal.id,
                    itemId: item.id,
                    status: 'completed',
                    verdict: 'PASS',
                  });
                }}
                className="rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1 text-xs font-medium hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                style={{ color: 'var(--card-status-done)' }}
              >
                {safeTaskFlowTr(t, 'taskFlow.goalBoard.approvePass', '验收通过')}
              </button>
            )}
          </div>
        )}

        {/* Metadata */}
        <dl className="grid grid-cols-[68px_1fr] gap-y-1.5 text-xs">
          {(goal.originDeviceName || goal.isRemote || goal.originDeviceId) && (
            <>
              <dt className="text-[var(--text-tertiary)]">来源电脑</dt>
              <dd
                className="flex items-center gap-1 truncate text-[var(--text-primary)]"
                data-testid="inspector-origin-device"
              >
                <Globe className="h-3 w-3 shrink-0 text-[var(--text-secondary)]" />
                <span className="truncate">{originComputerLabel}</span>
                {isOfflineCached && (
                  <span
                    className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-[10px] font-medium"
                    style={{ color: 'var(--warning-accent)' }}
                  >
                    离线缓存
                  </span>
                )}
              </dd>
            </>
          )}
          {item.ownerRole && (
            <>
              <dt className="text-[var(--text-tertiary)]">主责岗位</dt>
              <dd className="truncate text-[var(--text-primary)]">{item.ownerRole}</dd>
            </>
          )}
          {item.backupOwnerRole && (
            <>
              <dt className="text-[var(--text-tertiary)]">兜底接手</dt>
              <dd className="truncate text-[var(--warning-accent)]">{item.backupOwnerRole}</dd>
            </>
          )}
          {item.reviewerRole && (
            <>
              <dt className="text-[var(--text-tertiary)]">独立验收</dt>
              <dd className="truncate text-[var(--text-primary)]">
                {item.reviewerRole}
                {item.reviewVerdict ? ` · ${item.reviewVerdict}` : ''}
              </dd>
            </>
          )}
          <dt className="text-[var(--text-tertiary)]">最近更新</dt>
          <dd className="font-mono tabular-nums text-[var(--text-secondary)]">
            {formatTaskClock(item.updatedAtMs)} ({formatRelativeAge(item.updatedAtMs, nowMs)})
          </dd>
        </dl>

        {/* Live Session Telemetry */}
        <section className="rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] p-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
              <Radio className="h-3 w-3" />
              实时会话脉搏
            </span>
            {liveNode ? (
              <span
                className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-elevated)] px-2 py-0.5 text-[10px] font-medium"
                style={{ color: statusColorVar(liveNode.status) }}
              >
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: statusColorVar(liveNode.status) }}
                />
                {statusLabel(t, liveNode.status)} · {formatRelativeAge(liveNode.updatedAtMs, nowMs)}
              </span>
            ) : (
              <span className="text-[10px] text-[var(--text-tertiary)]">未匹配活跃会话</span>
            )}
          </div>

          {liveNode && (
            <div className="mt-2 space-y-1.5">
              {Boolean(liveNode.queuedInputCount) && (
                <div className="text-[11px] text-[var(--warning-accent)]">
                  排队待处理消息：{liveNode.queuedInputCount} 条
                </div>
              )}
              {liveNode.lastErrorSummary && (
                <div
                  className="rounded border px-2 py-1.5 text-[11px]"
                  style={{
                    borderColor: 'var(--card-status-error)',
                    color: 'var(--card-status-error)',
                    backgroundColor: 'var(--surface-elevated)',
                  }}
                >
                  <div className="flex items-center gap-1 font-medium">
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                    <span>会话异常</span>
                  </div>
                  <p className="mt-0.5 break-words">{liveNode.lastErrorSummary}</p>
                </div>
              )}
              {liveNode.latestActivitySummary && (
                <p className="break-words text-[11px] text-[var(--text-secondary)]">
                  最新动态：{liveNode.latestActivitySummary}
                </p>
              )}
              {liveNode.internalSteps && liveNode.internalSteps.length > 0 && (
                <div className="space-y-1 pt-1">
                  <div className="text-[10px] font-medium text-[var(--text-tertiary)]">
                    会话内部步骤 ({liveNode.internalSteps.filter((s) => s.status === 'completed').length}/
                    {liveNode.internalSteps.length})
                  </div>
                  {liveNode.internalSteps.map((step) => (
                    <div
                      key={step.stepId}
                      className="flex items-center gap-1.5 rounded bg-[var(--surface-elevated)] px-2 py-1 text-[11px]"
                    >
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{
                          backgroundColor:
                            step.status === 'completed'
                              ? 'var(--card-status-done)'
                              : step.status === 'in_progress'
                                ? 'var(--warning-accent)'
                                : 'var(--text-tertiary)',
                        }}
                      />
                      <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">{step.content}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Blocker & Evidence */}
        {item.blockerReason && (
          <section>
            <h3 className="mb-1 text-[11px] font-medium" style={{ color: 'var(--card-status-error)' }}>
              阻塞 / 打回原因
            </h3>
            <p
              className="rounded-lg border px-2.5 py-2 text-[11px]"
              style={{
                borderColor: 'var(--card-status-error)',
                backgroundColor: 'var(--panel-bg)',
                color: 'var(--card-status-error)',
              }}
            >
              {item.blockerReason}
            </p>
          </section>
        )}

        {item.acceptanceCriteria && (
          <section>
            <h3 className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">验收标准</h3>
            <p className="rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-2 text-[11px] text-[var(--text-primary)]">
              {item.acceptanceCriteria}
            </p>
          </section>
        )}

        {(item.evidenceSummary || item.liveNote) && (
          <section>
            <h3 className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">交付与回执摘要</h3>
            <p className="rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {item.evidenceSummary ?? item.liveNote}
            </p>
          </section>
        )}

        {/* Dependencies */}
        <section>
          <h3 className="mb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
            上下游依赖 ({item.blockedBy.length} 上游 / {downstreamItems.length} 下游)
          </h3>
          {item.blockedBy.length === 0 && downstreamItems.length === 0 ? (
            <p className="text-[11px] text-[var(--text-tertiary)]">无前置与下游耦合</p>
          ) : (
            <div className="space-y-1">
              {item.blockedBy.map((depId) => {
                const peer = itemsById.get(depId);
                return (
                  <button
                    key={`up-${depId}`}
                    type="button"
                    onClick={() => peer && onSelectItem(peer.id)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--text-primary)]">
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: peer ? goalItemStatusColorVar(peer.status) : 'var(--text-tertiary)' }}
                      />
                      <span className="font-mono text-[10px] text-[var(--text-secondary)]">{depId}</span>
                      <span className="truncate">{peer?.title ?? depId}</span>
                    </span>
                    <span className="shrink-0 text-[10px] text-[var(--text-tertiary)]">前置</span>
                  </button>
                );
              })}
              {downstreamItems.map((child) => (
                <button
                  key={`down-${child.id}`}
                  type="button"
                  onClick={() => onSelectItem(child.id)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                >
                  <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--text-primary)]">
                    <ArrowRight className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
                    <span className="font-mono text-[10px] text-[var(--text-secondary)]">{child.id}</span>
                    <span className="truncate">{child.title}</span>
                  </span>
                  <span className="shrink-0 text-[10px] text-[var(--text-tertiary)]">下游</span>
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Artifacts & Receipts */}
        {item.artifactPaths.length > 0 && (
          <section>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <h3 className="text-[11px] font-medium text-[var(--text-secondary)]">
                产物与回执 ({item.artifactPaths.length})
              </h3>
              {goal.isRemote && (
                <span
                  className="text-[10px] text-[var(--text-tertiary)]"
                  data-testid="remote-artifact-notice"
                >
                  位于 {originComputerLabel}
                </span>
              )}
            </div>
            <div className="space-y-1">
              {item.artifactPaths.map((artifact) =>
                goal.isRemote ? (
                  <button
                    key={artifact}
                    type="button"
                    onClick={() => handleOpenArtifact(artifact)}
                    title={`位于 ${originComputerLabel}：${artifact}（点击复制路径）`}
                    data-remote-artifact-path={artifact}
                    className="flex w-full items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                  >
                    <FileText className="h-3 w-3 shrink-0 text-[var(--text-secondary)]" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-primary)]">
                      {basenameOfPath(artifact)}
                    </span>
                    <span className="shrink-0 text-[10px] text-[var(--text-tertiary)]">
                      {copiedPath === artifact ? '已复制' : `位于 ${originComputerLabel}`}
                    </span>
                    <Copy className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
                  </button>
                ) : (
                  <button
                    key={artifact}
                    type="button"
                    onClick={() => handleOpenArtifact(artifact)}
                    title={artifact}
                    className="flex w-full items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--panel-bg)] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
                  >
                    <FileText className="h-3 w-3 shrink-0 text-[var(--text-secondary)]" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-primary)]">
                      {basenameOfPath(artifact)}
                    </span>
                    <ExternalLink className="h-3 w-3 shrink-0 text-[var(--text-tertiary)]" />
                  </button>
                ),
              )}
            </div>
          </section>
        )}
      </div>
    </aside>
  );
}
