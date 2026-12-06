import { describe, expect, it } from 'vitest';
import {
  applyGoalItemTransition,
  computeGoalNextActions,
  mergeCrossDeviceGoalBoards,
  normalizeGoalRecord,
  recomputeGoalGraph,
  sanitizeGoalSummaryText,
  type GoalBoardConfigV1,
  type GoalRecord,
} from '../goalBoard';

function makeSampleGoal(): GoalRecord {
  return {
    id: 'goal-m0',
    title: 'M0 随机秘境候选包收口',
    objective: '按波次交付可追溯微信包并通过独立验收与真机门控',
    pmRole: 'M01',
    status: 'active',
    exitCriteria: ['微信包 < 4MB', 'Q01 独立验收 PASS'],
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    items: [
      {
        id: 'A',
        title: '范围基线定稿',
        status: 'completed',
        blockedBy: [],
        ownerRole: 'M01',
        reviewerRole: 'Q01',
        reviewVerdict: 'PASS',
        artifactPaths: ['design/06_production/m0-scope.md'],
        completedAtMs: 2_000,
        updatedAtMs: 2_000,
      },
      {
        id: 'B',
        title: '核心循环差距核对',
        status: 'in_review',
        blockedBy: [],
        ownerRole: 'D01',
        ownerSessionId: 'sess-d01',
        reviewerRole: 'M01',
        artifactPaths: ['design/02_gdd/slice.md'],
        updatedAtMs: 2_500,
      },
      {
        id: 'E',
        title: '固定可玩候选包',
        status: 'pending',
        blockedBy: ['A', 'B'],
        ownerRole: 'HB05',
        ownerSessionId: 'sess-hb05',
        backupOwnerRole: 'HB01',
        reviewerRole: 'Q01',
        artifactPaths: ['build-wx/m0/'],
        updatedAtMs: 1_000,
      },
      {
        id: 'F',
        title: '独立机器与真机核验',
        status: 'pending',
        blockedBy: ['E'],
        ownerRole: 'Q01',
        reviewerRole: 'M01',
        artifactPaths: ['design/08_qa/check.md'],
        updatedAtMs: 1_000,
      },
    ],
  };
}

describe('goalBoard engine', () => {
  it('computes topological waves and longest incomplete critical path safely', () => {
    const graph = recomputeGoalGraph(makeSampleGoal());
    const byId = new Map(graph.items.map((item) => [item.id, item]));

    expect(byId.get('A')?.wave).toBe(0);
    expect(byId.get('B')?.wave).toBe(0);
    expect(byId.get('E')?.wave).toBe(1);
    expect(byId.get('F')?.wave).toBe(2);

    // Critical path walks incomplete chain B -> E -> F
    expect(byId.get('A')?.isCriticalPath).toBe(false);
    expect(byId.get('B')?.isCriticalPath).toBe(true);
    expect(byId.get('E')?.isCriticalPath).toBe(true);
    expect(byId.get('F')?.isCriticalPath).toBe(true);
  });

  it('enforces WAVE_GATE_BLOCKED and REVIEW_REQUIRED before unlocking downstream items', () => {
    const base = recomputeGoalGraph(makeSampleGoal());

    // Cannot start E before B completes
    const blockedStart = applyGoalItemTransition(base, {
      itemId: 'E',
      status: 'in_progress',
    });
    expect(blockedStart.ok).toBe(false);
    if (!blockedStart.ok) {
      expect(blockedStart.errorCode).toBe('WAVE_GATE_BLOCKED');
      expect(blockedStart.message).toContain('B');
    }

    // Cannot complete B without PASS verdict from distinct reviewer
    const missingVerdict = applyGoalItemTransition(base, {
      itemId: 'B',
      status: 'completed',
    });
    expect(missingVerdict.ok).toBe(false);
    if (!missingVerdict.ok) {
      expect(missingVerdict.errorCode).toBe('REVIEW_REQUIRED');
    }

    // Passing B automatically promotes E from pending -> ready
    const passedB = applyGoalItemTransition(
      base,
      {
        itemId: 'B',
        status: 'completed',
        verdict: 'PASS',
        evidenceSummary: '已核对 ![截图](cindy-media://blobs/abc123.png) 与核心切片清单',
      },
      3_000,
    );
    expect(passedB.ok).toBe(true);
    if (passedB.ok) {
      expect(passedB.newlyUnlockedIds).toEqual(['E']);
      const eItem = passedB.goal.items.find((item) => item.id === 'E');
      expect(eItem?.status).toBe('ready');
      expect(passedB.item.evidenceSummary).toContain('[截图]');
      expect(passedB.item.evidenceSummary).not.toContain('cindy-media://');
    }
  });

  it('computes critical blockers with backup fallback directive and overloaded session warnings', () => {
    const base = recomputeGoalGraph(makeSampleGoal());
    const passedB = applyGoalItemTransition(base, {
      itemId: 'B',
      status: 'completed',
      verdict: 'PASS',
    });
    expect(passedB.ok).toBe(true);
    if (!passedB.ok) return;

    const blockedE = applyGoalItemTransition(
      passedB.goal,
      {
        itemId: 'E',
        status: 'blocked',
        blockerReason: 'HB05 模型截断，需立即切换备用执行人',
      },
      4_000,
    );
    expect(blockedE.ok).toBe(true);
    if (!blockedE.ok) return;

    const actions = computeGoalNextActions(blockedE.goal, {
      nowMs: 5_000,
      sessionQueueCounts: { 'sess-hb05': 6 },
    });

    expect(actions.completedCount).toBe(2);
    expect(actions.totalCount).toBe(4);
    expect(actions.progressPct).toBe(50);
    expect(actions.currentWave).toBe(1);
    expect(actions.criticalBlockers).toHaveLength(1);
    expect(actions.criticalBlockers[0].itemId).toBe('E');
    expect(actions.criticalBlockers[0].backupOwnerRole).toBe('HB01');
    expect(actions.criticalBlockers[0].fallbackDirective).toContain('HB01');
    expect(actions.overloadedSessions).toEqual([
      { sessionId: 'sess-hb05', queuedCount: 6, relatedItemIds: ['E'] },
    ]);
  });

  it('strips media protocol strings in summaries', () => {
    expect(sanitizeGoalSummaryText('报告 cindy-media://blobs/deadbeef.png 已生成')).toBe('报告 [图片] 已生成');
  });

  it('normalizes and sanitizes cross-device provenance fields on GoalRecord and GoalWorkItem', () => {
    const longId = 'd'.repeat(160);
    const normalized = normalizeGoalRecord({
      id: 'goal-norm',
      title: 'Cross-device goal',
      objective: 'Test provenance normalization',
      status: 'active',
      originDeviceId: `  ${longId}  `,
      originDeviceName: '   Mac-Studio   ',
      isRemote: true,
      isOfflineCached: true,
      cachedAtMs: 12_345,
      exitCriteria: [],
      createdAtMs: 1_000,
      updatedAtMs: 2_000,
      items: [
        {
          id: 'item-1',
          title: 'Step 1',
          status: 'in_progress',
          blockedBy: [],
          ownerSessionId: 'sess-1',
          ownerDeviceId: '  dev-owner  ',
          reviewerSessionId: 'sess-2',
          reviewerDeviceId: '  dev-reviewer  ',
          artifactPaths: [],
          updatedAtMs: 2_000,
        },
        {
          id: 'item-2',
          title: 'Step 2 with empty device ids',
          status: 'ready',
          blockedBy: [],
          ownerDeviceId: '   ',
          reviewerDeviceId: 123,
          artifactPaths: [],
          updatedAtMs: 2_000,
        },
      ],
    });

    expect(normalized).not.toBeNull();
    expect(normalized?.originDeviceId?.length).toBe(120);
    expect(normalized?.originDeviceName).toBe('Mac-Studio');
    expect(normalized?.isRemote).toBe(true);
    expect(normalized?.isOfflineCached).toBe(true);
    expect(normalized?.cachedAtMs).toBe(12_345);
    expect(normalized?.items[0].ownerDeviceId).toBe('dev-owner');
    expect(normalized?.items[0].reviewerDeviceId).toBe('dev-reviewer');
    expect(normalized?.items[1].ownerDeviceId).toBeUndefined();
    expect(normalized?.items[1].reviewerDeviceId).toBeUndefined();

    // Invalid boolean/timestamp values are discarded
    const sanitizedInvalid = normalizeGoalRecord({
      id: 'goal-invalid-prov',
      title: 'Invalid provenance types',
      status: 'active',
      isRemote: 'yes',
      isOfflineCached: 1,
      cachedAtMs: -50,
      items: [],
    });
    expect(sanitizedInvalid?.isRemote).toBeUndefined();
    expect(sanitizedInvalid?.isOfflineCached).toBeUndefined();
    expect(sanitizedInvalid?.cachedAtMs).toBeUndefined();
  });

  it('namespaces remote workspace_tasks goals without colliding or double-prefixing and skips self remote', () => {
    const makeWorkspaceGoal = (id: string, title: string, updatedAtMs: number): GoalRecord => ({
      id,
      title,
      objective: title,
      source: 'workspace_tasks',
      status: 'active',
      exitCriteria: [],
      items: [],
      createdAtMs: 1_000,
      updatedAtMs,
    });

    const localConfig: GoalBoardConfigV1 = {
      version: 1,
      updatedAtMs: 2_000,
      goals: [makeWorkspaceGoal('ws:cindy', 'Local Cindy Workspace', 2_000)],
    };

    const merged = mergeCrossDeviceGoalBoards(
      {
        selfDeviceId: 'dev-local',
        selfDeviceName: 'Local-Win',
        config: localConfig,
      },
      [
        // Self remote must be skipped entirely
        {
          deviceId: 'dev-local',
          deviceName: 'Self-Echo',
          config: {
            version: 1,
            updatedAtMs: 99_999,
            goals: [makeWorkspaceGoal('ws:self-only', 'Should be skipped', 99_999)],
          },
        },
        // Remote A with colliding workspace ID + an already-prefixed workspace ID
        {
          deviceId: 'dev-a',
          deviceName: 'MacBook-A',
          config: {
            version: 1,
            updatedAtMs: 3_000,
            goals: [
              makeWorkspaceGoal('ws:cindy', 'MacBook-A Cindy Workspace', 3_000),
              makeWorkspaceGoal('dev-a::ws:already', 'Already Prefixed', 2_500),
            ],
          },
        },
        // Remote B with the same workspace folder ID
        {
          deviceId: 'dev-b',
          deviceName: 'Linux-B',
          config: {
            version: 1,
            updatedAtMs: 2_800,
            goals: [makeWorkspaceGoal('ws:cindy', 'Linux-B Cindy Workspace', 2_800)],
          },
        },
      ],
    );

    const ids = merged.goals.map((g) => g.id);
    expect(ids).toEqual(['dev-a::ws:cindy', 'dev-b::ws:cindy', 'dev-a::ws:already', 'ws:cindy']);
    expect(ids).not.toContain('dev-local::ws:self-only');
    expect(ids).not.toContain('ws:self-only');
    expect(merged.updatedAtMs).toBe(3_000);

    const localGoal = merged.goals.find((g) => g.id === 'ws:cindy');
    expect(localGoal?.originDeviceId).toBe('dev-local');
    expect(localGoal?.originDeviceName).toBe('Local-Win');
    expect(localGoal?.isRemote).toBe(false);

    const remoteAGoal = merged.goals.find((g) => g.id === 'dev-a::ws:cindy');
    expect(remoteAGoal?.originDeviceId).toBe('dev-a');
    expect(remoteAGoal?.originDeviceName).toBe('MacBook-A');
    expect(remoteAGoal?.isRemote).toBe(true);

    const alreadyPrefixed = merged.goals.find((g) => g.id === 'dev-a::ws:already');
    expect(alreadyPrefixed?.id).toBe('dev-a::ws:already');
  });

  it('deduplicates manual goals preferring local > live > cached > newer updatedAtMs and sorts by status rank', () => {
    const makeManualGoal = (
      id: string,
      title: string,
      status: GoalRecord['status'],
      updatedAtMs: number,
      extra?: Partial<GoalRecord>,
    ): GoalRecord => ({
      id,
      title,
      objective: title,
      source: 'manual',
      status,
      exitCriteria: [],
      items: [],
      createdAtMs: 1_000,
      updatedAtMs,
      ...extra,
    });

    const localConfig: GoalBoardConfigV1 = {
      version: 1,
      updatedAtMs: 1_000,
      goals: [
        makeManualGoal('g-shared-local', 'Local older wins', 'active', 1_000),
        makeManualGoal('g-archived', 'Archived local', 'archived', 9_000),
      ],
    };

    const merged = mergeCrossDeviceGoalBoards(
      {
        selfDeviceId: 'dev-local',
        selfDeviceName: 'Local-PC',
        config: localConfig,
      },
      [
        // Cached remote appears BEFORE live remote with newer updatedAtMs
        {
          deviceId: 'dev-peer-1',
          deviceName: 'Peer-1',
          isOfflineCached: true,
          cachedAtMs: 4_500,
          config: {
            version: 1,
            updatedAtMs: 8_000,
            goals: [
              makeManualGoal('g-shared-local', 'Remote newer loses to local', 'active', 8_000),
              makeManualGoal('g-live-vs-cached', 'Cached newer loses to live', 'paused', 8_000),
              makeManualGoal('g-cached-only', 'Cached paused goal', 'paused', 3_000),
              makeManualGoal('g-same-freshness', 'Older live candidate', 'completed', 2_000),
            ],
          },
        },
        {
          deviceId: 'dev-peer-2',
          deviceName: 'Peer-2',
          isOfflineCached: false,
          config: {
            version: 1,
            updatedAtMs: 6_000,
            goals: [
              makeManualGoal('g-live-vs-cached', 'Live older beats cached', 'paused', 2_000),
              makeManualGoal('g-same-freshness', 'Newer live wins', 'completed', 5_000),
              makeManualGoal('g-active-newer', 'Remote active newer', 'active', 6_000),
            ],
          },
        },
        {
          deviceId: 'dev-peer-3',
          deviceName: 'Peer-3',
          isOfflineCached: false,
          config: {
            version: 1,
            updatedAtMs: 4_000,
            goals: [
              makeManualGoal('g-same-freshness', 'Older live peer-3', 'completed', 4_000),
            ],
          },
        },
      ],
    );

    const byId = new Map(merged.goals.map((g) => [g.id, g]));

    // Local beats remote even when remote updatedAtMs is newer
    expect(byId.get('g-shared-local')?.title).toBe('Local older wins');
    expect(byId.get('g-shared-local')?.isRemote).toBe(false);

    // Live beats cached even when cached updatedAtMs is newer
    expect(byId.get('g-live-vs-cached')?.title).toBe('Live older beats cached');
    expect(byId.get('g-live-vs-cached')?.isOfflineCached).toBeUndefined();
    expect(byId.get('g-live-vs-cached')?.cachedAtMs).toBeUndefined();

    // Cached-only remote goal retains offline cache metadata
    expect(byId.get('g-cached-only')?.isRemote).toBe(true);
    expect(byId.get('g-cached-only')?.isOfflineCached).toBe(true);
    expect(byId.get('g-cached-only')?.cachedAtMs).toBe(4_500);

    // Equal freshness prefers newer updatedAtMs
    expect(byId.get('g-same-freshness')?.title).toBe('Newer live wins');
    expect(byId.get('g-same-freshness')?.originDeviceId).toBe('dev-peer-2');

    // Sorted by status rank (active < paused < completed < archived), then updatedAtMs desc
    expect(merged.goals.map((g) => g.id)).toEqual([
      'g-active-newer',    // active, 6000
      'g-shared-local',    // active, 1000
      'g-cached-only',     // paused, 3000
      'g-live-vs-cached',  // paused, 2000
      'g-same-freshness',  // completed, 5000
      'g-archived',        // archived, 9000
    ]);

    // Top-level updatedAtMs is max across all merged goals & inputs
    expect(merged.updatedAtMs).toBe(9_000);
  });

  it('stamps ownerDeviceId and reviewerDeviceId on remote goal items when sessionId lacks :: and deviceId is empty', () => {
    const remoteGoal: GoalRecord = {
      id: 'g-remote-items',
      title: 'Remote items test',
      objective: 'Verify deviceId stamping',
      source: 'manual',
      status: 'active',
      exitCriteria: [],
      createdAtMs: 1_000,
      updatedAtMs: 2_000,
      items: [
        {
          id: 'i-bare',
          title: 'Bare local session ids',
          status: 'in_progress',
          blockedBy: [],
          ownerSessionId: 'sess-owner',
          reviewerSessionId: 'sess-reviewer',
          artifactPaths: [],
          updatedAtMs: 2_000,
        },
        {
          id: 'i-qualified',
          title: 'Already cross-device session ids',
          status: 'in_review',
          blockedBy: [],
          ownerSessionId: 'dev-other::sess-owner',
          reviewerSessionId: 'dev-qa::sess-reviewer',
          artifactPaths: [],
          updatedAtMs: 2_000,
        },
        {
          id: 'i-explicit-device',
          title: 'Already has explicit device ids',
          status: 'in_progress',
          blockedBy: [],
          ownerSessionId: 'sess-owner',
          ownerDeviceId: 'dev-explicit-owner',
          reviewerSessionId: 'sess-reviewer',
          reviewerDeviceId: 'dev-explicit-rev',
          artifactPaths: [],
          updatedAtMs: 2_000,
        },
        {
          id: 'i-no-session',
          title: 'No session ids',
          status: 'ready',
          blockedBy: [],
          artifactPaths: [],
          updatedAtMs: 2_000,
        },
      ],
    };

    const merged = mergeCrossDeviceGoalBoards(
      {
        selfDeviceId: null,
        selfDeviceName: null,
        config: { version: 1, updatedAtMs: 0, goals: [] },
      },
      [
        {
          deviceId: 'dev-remote',
          deviceName: 'Remote-Node',
          config: { version: 1, updatedAtMs: 2_000, goals: [remoteGoal] },
        },
      ],
    );

    expect(merged.goals).toHaveLength(1);
    const itemsById = new Map(merged.goals[0].items.map((i) => [i.id, i]));

    // Bare sessionIds get stamped with originDeviceId
    expect(itemsById.get('i-bare')?.ownerDeviceId).toBe('dev-remote');
    expect(itemsById.get('i-bare')?.reviewerDeviceId).toBe('dev-remote');

    // Already namespaced sessionIds (containing ::) are left unstamped
    expect(itemsById.get('i-qualified')?.ownerDeviceId).toBeUndefined();
    expect(itemsById.get('i-qualified')?.reviewerDeviceId).toBeUndefined();

    // Explicit deviceIds are preserved
    expect(itemsById.get('i-explicit-device')?.ownerDeviceId).toBe('dev-explicit-owner');
    expect(itemsById.get('i-explicit-device')?.reviewerDeviceId).toBe('dev-explicit-rev');

    // Items without sessionIds do not get stamped
    expect(itemsById.get('i-no-session')?.ownerDeviceId).toBeUndefined();
    expect(itemsById.get('i-no-session')?.reviewerDeviceId).toBeUndefined();

    // Input goal was not mutated
    expect(remoteGoal.items[0].ownerDeviceId).toBeUndefined();
  });
});
