import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  root: '',
  mode: 'cloud' as 'cloud' | 'local' | 'signed-out',
  ownerId: 'owner-goal-1' as string | null,
  generation: 1,
  boundaryPending: false,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  send: vi.fn(),
  tapWindowBroadcast: vi.fn(),
  assertTrusted: vi.fn(),
  isDeviceLinkInvoke: false,
  invalidationListeners: new Set<() => void>(),
  homesDeviceId: 'dev-local' as string | null,
  authDeviceId: 'dev-auth-fallback' as string | null,
  deviceName: 'Local-Desktop',
}));

vi.mock('electron', () => ({
  app: { getPath: () => harness.root },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: harness.send } }],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      harness.handlers.set(channel, handler);
    },
  },
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () =>
    `${harness.mode}:${harness.ownerId ?? 'none'}:${harness.generation}`,
  getActiveAppSession: () => ({
    mode: harness.mode,
    dataOwnerId: harness.ownerId,
    generation: harness.generation,
  }),
  isAppSessionBoundaryPending: () => harness.boundaryPending,
  onAppSessionInvalidated: (cb: () => void) => {
    harness.invalidationListeners.add(cb);
    return () => {
      harness.invalidationListeners.delete(cb);
    };
  },
  ownerScopedUserDataPath: (...parts: string[]) =>
    path.join(harness.root, 'owners', harness.ownerId ?? 'signed-out', ...parts),
}));

vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({
    ownerScopeKey: `${harness.mode}:${harness.ownerId ?? 'none'}:${harness.generation}`,
    ownerStamp: { dataOwnerId: harness.ownerId, ownerGeneration: harness.generation },
  }),
  isDataOwnerBroadcastScopeCurrent: (scope: { ownerScopeKey?: string }) =>
    !harness.boundaryPending &&
    scope.ownerScopeKey === `${harness.mode}:${harness.ownerId ?? 'none'}:${harness.generation}`,
  tapWindowBroadcast: (...args: unknown[]) => harness.tapWindowBroadcast(...args),
}));

vi.mock('../../device-link/invoke-context.js', () => ({
  isDeviceLinkInvoke: () => harness.isDeviceLinkInvoke,
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: (...args: unknown[]) => harness.assertTrusted(...args),
}));

vi.mock('../../companion-cloud/homes.js', () => ({
  companionHomes: {
    snapshot: () => ({
      enabled: Boolean(harness.homesDeviceId),
      selfDeviceId: harness.homesDeviceId,
      actors: [],
      demotedBotIds: [],
    }),
  },
}));

vi.mock('../../authManager.js', () => ({
  getDeviceId: () => harness.authDeviceId ?? '',
}));

vi.mock('../../device-link/deviceName.js', () => ({
  deviceName: () => harness.deviceName,
}));

import {
  GOAL_BOARD_CHANGED_CHANNEL,
  deleteGoalRecord,
  emitGoalBoardSnapshotRefresh,
  readGoalBoard,
  readGoalBoardSnapshot,
  readLocalGoalBoardSnapshot,
  registerCrossDeviceGoalBoardReader,
  registerCrossDeviceGoalBoardWriter,
  registerGoalBoardIpc,
  resetGoalBoardStoreForTests,
  transitionGoalWorkItem,
  upsertGoalRecord,
  type CrossDeviceGoalBoardWriter,
  type GoalBoardSnapshot,
  type GoalUpsertInput,
} from '../goalBoardStore';
import type { GoalItemTransitionInput, GoalRecord } from '../../../shared/goalBoard';

describe('goalBoardStore', () => {
  beforeEach(() => {
    harness.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-goal-board-'));
    harness.mode = 'cloud';
    harness.ownerId = 'owner-goal-1';
    harness.generation = 1;
    harness.boundaryPending = false;
    harness.handlers.clear();
    harness.send.mockReset();
    harness.tapWindowBroadcast.mockReset();
    harness.assertTrusted.mockReset();
    harness.isDeviceLinkInvoke = false;
    harness.homesDeviceId = 'dev-local';
    harness.authDeviceId = 'dev-auth-fallback';
    harness.deviceName = 'Local-Desktop';
    resetGoalBoardStoreForTests();
  });

  afterEach(() => {
    resetGoalBoardStoreForTests();
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it('persists goals per owner, enforces gates on transition, broadcasts changes, and reloads external edits', async () => {
    const upserted = await upsertGoalRecord(
      {
        id: 'goal-m0',
        title: 'M0 测试目标',
        pmRole: 'M01',
        items: [
          { id: 'A', title: '定稿', status: 'ready', ownerRole: 'M01', reviewerRole: 'Q01' },
          { id: 'E', title: '出包', status: 'pending', blockedBy: ['A'], ownerRole: 'HB05', reviewerRole: 'Q01' },
        ],
      },
      10_000,
    );
    expect(upserted.goal.items[0].status).toBe('ready');
    expect(harness.send).toHaveBeenCalledWith(
      GOAL_BOARD_CHANGED_CHANNEL,
      expect.objectContaining({ ownerId: 'owner-goal-1' }),
      expect.objectContaining({ dataOwnerId: 'owner-goal-1' }),
    );

    const blocked = await transitionGoalWorkItem(
      { goalId: 'goal-m0', itemId: 'E', status: 'in_progress' },
      11_000,
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.errorCode).toBe('WAVE_GATE_BLOCKED');

    const passed = await transitionGoalWorkItem(
      { goalId: 'goal-m0', itemId: 'A', status: 'completed', verdict: 'PASS', evidenceSummary: '已验收' },
      12_000,
    );
    expect(passed.ok).toBe(true);
    if (passed.ok) {
      expect(passed.newlyUnlockedIds).toEqual(['E']);
      expect(passed.goal.items.find((i) => i.id === 'E')?.status).toBe('ready');
    }

    // IPC handlers round-trip
    registerGoalBoardIpc();
    const getHandler = harness.handlers.get('local-db:goal-board:get');
    expect(getHandler).toBeDefined();
    const ipcSnap = (await getHandler!({})) as { config: ReturnType<typeof readGoalBoard> };
    expect(ipcSnap.config.goals).toHaveLength(1);

    await deleteGoalRecord('goal-m0', 13_000);
    expect(readGoalBoard().goals).toHaveLength(0);
  });

  it('stamps local goals, separates readLocalGoalBoardSnapshot from cross-device reader merge, and exposes local-snapshot IPC', async () => {
    const upserted = await upsertGoalRecord(
      {
        id: 'goal-local-1',
        title: 'Local Goal',
        items: [{ id: 'L1', title: 'Local Step', status: 'ready' }],
      },
      20_000,
    );
    expect(upserted.goal.originDeviceId).toBe('dev-local');
    expect(upserted.goal.originDeviceName).toBe('Local-Desktop');
    expect(upserted.goal.isRemote).toBe(false);

    const remoteGoal: GoalRecord = {
      id: 'goal-remote-1',
      title: 'Remote Goal',
      objective: 'Run on peer',
      originDeviceId: 'dev-peer',
      originDeviceName: 'Peer-Laptop',
      isRemote: true,
      status: 'active',
      exitCriteria: [],
      items: [{ id: 'R1', title: 'Peer Step', status: 'ready', blockedBy: [], artifactPaths: [], updatedAtMs: 21_000 }],
      createdAtMs: 21_000,
      updatedAtMs: 21_000,
    };

    const readerSpy = vi.fn(async (local: GoalBoardSnapshot): Promise<GoalBoardSnapshot> => ({
      ownerId: local.ownerId,
      config: {
        version: 1,
        updatedAtMs: Math.max(local.config.updatedAtMs, remoteGoal.updatedAtMs),
        goals: [...local.config.goals, remoteGoal],
      },
    }));
    registerCrossDeviceGoalBoardReader(readerSpy);

    const localOnly = await readLocalGoalBoardSnapshot();
    expect(readerSpy).not.toHaveBeenCalled();
    expect(localOnly.config.goals.map((g) => g.id)).toEqual(['goal-local-1']);
    expect(localOnly.config.goals[0]).toMatchObject({
      originDeviceId: 'dev-local',
      originDeviceName: 'Local-Desktop',
      isRemote: false,
    });

    const merged = await readGoalBoardSnapshot();
    expect(readerSpy).toHaveBeenCalledTimes(1);
    expect(merged.config.goals.map((g) => g.id)).toEqual(['goal-local-1', 'goal-remote-1']);

    // emitGoalBoardSnapshotRefresh pushes merged snapshot to local windows without re-tapping tapWindowBroadcast
    harness.send.mockClear();
    harness.tapWindowBroadcast.mockClear();
    await emitGoalBoardSnapshotRefresh();
    expect(harness.send).toHaveBeenCalledTimes(1);
    expect(harness.send).toHaveBeenCalledWith(
      GOAL_BOARD_CHANGED_CHANNEL,
      expect.objectContaining({
        config: expect.objectContaining({
          goals: expect.arrayContaining([
            expect.objectContaining({ id: 'goal-local-1' }),
            expect.objectContaining({ id: 'goal-remote-1', isRemote: true }),
          ]),
        }),
      }),
      expect.objectContaining({ dataOwnerId: 'owner-goal-1' }),
    );
    expect(harness.tapWindowBroadcast).not.toHaveBeenCalled();

    // local-db:goal-board:local-snapshot IPC returns local-only goals and guards non-device-link callers
    registerGoalBoardIpc();
    const localSnapHandler = harness.handlers.get('local-db:goal-board:local-snapshot');
    expect(localSnapHandler).toBeDefined();
    readerSpy.mockClear();

    const ipcLocal = (await localSnapHandler!({ sender: 1 })) as GoalBoardSnapshot;
    expect(harness.assertTrusted).toHaveBeenCalledTimes(1);
    expect(readerSpy).not.toHaveBeenCalled();
    expect(ipcLocal.config.goals.map((g) => g.id)).toEqual(['goal-local-1']);

    harness.assertTrusted.mockClear();
    harness.isDeviceLinkInvoke = true;
    await localSnapHandler!({ sender: 2 });
    expect(harness.assertTrusted).not.toHaveBeenCalled();
    expect(readerSpy).not.toHaveBeenCalled();

    // Reader failure falls back cleanly to local snapshot
    registerCrossDeviceGoalBoardReader(async () => {
      throw new Error('peer mesh boom');
    });
    const fallback = await readGoalBoardSnapshot();
    expect(fallback.config.goals.map((g) => g.id)).toEqual(['goal-local-1']);
  });

  it('routes remote upsert, transitionItem, and remove through crossDeviceGoalBoardWriter and surfaces ORIGIN_DEVICE_OFFLINE', async () => {
    const remoteGoal: GoalRecord = {
      id: 'goal-remote-42',
      title: 'Peer Goal 42',
      objective: 'Peer Objective',
      originDeviceId: 'dev-remote',
      originDeviceName: 'Remote-Workstation',
      isRemote: true,
      status: 'active',
      exitCriteria: [],
      items: [
        { id: 'R1', title: 'Step 1', status: 'ready', blockedBy: [], artifactPaths: [], updatedAtMs: 30_000 },
      ],
      createdAtMs: 30_000,
      updatedAtMs: 30_000,
    };
    const remoteGoals = new Map<string, GoalRecord>([[remoteGoal.id, remoteGoal]]);

    registerCrossDeviceGoalBoardReader(async (local) => ({
      ownerId: local.ownerId,
      config: {
        version: 1,
        updatedAtMs: Math.max(local.config.updatedAtMs, 31_000),
        goals: [...local.config.goals, ...remoteGoals.values()],
      },
    }));

    const writer = {
      resolveOwnerDeviceId: vi.fn((goalId: string) => {
        if (goalId === 'goal-remote-42') return 'dev-remote';
        if (goalId === 'goal-offline-9') return 'dev-offline';
        return null;
      }),
      upsert: vi.fn(async (deviceId: string, input: GoalUpsertInput) => {
        const id = input.id ?? 'goal-remote-new';
        const saved: GoalRecord = {
          ...(remoteGoals.get(id) ?? remoteGoal),
          id,
          title: input.title,
          originDeviceId: deviceId,
          isRemote: true,
          updatedAtMs: 31_000,
        };
        remoteGoals.set(id, saved);
        return {
          config: { version: 1 as const, updatedAtMs: 31_000, goals: [...remoteGoals.values()] },
          goal: saved,
        };
      }),
      transitionItem: vi.fn(async (deviceId: string, input: { goalId: string } & GoalItemTransitionInput) => {
        if (deviceId === 'dev-offline') {
          throw new Error('EHOSTUNREACH');
        }
        const existing = remoteGoals.get(input.goalId)!;
        const updatedItem = { ...existing.items[0]!, status: input.status ?? 'in_progress', updatedAtMs: 32_000 };
        const updatedGoal = { ...existing, items: [updatedItem], updatedAtMs: 32_000 };
        remoteGoals.set(existing.id, updatedGoal);
        return {
          ok: true as const,
          config: { version: 1 as const, updatedAtMs: 32_000, goals: [...remoteGoals.values()] },
          goal: updatedGoal,
          item: updatedItem,
          newlyUnlockedIds: [],
        };
      }),
      remove: vi.fn(async (_deviceId: string, goalId: string) => {
        remoteGoals.delete(goalId);
        return { version: 1 as const, updatedAtMs: 33_000, goals: [...remoteGoals.values()] };
      }),
    } satisfies CrossDeviceGoalBoardWriter;
    registerCrossDeviceGoalBoardWriter(writer);

    // 1. Explicit targetDeviceId routes upsert remotely without creating a local copy
    harness.send.mockClear();
    harness.tapWindowBroadcast.mockClear();
    const createdRemote = await upsertGoalRecord({
      targetDeviceId: 'dev-remote',
      title: 'Created On Remote',
    });
    expect(writer.upsert).toHaveBeenCalledWith('dev-remote', {
      targetDeviceId: 'dev-remote',
      title: 'Created On Remote',
    });
    expect(createdRemote.goal.id).toBe('goal-remote-new');
    expect(readGoalBoard().goals).toHaveLength(0);
    expect(harness.send).toHaveBeenCalledTimes(1);
    expect(harness.tapWindowBroadcast).not.toHaveBeenCalled();

    // 2. Updating a non-local goal by ID resolves ownerDeviceId and routes remotely
    harness.send.mockClear();
    const updatedRemote = await upsertGoalRecord({
      id: 'goal-remote-42',
      title: 'Peer Goal 42 Revised',
    });
    expect(writer.resolveOwnerDeviceId).toHaveBeenCalledWith('goal-remote-42');
    expect(writer.upsert).toHaveBeenLastCalledWith('dev-remote', {
      id: 'goal-remote-42',
      title: 'Peer Goal 42 Revised',
    });
    expect(updatedRemote.goal.title).toBe('Peer Goal 42 Revised');
    expect(harness.send).toHaveBeenCalledTimes(1);
    expect(harness.tapWindowBroadcast).not.toHaveBeenCalled();

    // 3. Transitioning a remote goal forwards to writer and refreshes windows
    harness.send.mockClear();
    const transitioned = await transitionGoalWorkItem({
      goalId: 'goal-remote-42',
      itemId: 'R1',
      status: 'in_progress',
    });
    expect(transitioned.ok).toBe(true);
    expect(writer.transitionItem).toHaveBeenCalledWith('dev-remote', {
      goalId: 'goal-remote-42',
      itemId: 'R1',
      status: 'in_progress',
    });
    expect(harness.send).toHaveBeenCalledTimes(1);
    expect(harness.tapWindowBroadcast).not.toHaveBeenCalled();

    // 4. Unreachable peer returns ORIGIN_DEVICE_OFFLINE cleanly without broadcasting
    harness.send.mockClear();
    const offlineRes = await transitionGoalWorkItem({
      goalId: 'goal-offline-9',
      itemId: 'X1',
      status: 'in_progress',
    });
    expect(offlineRes.ok).toBe(false);
    if (!offlineRes.ok) {
      expect(offlineRes.errorCode).toBe('ORIGIN_DEVICE_OFFLINE');
    }
    expect(harness.send).not.toHaveBeenCalled();

    // 5. IPC upsert returns merged config to local renderer, but local-only config to device-link callers
    registerGoalBoardIpc();
    const upsertIpc = harness.handlers.get('local-db:goal-board:upsert')!;
    const localRendererRes = (await upsertIpc({}, {
      id: 'goal-local-ipc',
      title: 'Local Via IPC',
    })) as { config: ReturnType<typeof readGoalBoard> };
    expect(localRendererRes.config.goals.map((g) => g.id)).toContain('goal-local-ipc');
    expect(localRendererRes.config.goals.map((g) => g.id)).toContain('goal-remote-42');

    // Device-link invoke never forwards to crossDeviceGoalBoardWriter and returns local-only config
    harness.isDeviceLinkInvoke = true;
    writer.upsert.mockClear();
    const deviceLinkRes = (await upsertIpc({}, {
      id: 'goal-local-ipc',
      title: 'Local Updated By Peer',
    })) as { config: ReturnType<typeof readGoalBoard> };
    expect(writer.upsert).not.toHaveBeenCalled();
    expect(deviceLinkRes.config.goals.map((g) => g.id)).toEqual(['goal-local-ipc']);
    harness.isDeviceLinkInvoke = false;
    // Let the non-blocking background refresh triggered by the local device-link upsert settle.
    await new Promise((r) => setTimeout(r, 0));

    // 6. Removing a remote goal routes to writer.remove and refreshes windows
    harness.send.mockClear();
    harness.tapWindowBroadcast.mockClear();
    await deleteGoalRecord('goal-remote-42');
    expect(writer.remove).toHaveBeenCalledWith('dev-remote', 'goal-remote-42');
    expect(harness.send).toHaveBeenCalledTimes(1);
    expect(harness.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('does not block local mutations on slow crossDeviceGoalBoardReader and drops stale-owner async refreshes', async () => {
    const pendingReaders: Array<() => void> = [];
    const readerSpy = vi.fn(
      (local: GoalBoardSnapshot) =>
        new Promise<GoalBoardSnapshot>((resolve) => {
          pendingReaders.push(() => resolve(local));
        }),
    );
    registerCrossDeviceGoalBoardReader(readerSpy);

    // 1. upsertGoalRecord returns immediately without awaiting crossDeviceGoalBoardReader
    harness.send.mockClear();
    harness.tapWindowBroadcast.mockClear();
    const saved = await upsertGoalRecord(
      {
        id: 'goal-nonblocking-1',
        title: 'Fast Local Commit',
        items: [{ id: 'A', title: 'Step A', status: 'ready' }],
      },
      40_000,
    );
    expect(saved.goal.id).toBe('goal-nonblocking-1');
    // Device-link tap fired synchronously while scope was current
    expect(harness.tapWindowBroadcast).toHaveBeenCalledTimes(1);
    expect(harness.tapWindowBroadcast).toHaveBeenCalledWith(
      GOAL_BOARD_CHANGED_CHANNEL,
      expect.objectContaining({ ownerId: 'owner-goal-1' }),
      expect.objectContaining({ dataOwnerId: 'owner-goal-1', ownerGeneration: 1 }),
    );
    // Local BrowserWindow refresh is still waiting on the slow reader
    expect(harness.send).not.toHaveBeenCalled();

    // Flush microtasks so readLocalGoalBoardSnapshot() inside emitGoalBoardSnapshotRefresh() reaches readerSpy
    await new Promise((r) => setTimeout(r, 10));
    expect(readerSpy).toHaveBeenCalledTimes(1);
    expect(pendingReaders).toHaveLength(1);
    pendingReaders.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    expect(harness.send).toHaveBeenCalledTimes(1);

    // 2. transitionGoalWorkItem returns immediately before reader resolves, and account switch suppresses stale broadcast
    harness.send.mockClear();
    harness.tapWindowBroadcast.mockClear();
    const transitioned = await transitionGoalWorkItem(
      { goalId: 'goal-nonblocking-1', itemId: 'A', status: 'in_progress' },
      41_000,
    );
    expect(transitioned.ok).toBe(true);
    expect(harness.tapWindowBroadcast).toHaveBeenCalledTimes(1);
    expect(harness.send).not.toHaveBeenCalled();

    await new Promise((r) => setTimeout(r, 10));
    expect(pendingReaders).toHaveLength(1);

    // Simulate an account switch while the cross-device reader is still in flight
    harness.ownerId = 'owner-goal-2';
    harness.generation = 2;
    pendingReaders.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    // Stale owner-goal-1 broadcast MUST NOT be sent to windows under owner-goal-2
    expect(harness.send).not.toHaveBeenCalled();

    // 3. deleteGoalRecord also returns immediately without blocking on reader
    harness.ownerId = 'owner-goal-1';
    harness.generation = 1;
    harness.send.mockClear();
    harness.tapWindowBroadcast.mockClear();
    const afterDelete = await deleteGoalRecord('goal-nonblocking-1', 42_000);
    expect(afterDelete.goals).toHaveLength(0);
    expect(harness.tapWindowBroadcast).toHaveBeenCalledTimes(1);
    expect(harness.send).not.toHaveBeenCalled();

    await new Promise((r) => setTimeout(r, 10));
    expect(pendingReaders).toHaveLength(1);
    pendingReaders.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    expect(harness.send).toHaveBeenCalledTimes(1);
  });
});
