import {
  computeGoalNextActions,
  type GoalNextActionsSummary,
  type GoalRecord,
} from '../../../shared/goalBoard';
import type { TaskFlowNode } from '../../../shared/taskFlowGraph';
import { findLiveNodeForGoalTarget } from './taskFlowFormat';

export type GoalGranularityMode = 'overview' | 'stages';
export type GoalLayoutMode = 'list' | 'board';
export type GoalItemStatusFilter = 'all' | 'active_work' | 'in_review' | 'blocked' | 'completed';

export interface GoalLiveStats {
  nextActions: GoalNextActionsSummary;
  runningRoles: string[];
  failedRoles: string[];
  blockedCount: number;
}

export function computeGoalLiveStats(
  goal: GoalRecord,
  snapshotNodes: readonly TaskFlowNode[],
): GoalLiveStats {
  const nextActions = computeGoalNextActions(goal);
  const runningRoles: string[] = [];
  const failedRoles: string[] = [];
  const seenRun = new Set<string>();
  const seenFail = new Set<string>();
  let blockedCount = 0;

  for (const item of goal.items) {
    if (item.status === 'blocked') blockedCount += 1;
    const label = item.ownerRole ?? item.id;
    const liveNode = findLiveNodeForGoalTarget(snapshotNodes, {
      sessionId: item.ownerSessionId,
      botId: item.ownerBotId,
      role: item.ownerRole,
    });
    if (!liveNode) continue;
    if (liveNode.status === 'running' && !seenRun.has(label)) {
      seenRun.add(label);
      runningRoles.push(label);
    } else if (
      (liveNode.status === 'failed' || Boolean(liveNode.lastErrorSummary)) &&
      item.status !== 'completed' &&
      !seenFail.has(label)
    ) {
      seenFail.add(label);
      failedRoles.push(label);
    }
  }

  return {
    nextActions,
    runningRoles,
    failedRoles,
    blockedCount,
  };
}
