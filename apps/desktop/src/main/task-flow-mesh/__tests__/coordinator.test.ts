import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COMPANION_LIVE_CHANNEL, COMPANION_LIVE_VERSION } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createEmptyGoalBoardConfig,
  type GoalBoardConfigV1,
  type GoalRecord,
} from '../../../shared/goalBoard.js';
import type { TaskFlowSnapshot } from '../../../shared/taskFlowGraph.js';
import { LOCAL_DATA_OWNER_ID } from '../../appSessionState.js';
import type { GoalBoardSnapshot } from '../../maker-ipc/goalBoardStore.js';
import type { PluginCompanionRemoteDeps } from '../../maker-ipc/pluginCompanionHost.js';
import {
  GOAL_BOARD_LOCAL_SNAPSHOT_CHANNEL,
  GOAL_BOARD_REMOVE_CHANNEL,
  GOAL_BOARD_TRANSITION_ITEM_CHANNEL,
  GOAL_BOARD_UPSERT_CHANNEL,
  TASK_FLOW_LOCAL_SNAPSHOT_CHANNEL,
  createCrossDeviceTaskFlowCoordinator,
} from '../coordinator.js';
import { createTaskFlowPeerCache } from '../peerCache.js';
import type { TailscaleTaskFlowMesh } from '../tailscaleMeshService.js';
import { encodeTaskFlowWireSnapshot } from '../wireCodec.js';

function makeTaskFlow(
  deviceId: string,
  deviceName: string,
  sessionId: string,
  title: string,
  updatedAtMs = 1_700_000_010_000,
): TaskFlowSnapshot {
  return {
    nodes: [
      {
        id: `session:${deviceId}:${sessionId}`,
        kind: 'session',
        title,
        status: 'running',
        deviceId,
        deviceName,
        sessionId,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs,
      },
    ],
    edges: [],
    selfDeviceId: deviceId,
    selfDeviceName: deviceName,
    observedAt: updatedAtMs,
    hiddenScheduledCount: 0,
  };
}

function makeGoal(
  id: string,
  title: string,
  originDeviceId: string,
  originDeviceName: string,
  updatedAtMs = 1_700_000_020_000,
): GoalRecord {
  return {
    id,
    title,
    objective: `Objective for ${title}`,
    originDeviceId,
    originDeviceName,
    isRemote: false,
    status: 'active',
    exitCriteria: [],
    items: [
      {
        id: 'I1',
        title: 'Task 1',
        status: 'ready',
        blockedBy: [],
        artifactPaths: [],
        updatedAtMs,
      },
    ],
    createdAtMs: 1_700_000_000_000,
    updatedAtMs,
  };
}

function makeGoalConfig(goals: GoalRecord[], updatedAtMs = 1_700_000_020_000): GoalBoardConfigV1 {
  return {
    version: 1,
    updatedAtMs,
    goals,
  };
}

function createMockTailscaleMesh(
  overrides: Partial<TailscaleTaskFlowMesh> = {},
): TailscaleTaskFlowMesh {
  return {
    start: vi.fn(async () => true),
    ensureListening: vi.fn(async () => true),
    stop: vi.fn(async () => undefined),
    isListening: vi.fn(() => true),
    getListeningAddress: vi.fn(() => ({ host: '100.64.0.1', port: 47831 })),
    getKnownPeers: vi.fn(() => []),
    hasHealthyPeer: vi.fn(() => false),
    discoverCindyPeers: vi.fn(async () => []),
    fetchRemoteTaskFlows: vi.fn(async () => []),
    fetchRemoteGoalBoards: vi.fn(async () => []),
    writeRemoteGoal: vi.fn(async () => {
      throw Object.assign(new Error('unreachable'), { code: 'TAILSCALE_PEER_UNREACHABLE' });
    }) as TailscaleTaskFlowMesh['writeRemoteGoal'],
    clearPeerCaches: vi.fn(),
    ...overrides,
  };
}

describe('cross-device task-flow coordinator', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-coordinator-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('deduplicates Task Flow peers preferring Tailscale over device-link, supports legacy COMPANION_LIVE_CHANNEL fallback, and merges offline peer cache', async () => {
    const now = 1_700_000_100_000;
    const cachePath = path.join(tempDir, 'peers.v1.json');
    const peerCache = createTaskFlowPeerCache({
      filePath: () => cachePath,
      nowMs: () => now,
    });

    // Pre-seed offline Peer D in persistent peerCache
    peerCache.putTaskFlowPeer({
      deviceId: 'dev-offline',
      deviceName: 'Offline Linux',
      cachedAtMs: now - 30_000,
      tailscaleIp: '100.64.0.99',
      snapshot: makeTaskFlow('dev-offline', 'Offline Linux', 's-off', 'Cached GPU Job'),
    });

    const peerATailscaleSnap = makeTaskFlow('dev-a', 'Mac Studio', 's-a', 'Tailscale Fast Task');
    const peerBWireEnvelope = await encodeTaskFlowWireSnapshot(
      makeTaskFlow('dev-b', 'Windows Lab', 's-b', 'DeviceLink Wire Task'),
    );
    const peerCLegacySnap = makeTaskFlow('dev-c', 'Old MacBook', 's-c', 'Legacy Companion Task');

    const tailscaleMesh = createMockTailscaleMesh({
      fetchRemoteTaskFlows: vi.fn(async () => [
        {
          deviceId: 'dev-a',
          deviceName: 'Mac Studio',
          tailscaleIp: '100.64.0.10',
          snapshot: peerATailscaleSnap,
        },
      ]),
    });

    const invokeMock = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (deviceId === 'dev-b' && channel === TASK_FLOW_LOCAL_SNAPSHOT_CHANNEL) {
        return peerBWireEnvelope;
      }
      if (deviceId === 'dev-c' && channel === TASK_FLOW_LOCAL_SNAPSHOT_CHANNEL) {
        throw Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
      }
      if (deviceId === 'dev-c' && channel === COMPANION_LIVE_CHANNEL) {
        expect(args[0]).toMatchObject({
          version: COMPANION_LIVE_VERSION,
          kind: 'list',
        });
        return {
          version: COMPANION_LIVE_VERSION,
          companions: [],
          sessions: {},
          conversations: {},
          taskFlow: peerCLegacySnap,
        };
      }
      throw new Error(`Unexpected device-link invoke: ${deviceId} ${channel}`);
    });

    const remote: PluginCompanionRemoteDeps = {
      devices: vi.fn(async () => [
        // dev-a is online on device-link too, but MUST be skipped because Tailscale already answered!
        { deviceId: 'dev-a', name: 'Mac Studio', online: true, reachable: true },
        { deviceId: 'dev-b', name: 'Windows Lab', online: true, reachable: true },
        { deviceId: 'dev-c', name: 'Old MacBook', online: true, reachable: true },
        { deviceId: 'dev-offline', name: 'Offline Linux', online: false, reachable: false },
      ]),
      invoke: invokeMock,
    };

    const coordinator = createCrossDeviceTaskFlowCoordinator({
      getOwnerId: () => 'owner-1',
      getSelfDeviceId: () => 'dev-self',
      getSelfDeviceName: () => 'My Desktop',
      collectLocalTaskFlow: async () =>
        makeTaskFlow('dev-self', 'My Desktop', 's-local', 'Local Work'),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      remote,
      peerCache,
      tailscaleMesh,
      nowMs: () => now,
    });

    const local = makeTaskFlow('dev-self', 'My Desktop', 's-local', 'Local Work');
    const merged = await coordinator.mergeTaskFlow(local, { includeScheduled: false });

    // dev-a was NEVER invoked over device-link (deduped in favor of Tailscale)
    expect(invokeMock.mock.calls.some(([devId]) => devId === 'dev-a')).toBe(false);
    // dev-b used local-snapshot wire envelope
    expect(invokeMock).toHaveBeenCalledWith(
      'dev-b',
      TASK_FLOW_LOCAL_SNAPSHOT_CHANNEL,
      [{ includeScheduled: false, includeRemote: false }],
    );
    // dev-c fell back to COMPANION_LIVE_CHANNEL after CHANNEL_NOT_ALLOWED
    expect(invokeMock).toHaveBeenCalledWith(
      'dev-c',
      COMPANION_LIVE_CHANNEL,
      [{ version: COMPANION_LIVE_VERSION, kind: 'list' }],
    );

    const titlesById = new Map(merged.nodes.map((n) => [n.id, n]));
    expect(titlesById.get('session:dev-self:s-local')?.isOfflineCached).toBeUndefined();
    expect(titlesById.get('session:dev-a:s-a')?.title).toBe('Tailscale Fast Task');
    expect(titlesById.get('session:dev-a:s-a')?.isOfflineCached).toBeUndefined();
    expect(titlesById.get('session:dev-b:s-b')?.title).toBe('DeviceLink Wire Task');
    expect(titlesById.get('session:dev-c:s-c')?.title).toBe('Legacy Companion Task');
    expect(titlesById.get('session:dev-offline:s-off')?.isOfflineCached).toBe(true);

    // Peer statuses accurately record transport, online state, tailscaleIp, and cachedAtMs
    expect(merged.peers).toEqual(
      expect.arrayContaining([
        {
          deviceId: 'dev-a',
          deviceName: 'Mac Studio',
          transport: 'tailscale',
          online: true,
          tailscaleIp: '100.64.0.10',
        },
        {
          deviceId: 'dev-b',
          deviceName: 'Windows Lab',
          transport: 'device-link',
          online: true,
        },
        {
          deviceId: 'dev-c',
          deviceName: 'Old MacBook',
          transport: 'device-link',
          online: true,
        },
        {
          deviceId: 'dev-offline',
          deviceName: 'Offline Linux',
          transport: 'cache',
          online: false,
          cachedAtMs: now - 30_000,
          tailscaleIp: '100.64.0.99',
        },
      ]),
    );

    // Persistent cache was updated with live peers
    expect(peerCache.getTaskFlowPeers('dev-self').map((p) => p.deviceId).sort()).toEqual([
      'dev-a',
      'dev-b',
      'dev-c',
      'dev-offline',
    ]);
  });

  it('merges Goal Boards across Tailscale, device-link (ignoring CHANNEL_NOT_ALLOWED), and offline cache', async () => {
    const now = 1_700_000_200_000;
    const peerCache = createTaskFlowPeerCache({
      filePath: () => path.join(tempDir, 'gb-peers.v1.json'),
      nowMs: () => now,
    });

    peerCache.putGoalBoardPeer({
      deviceId: 'dev-cached',
      deviceName: 'Sleepy Laptop',
      cachedAtMs: now - 60_000,
      config: makeGoalConfig([makeGoal('goal-cached', 'Cached Milestone', 'dev-cached', 'Sleepy Laptop')]),
    });

    const tsGoal = makeGoal('goal-ts', 'Tailscale Milestone', 'dev-ts', 'Mac Studio');
    const dlGoal = makeGoal('goal-dl', 'DeviceLink Milestone', 'dev-dl', 'Windows Box');

    const tailscaleMesh = createMockTailscaleMesh({
      fetchRemoteGoalBoards: vi.fn(async () => [
        {
          deviceId: 'dev-ts',
          deviceName: 'Mac Studio',
          tailscaleIp: '100.64.1.1',
          config: makeGoalConfig([tsGoal]),
        },
      ]),
    });

    const invokeMock = vi.fn(async (deviceId: string, channel: string) => {
      if (deviceId === 'dev-dl' && channel === GOAL_BOARD_LOCAL_SNAPSHOT_CHANNEL) {
        return { ownerId: 'owner-1', config: makeGoalConfig([dlGoal]) };
      }
      if (deviceId === 'dev-old' && channel === GOAL_BOARD_LOCAL_SNAPSHOT_CHANNEL) {
        throw Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
      }
      throw new Error(`Unexpected invoke: ${deviceId} ${channel}`);
    });

    const coordinator = createCrossDeviceTaskFlowCoordinator({
      getOwnerId: () => 'owner-1',
      getSelfDeviceId: () => 'dev-self',
      getSelfDeviceName: () => 'Local Box',
      collectLocalTaskFlow: async () => makeTaskFlow('dev-self', 'Local Box', 's0', 'Local'),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      remote: {
        devices: vi.fn(async () => [
          { deviceId: 'dev-ts', name: 'Mac Studio', online: true, reachable: true },
          { deviceId: 'dev-dl', name: 'Windows Box', online: true, reachable: true },
          { deviceId: 'dev-old', name: 'Old Peer', online: true, reachable: true },
        ]),
        invoke: invokeMock,
      },
      peerCache,
      tailscaleMesh,
      nowMs: () => now,
    });

    const localSnap: GoalBoardSnapshot = {
      ownerId: 'owner-1',
      config: makeGoalConfig([makeGoal('goal-local', 'Local Milestone', 'dev-self', 'Local Box')]),
    };

    const merged = await coordinator.mergeGoalBoard(localSnap);
    expect(invokeMock.mock.calls.some(([devId]) => devId === 'dev-ts')).toBe(false);

    const byId = new Map(merged.config.goals.map((g) => [g.id, g]));
    expect(byId.get('goal-local')?.isRemote).toBe(false);
    expect(byId.get('goal-ts')?.isRemote).toBe(true);
    expect(byId.get('goal-ts')?.isOfflineCached).toBeUndefined();
    expect(byId.get('goal-dl')?.isRemote).toBe(true);
    expect(byId.get('goal-cached')?.isRemote).toBe(true);
    expect(byId.get('goal-cached')?.isOfflineCached).toBe(true);
    expect(byId.get('goal-cached')?.cachedAtMs).toBe(now - 60_000);
  });

  it('routes Single-Writer-per-Goal mutations via Tailscale first, device-link fallback, then ORIGIN_DEVICE_OFFLINE, and refreshes peerCache', async () => {
    const now = 1_700_000_300_000;
    const peerCache = createTaskFlowPeerCache({
      filePath: () => path.join(tempDir, 'writer-peers.v1.json'),
      nowMs: () => now,
    });

    const tsInitialGoal = makeGoal('goal-on-ts', 'TS Goal', 'dev-ts', 'Mac Studio');
    const dlInitialGoal = makeGoal('goal-on-dl', 'DL Goal', 'dev-dl', 'Win Lab');
    const offlineGoal = makeGoal('goal-on-off', 'Offline Goal', 'dev-off', 'Offline Box');

    peerCache.putGoalBoardPeer({
      deviceId: 'dev-ts',
      deviceName: 'Mac Studio',
      cachedAtMs: now,
      tailscaleIp: '100.64.2.1',
      config: makeGoalConfig([tsInitialGoal]),
    });
    peerCache.putGoalBoardPeer({
      deviceId: 'dev-dl',
      deviceName: 'Win Lab',
      cachedAtMs: now,
      config: makeGoalConfig([dlInitialGoal]),
    });
    peerCache.putGoalBoardPeer({
      deviceId: 'dev-off',
      deviceName: 'Offline Box',
      cachedAtMs: now,
      config: makeGoalConfig([offlineGoal]),
    });

    const tsUpdatedGoal: GoalRecord = {
      ...tsInitialGoal,
      title: 'TS Goal Updated',
      isRemote: true,
      updatedAtMs: now + 1_000,
    };
    const writeRemoteGoalMock = vi.fn(async (deviceId: string, action: string, payload: unknown) => {
      if (deviceId === 'dev-ts' && action === 'upsert') {
        return {
          config: makeGoalConfig([tsUpdatedGoal], now + 1_000),
          goal: tsUpdatedGoal,
        };
      }
      if (deviceId === 'dev-ts' && action === 'transition') {
        const req = payload as { itemId: string };
        if (req.itemId === 'LOCKED') {
          return {
            ok: false as const,
            errorCode: 'WAVE_GATE_BLOCKED' as const,
            message: 'Wave blocked on origin',
          };
        }
      }
      throw Object.assign(new Error('TAILSCALE_PEER_UNREACHABLE'), {
        code: 'TAILSCALE_PEER_UNREACHABLE',
      });
    });

    const tailscaleMesh = createMockTailscaleMesh({
      hasHealthyPeer: vi.fn((deviceId: string) => deviceId === 'dev-ts'),
      getKnownPeers: vi.fn(() => [
        {
          deviceId: 'dev-ts',
          deviceName: 'Mac Studio',
          ip: '100.64.2.1',
          port: 47831,
          lastSeenAt: now,
        },
      ]),
      writeRemoteGoal: writeRemoteGoalMock as unknown as TailscaleTaskFlowMesh['writeRemoteGoal'],
    });

    const dlTransitionedGoal: GoalRecord = {
      ...dlInitialGoal,
      items: [{ ...dlInitialGoal.items[0]!, status: 'in_progress', updatedAtMs: now + 2_000 }],
      updatedAtMs: now + 2_000,
    };

    const remoteWriteMock = vi.fn(async (deviceId: string, channel: string, _args: unknown[]) => {
      if (deviceId === 'dev-dl' && channel === GOAL_BOARD_TRANSITION_ITEM_CHANNEL) {
        return {
          ok: true,
          ownerId: 'owner-1',
          config: makeGoalConfig([dlTransitionedGoal], now + 2_000),
          goal: dlTransitionedGoal,
          item: dlTransitionedGoal.items[0],
          newlyUnlockedIds: [],
        };
      }
      if (deviceId === 'dev-dl' && channel === GOAL_BOARD_UPSERT_CHANNEL) {
        return {
          ownerId: 'owner-1',
          config: makeGoalConfig([dlTransitionedGoal], now + 2_500),
          goal: dlTransitionedGoal,
        };
      }
      if (deviceId === 'dev-dl' && channel === GOAL_BOARD_REMOVE_CHANNEL) {
        return {
          ownerId: 'owner-1',
          config: makeGoalConfig([], now + 3_000),
        };
      }
      throw Object.assign(new Error('DEVICE_OFFLINE'), { code: 'DEVICE_OFFLINE' });
    });

    const invalidationListeners = new Set<() => void>();
    const coordinator = createCrossDeviceTaskFlowCoordinator({
      getOwnerId: () => 'owner-1',
      getSelfDeviceId: () => 'dev-self',
      getSelfDeviceName: () => 'Self',
      collectLocalTaskFlow: async () => makeTaskFlow('dev-self', 'Self', 's0', 'Self'),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      remote: {
        devices: vi.fn(async () => []),
        invoke: vi.fn(async () => null),
        write: remoteWriteMock,
      },
      peerCache,
      tailscaleMesh,
      onSessionInvalidated: (cb) => {
        invalidationListeners.add(cb);
        return () => invalidationListeners.delete(cb);
      },
      nowMs: () => now,
    });

    await coordinator.start();

    const writer = coordinator.goalBoardWriter;
    expect(await writer.resolveOwnerDeviceId('goal-on-ts')).toBe('dev-ts');
    expect(await writer.resolveOwnerDeviceId('goal-on-dl')).toBe('dev-dl');
    expect(await writer.resolveOwnerDeviceId('goal-on-off')).toBe('dev-off');

    // 1. Tailscale write succeeds without hitting device-link and updates peerCache immediately
    const tsSaved = await writer.upsert('dev-ts', {
      id: 'goal-on-ts',
      title: 'TS Goal Updated',
    });
    expect(tsSaved.goal.title).toBe('TS Goal Updated');
    expect(writeRemoteGoalMock).toHaveBeenCalledWith(
      'dev-ts',
      'upsert',
      expect.objectContaining({ id: 'goal-on-ts', title: 'TS Goal Updated' }),
    );
    expect(remoteWriteMock).not.toHaveBeenCalled();
    expect(
      peerCache
        .getGoalBoardPeers()
        .find((p) => p.deviceId === 'dev-ts')
        ?.config.goals.find((g) => g.id === 'goal-on-ts')?.title,
    ).toBe('TS Goal Updated');

    // 2. Authoritative WAVE_GATE_BLOCKED over Tailscale does NOT fall back to device-link
    const waveBlocked = await writer.transitionItem('dev-ts', {
      goalId: 'goal-on-ts',
      itemId: 'LOCKED',
      status: 'in_progress',
    });
    expect(waveBlocked).toEqual({
      ok: false,
      errorCode: 'WAVE_GATE_BLOCKED',
      message: 'Wave blocked on origin',
    });
    expect(remoteWriteMock).not.toHaveBeenCalled();

    // 3. Peer only on device-link falls back to remote.write and refreshes peerCache
    const dlRes = await writer.transitionItem('dev-dl', {
      goalId: 'goal-on-dl',
      itemId: 'I1',
      status: 'in_progress',
    });
    expect(dlRes.ok).toBe(true);
    expect(remoteWriteMock).toHaveBeenCalledWith(
      'dev-dl',
      GOAL_BOARD_TRANSITION_ITEM_CHANNEL,
      [{ goalId: 'goal-on-dl', itemId: 'I1', status: 'in_progress' }],
      expect.any(Function),
    );
    expect(
      peerCache
        .getGoalBoardPeers()
        .find((p) => p.deviceId === 'dev-dl')
        ?.config.goals[0]?.items[0]?.status,
    ).toBe('in_progress');

    // Remove via device-link clears goal from peerCache
    const afterDlRemove = await writer.remove('dev-dl', 'goal-on-dl');
    expect(afterDlRemove.goals).toEqual([]);
    expect(peerCache.findRemoteGoalOwner('goal-on-dl')).toBeNull();

    // 4. Unreachable on both transports -> ORIGIN_DEVICE_OFFLINE
    const offlineTransition = await writer.transitionItem('dev-off', {
      goalId: 'goal-on-off',
      itemId: 'I1',
      status: 'in_progress',
    });
    expect(offlineTransition.ok).toBe(false);
    if (!offlineTransition.ok) {
      expect(offlineTransition.errorCode).toBe('ORIGIN_DEVICE_OFFLINE');
    }

    await expect(
      writer.upsert('dev-off', { id: 'goal-on-off', title: 'Should Fail' }),
    ).rejects.toThrow('ORIGIN_DEVICE_OFFLINE: 目标所在电脑当前离线，暂无法写入');

    await expect(writer.remove('dev-off', 'goal-on-off')).rejects.toThrow(
      'ORIGIN_DEVICE_OFFLINE: 目标所在电脑当前离线，暂无法写入',
    );

    // 5. Session invalidation clears caches & closes listener, and stop cleans up
    for (const listener of invalidationListeners) listener();
    expect(tailscaleMesh.clearPeerCaches).toHaveBeenCalledTimes(1);
    expect(tailscaleMesh.stop).toHaveBeenCalledTimes(1);

    await coordinator.stop();
    expect(tailscaleMesh.stop).toHaveBeenCalledTimes(2);
    expect(invalidationListeners.size).toBe(0);
  });

  it('refreshes remote goal boards when resolving an unknown goal owner on stale cache and blocks inbound re-forwarding loops', async () => {
    let now = 1_700_000_500_000;
    const peerCache = createTaskFlowPeerCache({
      filePath: () => path.join(tempDir, 'stale-owner.v1.json'),
      nowMs: () => now,
    });

    const lateGoal = makeGoal('goal-discovered-late', 'Late Goal', 'dev-peer', 'Peer Mac');
    const fetchRemoteGoalBoards = vi.fn(async () => [
      {
        deviceId: 'dev-peer',
        deviceName: 'Peer Mac',
        tailscaleIp: '100.64.9.9',
        config: makeGoalConfig([lateGoal]),
      },
    ]);

    const tailscaleMesh = createMockTailscaleMesh({
      fetchRemoteGoalBoards,
    });

    const coordinator = createCrossDeviceTaskFlowCoordinator({
      getOwnerId: () => 'owner-1',
      getSelfDeviceId: () => 'dev-self',
      getSelfDeviceName: () => 'Self',
      collectLocalTaskFlow: async () => makeTaskFlow('dev-self', 'Self', 's0', 'Self'),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      peerCache,
      tailscaleMesh,
      nowMs: () => now,
    });

    // Unknown goal triggers one quick refresh because lastGoalBoardRefreshAtMs === 0
    const owner = await coordinator.goalBoardWriter.resolveOwnerDeviceId('goal-discovered-late');
    expect(owner).toBe('dev-peer');
    expect(fetchRemoteGoalBoards).toHaveBeenCalledTimes(1);

    // Unknown goal immediately after refresh does NOT trigger a redundant fetch within 10s
    now += 2_000;
    expect(await coordinator.goalBoardWriter.resolveOwnerDeviceId('goal-truly-missing')).toBeNull();
    expect(fetchRemoteGoalBoards).toHaveBeenCalledTimes(1);
  });

  it('rejects LOCAL_DATA_OWNER_ID (local-v1) and local mode without starting mesh or fetching peers', async () => {
    const tailscaleMesh = createMockTailscaleMesh({ isListening: vi.fn(() => false) });
    const devicesSpy = vi.fn(async () => [
      { deviceId: 'dev-peer', name: 'Peer', online: true, reachable: true },
    ]);
    let owner: string | null = LOCAL_DATA_OWNER_ID;

    const coordinator = createCrossDeviceTaskFlowCoordinator({
      getOwnerId: () => owner,
      getSelfDeviceId: () => 'dev-self',
      getSelfDeviceName: () => 'Self',
      collectLocalTaskFlow: async () => makeTaskFlow('dev-self', 'Self', 's0', 'Local'),
      readLocalGoalBoard: async () => ({
        ownerId: owner,
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      remote: {
        devices: devicesSpy,
        invoke: vi.fn(async () => null),
      },
      tailscaleMesh,
    });

    await coordinator.start();
    expect(tailscaleMesh.start).not.toHaveBeenCalled();

    const localFlow = makeTaskFlow('dev-self', 'Self', 's0', 'Local');
    const localBoard: GoalBoardSnapshot = {
      ownerId: LOCAL_DATA_OWNER_ID,
      config: createEmptyGoalBoardConfig(),
    };
    expect(await coordinator.mergeTaskFlow(localFlow)).toBe(localFlow);
    expect(await coordinator.mergeGoalBoard(localBoard)).toBe(localBoard);
    expect(await coordinator.goalBoardWriter.resolveOwnerDeviceId('goal-any')).toBeNull();
    expect(tailscaleMesh.fetchRemoteTaskFlows).not.toHaveBeenCalled();
    expect(tailscaleMesh.fetchRemoteGoalBoards).not.toHaveBeenCalled();
    expect(devicesSpy).not.toHaveBeenCalled();

    owner = 'local';
    expect(await coordinator.mergeTaskFlow(localFlow)).toBe(localFlow);
    expect(await coordinator.mergeGoalBoard(localBoard)).toBe(localBoard);
  });

  it('prevents cross-owner cache poisoning, stale in-flight join, and leaked listeners across account switches', async () => {
    const now = 1_700_000_600_000;
    let activeOwner: string | null = 'owner-A';
    const invalidationListeners = new Set<() => void>();

    const peerCache = createTaskFlowPeerCache({
      filePath: () => path.join(tempDir, `${activeOwner ?? 'signed-out'}-peers.v1.json`),
      nowMs: () => now,
    });

    let resolveAccountAFetch!: (
      value: Array<{
        deviceId: string;
        deviceName: string;
        tailscaleIp: string;
        config: GoalBoardConfigV1;
      }>,
    ) => void;
    let fetchCallCount = 0;
    const fetchRemoteGoalBoards = vi.fn(() => {
      fetchCallCount += 1;
      if (fetchCallCount === 1) {
        return new Promise<
          Array<{
            deviceId: string;
            deviceName: string;
            tailscaleIp: string;
            config: GoalBoardConfigV1;
          }>
        >((resolve) => {
          resolveAccountAFetch = resolve;
        });
      }
      return Promise.resolve([
        {
          deviceId: 'dev-b',
          deviceName: 'Owner B Peer',
          tailscaleIp: '100.64.2.2',
          config: makeGoalConfig([makeGoal('goal-b', 'Owner B Goal', 'dev-b', 'Owner B Peer')]),
        },
      ]);
    });

    let resolveAccountATaskFlow!: (
      value: Array<{
        deviceId: string;
        deviceName: string;
        tailscaleIp: string;
        snapshot: TaskFlowSnapshot;
      }>,
    ) => void;
    const fetchRemoteTaskFlows = vi.fn(
      () =>
        new Promise<
          Array<{
            deviceId: string;
            deviceName: string;
            tailscaleIp: string;
            snapshot: TaskFlowSnapshot;
          }>
        >((resolve) => {
          resolveAccountATaskFlow = resolve;
        }),
    );

    let resolveAccountAWrite!: (value: {
      config: GoalBoardConfigV1;
      goal: GoalRecord;
    }) => void;
    const writeRemoteGoal = vi.fn(
      () =>
        new Promise<{ config: GoalBoardConfigV1; goal: GoalRecord }>((resolve) => {
          resolveAccountAWrite = resolve;
        }),
    ) as unknown as TailscaleTaskFlowMesh['writeRemoteGoal'];

    const remoteWriteSpy = vi.fn(async () => ({
      ownerId: 'owner-A',
      config: createEmptyGoalBoardConfig(),
    }));

    let listening = false;
    const tailscaleMesh = createMockTailscaleMesh({
      start: vi.fn(async () => {
        listening = true;
        return true;
      }),
      stop: vi.fn(async () => {
        listening = false;
      }),
      isListening: vi.fn(() => listening),
      hasHealthyPeer: vi.fn(() => true),
      fetchRemoteGoalBoards,
      fetchRemoteTaskFlows,
      writeRemoteGoal,
    });

    const coordinator = createCrossDeviceTaskFlowCoordinator({
      getOwnerId: () => activeOwner,
      getSelfDeviceId: () => 'dev-self',
      getSelfDeviceName: () => 'Self',
      collectLocalTaskFlow: async () => makeTaskFlow('dev-self', 'Self', 's0', 'Self'),
      readLocalGoalBoard: async () => ({
        ownerId: activeOwner,
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      remote: {
        devices: vi.fn(async () => []),
        invoke: vi.fn(async () => null),
        write: remoteWriteSpy,
      },
      peerCache,
      tailscaleMesh,
      onSessionInvalidated: (cb) => {
        invalidationListeners.add(cb);
        return () => invalidationListeners.delete(cb);
      },
      nowMs: () => now,
    });

    await coordinator.start();
    expect(tailscaleMesh.start).toHaveBeenCalledTimes(1);

    // Kick off in-flight Account A reads and write
    const localBoardA: GoalBoardSnapshot = {
      ownerId: 'owner-A',
      config: createEmptyGoalBoardConfig(),
    };
    const localFlowA = makeTaskFlow('dev-self', 'Self', 's-a-local', 'Local A');
    const mergeBoardAPromise = coordinator.mergeGoalBoard(localBoardA);
    const mergeFlowAPromise = coordinator.mergeTaskFlow(localFlowA);
    const writeAResultPromise = coordinator.goalBoardWriter
      .upsert('dev-a', {
        id: 'goal-a',
        title: 'Owner A Secret Goal',
      })
      .then(
        () => 'resolved',
        (err: Error) => err.message,
      );

    // Let upsert enter writeRemoteGoal before switching owners
    await Promise.resolve();

    // Switch to Account B and trigger session invalidation
    activeOwner = 'owner-B';
    for (const listener of invalidationListeners) listener();
    await Promise.resolve();
    await Promise.resolve();

    // Session invalidation stops listener and re-enables it for Account B
    expect(tailscaleMesh.stop).toHaveBeenCalledTimes(1);
    expect(tailscaleMesh.start).toHaveBeenCalledTimes(2);

    // Account B calls mergeGoalBoard while Account A's fetch is still unresolved -> MUST NOT join A's promise!
    const localBoardB: GoalBoardSnapshot = {
      ownerId: 'owner-B',
      config: createEmptyGoalBoardConfig(),
    };
    const mergedB = await coordinator.mergeGoalBoard(localBoardB);
    expect(mergedB.config.goals.map((g) => g.id)).toEqual(['goal-b']);
    expect(fetchRemoteGoalBoards).toHaveBeenCalledTimes(2);

    // Now resolve Account A's stale in-flight fetches & write
    const secretGoalA = makeGoal('goal-a', 'Owner A Secret Goal', 'dev-a', 'Owner A Peer');
    resolveAccountAFetch([
      {
        deviceId: 'dev-a',
        deviceName: 'Owner A Peer',
        tailscaleIp: '100.64.1.1',
        config: makeGoalConfig([secretGoalA]),
      },
    ]);
    resolveAccountATaskFlow([
      {
        deviceId: 'dev-a',
        deviceName: 'Owner A Peer',
        tailscaleIp: '100.64.1.1',
        snapshot: makeTaskFlow('dev-a', 'Owner A Peer', 's-secret', 'Owner A Task'),
      },
    ]);
    resolveAccountAWrite({
      config: makeGoalConfig([secretGoalA]),
      goal: secretGoalA,
    });

    // Stale Account A promises abort cleanly without falling back or mutating Account B's caches
    expect(await mergeBoardAPromise).toBe(localBoardA);
    expect(await mergeFlowAPromise).toBe(localFlowA);
    expect(await writeAResultPromise).toContain('ORIGIN_DEVICE_OFFLINE');
    expect(remoteWriteSpy).not.toHaveBeenCalled();

    // Account B's on-disk peerCache and liveGoalOwnerById contain ONLY Account B's data
    expect(peerCache.getGoalBoardPeers().map((p) => p.deviceId)).toEqual(['dev-b']);
    expect(peerCache.getTaskFlowPeers()).toEqual([]);
    expect(await coordinator.goalBoardWriter.resolveOwnerDeviceId('goal-a')).toBeNull();
    expect(await coordinator.goalBoardWriter.resolveOwnerDeviceId('goal-b')).toBe('dev-b');

    // Sign out -> stops mesh listener and does NOT restart it
    activeOwner = null;
    for (const listener of invalidationListeners) listener();
    await Promise.resolve();
    await Promise.resolve();
    expect(tailscaleMesh.stop).toHaveBeenCalledTimes(2);
    expect(tailscaleMesh.start).toHaveBeenCalledTimes(2);

    await coordinator.stop();
  });
});
