/**
 * Cross-Device Task Flow & Goal Board Coordinator.
 *
 * Unifies:
 * 1. Tailscale Direct Mesh (preferred low-latency LAN/Tailnet HTTP transport)
 * 2. device-link RPC fallback (including legacy `COMPANION_LIVE_CHANNEL` fallback
 *    for older Cindy hosts that do not yet expose `local-db:task-flow:local-snapshot`)
 * 3. Persistent owner-scoped offline peer cache (`peerCache`)
 *
 * Enforces Single-Writer-per-Goal routing via `goalBoardWriter`: mutations to
 * remote-owned goals always route to the origin device (Tailscale first, then
 * device-link, otherwise returning/throwing `ORIGIN_DEVICE_OFFLINE`).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { COMPANION_LIVE_CHANNEL, COMPANION_LIVE_VERSION } from '@cindy/device-link';

import {
  mergeCrossDeviceGoalBoards,
  normalizeGoalRecord,
  type CrossDeviceGoalBoardSource,
  type GoalBoardConfigV1,
  type GoalItemTransitionInput,
  type GoalRecord,
} from '../../shared/goalBoard.js';
import {
  mergeTaskFlowSnapshots,
  type TaskFlowPeerStatus,
  type TaskFlowSnapshot,
} from '../../shared/taskFlowGraph.js';
import { LOCAL_DATA_OWNER_ID, onAppSessionInvalidated } from '../appSessionState.js';
import type { TaskFlowSnapshotRequest } from '../localDb/ipc/taskFlow.js';
import { createLogger } from '../logger.js';
import type {
  CrossDeviceGoalBoardWriter,
  GoalBoardSnapshot,
  GoalBoardTransitionStoreResult,
  GoalUpsertInput,
} from '../maker-ipc/goalBoardStore.js';
import type { PluginCompanionRemoteDeps } from '../maker-ipc/pluginCompanionHost.js';
import { createTaskFlowPeerCache, type TaskFlowPeerCache } from './peerCache.js';
import type { TailscaleTopology } from './tailscaleDiscovery.js';
import {
  createTailscaleTaskFlowMesh,
  type TailscaleTaskFlowMesh,
} from './tailscaleMeshService.js';
import {
  decodeTaskFlowWireSnapshot,
  sanitizeRemoteGoalBoardSnapshot,
} from './wireCodec.js';

const log = createLogger('task-flow-mesh:coordinator');

export const TASK_FLOW_LOCAL_SNAPSHOT_CHANNEL = 'local-db:task-flow:local-snapshot' as const;
export const GOAL_BOARD_LOCAL_SNAPSHOT_CHANNEL = 'local-db:goal-board:local-snapshot' as const;
export const GOAL_BOARD_UPSERT_CHANNEL = 'local-db:goal-board:upsert' as const;
export const GOAL_BOARD_TRANSITION_ITEM_CHANNEL = 'local-db:goal-board:transition-item' as const;
export const GOAL_BOARD_REMOVE_CHANNEL = 'local-db:goal-board:remove' as const;

const DEFAULT_DEVICE_LINK_TASK_FLOW_TIMEOUT_MS = 10_000;
const DEFAULT_DEVICE_LINK_GOAL_BOARD_TIMEOUT_MS = 10_000;
const DEFAULT_DEVICE_LINK_WRITE_TIMEOUT_MS = 10_000;
const GOAL_OWNER_REFRESH_STALE_MS = 10_000;
const VERIFIED_PEERS_FRESH_TTL_MS = 30_000;
const VERIFIED_PEERS_STALE_GRACE_MS = 5 * 60_000;
const ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE =
  'ORIGIN_DEVICE_OFFLINE: 目标所在电脑当前离线，暂无法写入';

const VALID_TRANSITION_ERROR_CODES = new Set([
  'GOAL_NOT_FOUND',
  'ITEM_NOT_FOUND',
  'WAVE_GATE_BLOCKED',
  'REVIEW_REQUIRED',
  'ORIGIN_DEVICE_OFFLINE',
]);

export interface CrossDeviceTaskFlowCoordinatorDeps {
  getOwnerId: () => string | null;
  getSelfDeviceId: () => string | null;
  getSelfDeviceName: () => string;
  getMeshSecret?: () => string | null;
  getVerifiedPeerDeviceIds?: (
    force?: boolean,
  ) => Promise<ReadonlySet<string> | null> | ReadonlySet<string> | null;
  collectLocalTaskFlow: (opts?: TaskFlowSnapshotRequest) => Promise<TaskFlowSnapshot>;
  readLocalGoalBoard: () => Promise<GoalBoardSnapshot>;
  upsertLocalGoal: (
    input: GoalUpsertInput,
  ) => Promise<{ config: GoalBoardConfigV1; goal: GoalRecord }>;
  transitionLocalGoalItem: (
    input: { goalId: string } & GoalItemTransitionInput,
  ) => Promise<GoalBoardTransitionStoreResult>;
  removeLocalGoal: (goalId: string) => Promise<GoalBoardConfigV1>;
  remote?: PluginCompanionRemoteDeps;
  peerCache?: TaskFlowPeerCache;
  tailscaleMesh?: TailscaleTaskFlowMesh;
  discoverTopology?: (opts?: { force?: boolean }) => Promise<TailscaleTopology>;
  onSessionInvalidated?: (listener: () => void) => () => void;
  nowMs?: () => number;
  deviceLinkTaskFlowTimeoutMs?: number;
  deviceLinkGoalBoardTimeoutMs?: number;
  deviceLinkWriteTimeoutMs?: number;
}

export interface CrossDeviceTaskFlowCoordinator {
  mergeTaskFlow(
    local: TaskFlowSnapshot,
    opts?: TaskFlowSnapshotRequest,
  ): Promise<TaskFlowSnapshot>;
  mergeGoalBoard(local: GoalBoardSnapshot): Promise<GoalBoardSnapshot>;
  createGoalBoardWriter(): CrossDeviceGoalBoardWriter;
  readonly goalBoardWriter: CrossDeviceGoalBoardWriter;
  readonly tailscaleMesh: TailscaleTaskFlowMesh;
  readonly peerCache: TaskFlowPeerCache;
  start(): Promise<void>;
  stop(): Promise<void>;
}

type LiveGoalBoardEntry = {
  deviceId: string;
  deviceName: string;
  config: GoalBoardConfigV1;
  tailscaleIp?: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code.trim()) return code.trim();
  if (error instanceof Error) {
    const bracketed = /^\[([A-Z0-9_]+)\]/.exec(error.message)?.[1];
    if (bracketed) return bracketed;
    const plain = /^([A-Z0-9_]+)$/.exec(error.message.trim())?.[1];
    if (plain) return plain;
  }
  return '';
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`${label} timed out after ${timeoutMs}ms`), { code: 'TIMEOUT' }));
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function makeOfflineError(): Error & { code: 'ORIGIN_DEVICE_OFFLINE' } {
  return Object.assign(new Error(ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE), {
    code: 'ORIGIN_DEVICE_OFFLINE' as const,
  });
}

function stripTargetDeviceId(input: GoalUpsertInput): GoalUpsertInput {
  if (!('targetDeviceId' in input)) return input;
  const copy = { ...input };
  delete copy.targetDeviceId;
  return copy;
}

export function createCrossDeviceTaskFlowCoordinator(
  deps: CrossDeviceTaskFlowCoordinatorDeps,
): CrossDeviceTaskFlowCoordinator {
  const nowMs = deps.nowMs ?? Date.now;
  const peerCache = deps.peerCache ?? createTaskFlowPeerCache({ nowMs });
  const deviceLinkTaskFlowTimeoutMs =
    deps.deviceLinkTaskFlowTimeoutMs ?? DEFAULT_DEVICE_LINK_TASK_FLOW_TIMEOUT_MS;
  const deviceLinkGoalBoardTimeoutMs =
    deps.deviceLinkGoalBoardTimeoutMs ?? DEFAULT_DEVICE_LINK_GOAL_BOARD_TIMEOUT_MS;
  const deviceLinkWriteTimeoutMs =
    deps.deviceLinkWriteTimeoutMs ?? DEFAULT_DEVICE_LINK_WRITE_TIMEOUT_MS;

  // Marks inbound Tailscale mesh mutations so `goalBoardStore` never re-routes them
  // back through `goalBoardWriter` (preventing cross-device forwarding loops).
  const inboundMeshWriteContext = new AsyncLocalStorage<boolean>();

  // Monotonic epoch incremented on every session invalidation / stop so in-flight
  // async operations from an older owner can never poison the new owner's caches.
  let sessionEpoch = 0;
  let coordinatorStopped = false;

  // In-memory live remote goal index: deviceId -> peer metadata + goalIds
  const liveRemoteGoalsByDevice = new Map<
    string,
    { deviceName: string; tailscaleIp?: string; goalIds: Set<string> }
  >();
  const liveGoalOwnerById = new Map<
    string,
    { deviceId: string; deviceName: string; tailscaleIp?: string }
  >();
  let lastGoalBoardRefreshAtMs = 0;
  let remoteGoalBoardRefreshInFlight: {
    epoch: number;
    ownerId: string;
    promise: Promise<Map<string, LiveGoalBoardEntry>>;
  } | null = null;
  let verifiedPeerDeviceIdsCache: {
    epoch: number;
    ownerId: string;
    fetchedAtMs: number;
    ids: ReadonlySet<string>;
  } | null = null;
  let verifiedPeerDeviceIdsInFlight: {
    epoch: number;
    ownerId: string;
    promise: Promise<ReadonlySet<string> | null>;
  } | null = null;
  let sessionInvalidationUnsub: (() => void) | null = null;

  const getEffectiveOwnerId = (): string | null => {
    try {
      const raw = deps.getOwnerId();
      if (typeof raw !== 'string') return null;
      const trimmed = raw.trim();
      if (!trimmed || trimmed === 'local' || trimmed === LOCAL_DATA_OWNER_ID) return null;
      return trimmed;
    } catch {
      return null;
    }
  };

  const isScopeCurrent = (epoch: number, ownerId: string): boolean =>
    sessionEpoch === epoch && getEffectiveOwnerId() === ownerId;

  const resolveDeviceLinkVerifiedPeerIds = async (
    force = false,
  ): Promise<ReadonlySet<string> | null> => {
    const ownerId = getEffectiveOwnerId();
    if (!ownerId || !deps.remote) return null;
    const epoch = sessionEpoch;
    const now = nowMs();

    if (
      !force &&
      verifiedPeerDeviceIdsCache &&
      verifiedPeerDeviceIdsCache.epoch === epoch &&
      verifiedPeerDeviceIdsCache.ownerId === ownerId &&
      now - verifiedPeerDeviceIdsCache.fetchedAtMs < VERIFIED_PEERS_FRESH_TTL_MS
    ) {
      return verifiedPeerDeviceIdsCache.ids;
    }

    if (
      !force &&
      verifiedPeerDeviceIdsInFlight &&
      verifiedPeerDeviceIdsInFlight.epoch === epoch &&
      verifiedPeerDeviceIdsInFlight.ownerId === ownerId
    ) {
      return verifiedPeerDeviceIdsInFlight.promise;
    }

    const run = (async (): Promise<ReadonlySet<string> | null> => {
      let devices: ReadonlyArray<{
        deviceId: string;
        name: string;
        online: boolean;
        reachable: boolean;
      }> | null = null;
      try {
        devices = await deps.remote!.devices();
      } catch {
        devices = null;
      }

      if (!isScopeCurrent(epoch, ownerId)) {
        return null;
      }

      if (!Array.isArray(devices)) {
        if (
          verifiedPeerDeviceIdsCache &&
          verifiedPeerDeviceIdsCache.epoch === epoch &&
          verifiedPeerDeviceIdsCache.ownerId === ownerId &&
          nowMs() - verifiedPeerDeviceIdsCache.fetchedAtMs < VERIFIED_PEERS_STALE_GRACE_MS
        ) {
          return verifiedPeerDeviceIdsCache.ids;
        }
        return null;
      }

      const selfDeviceId = deps.getSelfDeviceId();
      const ids = new Set<string>();
      for (const dev of devices) {
        const id = typeof dev?.deviceId === 'string' ? dev.deviceId.trim() : '';
        if (!id || (selfDeviceId && id === selfDeviceId)) continue;
        ids.add(id);
      }

      verifiedPeerDeviceIdsCache = {
        epoch,
        ownerId,
        fetchedAtMs: nowMs(),
        ids,
      };
      return ids;
    })();

    verifiedPeerDeviceIdsInFlight = { epoch, ownerId, promise: run };
    return run.finally(() => {
      if (verifiedPeerDeviceIdsInFlight?.promise === run) {
        verifiedPeerDeviceIdsInFlight = null;
      }
    });
  };

  const verifiedPeerDeviceIdsProvider =
    deps.getVerifiedPeerDeviceIds ??
    (deps.remote ? (force?: boolean) => resolveDeviceLinkVerifiedPeerIds(force) : undefined);

  const tailscaleMesh: TailscaleTaskFlowMesh =
    deps.tailscaleMesh ??
    createTailscaleTaskFlowMesh({
      getOwnerId: deps.getOwnerId,
      getSelfDeviceId: deps.getSelfDeviceId,
      getSelfDeviceName: deps.getSelfDeviceName,
      ...(deps.getMeshSecret ? { getMeshSecret: deps.getMeshSecret } : {}),
      ...(verifiedPeerDeviceIdsProvider
        ? { getVerifiedPeerDeviceIds: verifiedPeerDeviceIdsProvider }
        : {}),
      collectLocalTaskFlow: deps.collectLocalTaskFlow,
      readLocalGoalBoard: deps.readLocalGoalBoard,
      upsertLocalGoal: (input) =>
        inboundMeshWriteContext.run(true, () => deps.upsertLocalGoal(stripTargetDeviceId(input))),
      transitionLocalGoalItem: (input) =>
        inboundMeshWriteContext.run(true, () => deps.transitionLocalGoalItem(input)),
      removeLocalGoal: (goalId) =>
        inboundMeshWriteContext.run(true, () => deps.removeLocalGoal(goalId)),
      discoverTopology: deps.discoverTopology,
      nowMs,
    });

  const rebuildLiveGoalOwnerIndex = (): void => {
    liveGoalOwnerById.clear();
    for (const [deviceId, entry] of liveRemoteGoalsByDevice.entries()) {
      for (const goalId of entry.goalIds) {
        const info = {
          deviceId,
          deviceName: entry.deviceName,
          ...(entry.tailscaleIp ? { tailscaleIp: entry.tailscaleIp } : {}),
        };
        liveGoalOwnerById.set(goalId, info);
        liveGoalOwnerById.set(`${deviceId}::${goalId}`, info);
      }
    }
  };

  const indexRemotePeerGoals = (
    deviceId: string,
    deviceName: string,
    config: GoalBoardConfigV1,
    tailscaleIp?: string,
  ): void => {
    const goalIds = new Set<string>();
    for (const goal of config.goals) {
      goalIds.add(goal.id);
    }
    liveRemoteGoalsByDevice.set(deviceId, {
      deviceName,
      ...(tailscaleIp ? { tailscaleIp } : {}),
      goalIds,
    });
    rebuildLiveGoalOwnerIndex();
  };

  const clearVolatileState = (): void => {
    sessionEpoch += 1;
    remoteGoalBoardRefreshInFlight = null;
    verifiedPeerDeviceIdsCache = null;
    verifiedPeerDeviceIdsInFlight = null;
    liveRemoteGoalsByDevice.clear();
    liveGoalOwnerById.clear();
    lastGoalBoardRefreshAtMs = 0;
    peerCache.clearMemoryCache();
    tailscaleMesh.clearPeerCaches();
  };

  const ensureMeshListeningIfCloudActive = (): void => {
    if (coordinatorStopped || !getEffectiveOwnerId()) return;
    if (!tailscaleMesh.isListening()) {
      void tailscaleMesh.start().catch(() => false);
    } else {
      void tailscaleMesh.ensureListening().catch(() => false);
    }
  };

  const fetchDeviceLinkTaskFlowPeer = async (
    deviceId: string,
    deviceName: string,
    opts?: TaskFlowSnapshotRequest,
  ): Promise<TaskFlowSnapshot | null> => {
    const remote = deps.remote;
    if (!remote) return null;

    const invokeOpts: TaskFlowSnapshotRequest = {
      includeScheduled: opts?.includeScheduled === true,
      includeRemote: false,
      ...(typeof opts?.limitSessions === 'number' && Number.isFinite(opts.limitSessions)
        ? { limitSessions: Math.max(10, Math.min(500, Math.trunc(opts.limitSessions))) }
        : {}),
    };

    try {
      const raw = await withTimeout(
        remote.invoke(deviceId, TASK_FLOW_LOCAL_SNAPSHOT_CHANNEL, [invokeOpts]),
        deviceLinkTaskFlowTimeoutMs,
        `device-link task-flow snapshot (${deviceId})`,
      );
      return await decodeTaskFlowWireSnapshot(raw, deviceId, deviceName);
    } catch (error) {
      if (extractErrorCode(error) !== 'CHANNEL_NOT_ALLOWED') {
        log.debug('device-link task-flow local-snapshot failed', {
          deviceId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    }

    // Legacy fallback for older Cindy peers that only expose COMPANION_LIVE_CHANNEL.
    try {
      const listRequest: Record<string, unknown> = {
        version: COMPANION_LIVE_VERSION,
        kind: 'list',
        ...(opts?.includeScheduled === true ? { includeScheduled: true } : {}),
        ...(typeof opts?.limitSessions === 'number' && Number.isFinite(opts.limitSessions)
          ? { limitSessions: Math.max(10, Math.min(500, Math.trunc(opts.limitSessions))) }
          : {}),
      };
      const legacyRaw = await withTimeout(
        remote.invoke(deviceId, COMPANION_LIVE_CHANNEL, [listRequest]),
        deviceLinkTaskFlowTimeoutMs,
        `device-link companion live fallback (${deviceId})`,
      );
      const legacyRec = asRecord(legacyRaw);
      if (!legacyRec?.taskFlow) return null;
      return await decodeTaskFlowWireSnapshot(legacyRec.taskFlow, deviceId, deviceName);
    } catch (error) {
      log.debug('device-link legacy COMPANION_LIVE_CHANNEL fallback failed', {
        deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const fetchDeviceLinkGoalBoardPeer = async (
    deviceId: string,
    deviceName: string,
  ): Promise<GoalBoardConfigV1 | null> => {
    const remote = deps.remote;
    if (!remote) return null;

    try {
      const raw = await withTimeout(
        remote.invoke(deviceId, GOAL_BOARD_LOCAL_SNAPSHOT_CHANNEL, []),
        deviceLinkGoalBoardTimeoutMs,
        `device-link goal-board snapshot (${deviceId})`,
      );
      return sanitizeRemoteGoalBoardSnapshot(raw, deviceId, deviceName);
    } catch (error) {
      if (extractErrorCode(error) === 'CHANNEL_NOT_ALLOWED') {
        return null;
      }
      log.debug('device-link goal-board local-snapshot failed', {
        deviceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  const fetchLiveRemoteGoalBoards = async (): Promise<Map<string, LiveGoalBoardEntry>> => {
    const ownerId = getEffectiveOwnerId();
    if (!ownerId) {
      return new Map();
    }
    const epoch = sessionEpoch;

    if (
      remoteGoalBoardRefreshInFlight &&
      remoteGoalBoardRefreshInFlight.epoch === epoch &&
      remoteGoalBoardRefreshInFlight.ownerId === ownerId
    ) {
      return remoteGoalBoardRefreshInFlight.promise;
    }

    const run = (async (): Promise<Map<string, LiveGoalBoardEntry>> => {
      const selfDeviceId = deps.getSelfDeviceId();
      const liveByDeviceId = new Map<string, LiveGoalBoardEntry>();

      const [tsResults, dlDevices] = await Promise.all([
        tailscaleMesh.fetchRemoteGoalBoards().catch(() => []),
        deps.remote ? deps.remote.devices().catch(() => null) : Promise.resolve(null),
      ]);

      if (!isScopeCurrent(epoch, ownerId)) {
        return new Map();
      }

      const tsNow = nowMs();
      for (const tsPeer of tsResults) {
        if (selfDeviceId && tsPeer.deviceId === selfDeviceId) continue;
        liveByDeviceId.set(tsPeer.deviceId, {
          deviceId: tsPeer.deviceId,
          deviceName: tsPeer.deviceName,
          config: tsPeer.config,
          tailscaleIp: tsPeer.tailscaleIp,
        });
        peerCache.putGoalBoardPeer({
          deviceId: tsPeer.deviceId,
          deviceName: tsPeer.deviceName,
          cachedAtMs: tsNow,
          tailscaleIp: tsPeer.tailscaleIp,
          config: tsPeer.config,
        });
        indexRemotePeerGoals(tsPeer.deviceId, tsPeer.deviceName, tsPeer.config, tsPeer.tailscaleIp);
      }

      const remainingDeviceLinkPeers = (dlDevices ?? []).filter(
        (dev) =>
          dev.online &&
          dev.reachable &&
          (!selfDeviceId || dev.deviceId !== selfDeviceId) &&
          !liveByDeviceId.has(dev.deviceId),
      );

      if (remainingDeviceLinkPeers.length > 0) {
        await Promise.all(
          remainingDeviceLinkPeers.map(async (dev) => {
            const config = await fetchDeviceLinkGoalBoardPeer(dev.deviceId, dev.name);
            if (!config || !isScopeCurrent(epoch, ownerId)) return;
            liveByDeviceId.set(dev.deviceId, {
              deviceId: dev.deviceId,
              deviceName: dev.name,
              config,
            });
            peerCache.putGoalBoardPeer({
              deviceId: dev.deviceId,
              deviceName: dev.name,
              cachedAtMs: nowMs(),
              config,
            });
            indexRemotePeerGoals(dev.deviceId, dev.name, config);
          }),
        );
      }

      if (!isScopeCurrent(epoch, ownerId)) {
        return new Map();
      }

      lastGoalBoardRefreshAtMs = nowMs();
      return liveByDeviceId;
    })();

    const inFlightPromise = run.finally(() => {
      if (remoteGoalBoardRefreshInFlight?.promise === inFlightPromise) {
        remoteGoalBoardRefreshInFlight = null;
      }
    });
    remoteGoalBoardRefreshInFlight = {
      epoch,
      ownerId,
      promise: inFlightPromise,
    };
    return inFlightPromise;
  };

  const mergeTaskFlow = async (
    local: TaskFlowSnapshot,
    opts?: TaskFlowSnapshotRequest,
  ): Promise<TaskFlowSnapshot> => {
    const ownerId = getEffectiveOwnerId();
    if (!ownerId) {
      return local;
    }
    const epoch = sessionEpoch;

    const selfDeviceId = local.selfDeviceId ?? deps.getSelfDeviceId();
    // Best-effort non-blocking bind of the local Tailscale mesh listener.
    ensureMeshListeningIfCloudActive();

    const [tsResults, dlDevices] = await Promise.all([
      tailscaleMesh.fetchRemoteTaskFlows(opts).catch(() => []),
      deps.remote ? deps.remote.devices().catch(() => null) : Promise.resolve(null),
    ]);

    if (!isScopeCurrent(epoch, ownerId)) {
      return local;
    }

    const liveByDeviceId = new Map<
      string,
      {
        deviceId: string;
        deviceName: string;
        transport: 'tailscale' | 'device-link';
        tailscaleIp?: string;
        snapshot: TaskFlowSnapshot;
      }
    >();

    const tsNow = nowMs();
    for (const tsPeer of tsResults) {
      if (selfDeviceId && tsPeer.deviceId === selfDeviceId) continue;
      liveByDeviceId.set(tsPeer.deviceId, {
        deviceId: tsPeer.deviceId,
        deviceName: tsPeer.deviceName,
        transport: 'tailscale',
        tailscaleIp: tsPeer.tailscaleIp,
        snapshot: tsPeer.snapshot,
      });
      peerCache.putTaskFlowPeer({
        deviceId: tsPeer.deviceId,
        deviceName: tsPeer.deviceName,
        cachedAtMs: tsNow,
        tailscaleIp: tsPeer.tailscaleIp,
        snapshot: tsPeer.snapshot,
      });
    }

    // Deduplicate by deviceId: skip device-link RPC for peers already fetched via Tailscale.
    const remainingDeviceLinkPeers = (dlDevices ?? []).filter(
      (dev) =>
        dev.online &&
        dev.reachable &&
        (!selfDeviceId || dev.deviceId !== selfDeviceId) &&
        !liveByDeviceId.has(dev.deviceId),
    );

    if (remainingDeviceLinkPeers.length > 0) {
      await Promise.all(
        remainingDeviceLinkPeers.map(async (dev) => {
          const snapshot = await fetchDeviceLinkTaskFlowPeer(dev.deviceId, dev.name, opts);
          if (!snapshot || !isScopeCurrent(epoch, ownerId)) return;
          liveByDeviceId.set(dev.deviceId, {
            deviceId: dev.deviceId,
            deviceName: dev.name,
            transport: 'device-link',
            snapshot,
          });
          peerCache.putTaskFlowPeer({
            deviceId: dev.deviceId,
            deviceName: dev.name,
            cachedAtMs: nowMs(),
            snapshot,
          });
        }),
      );
    }

    if (!isScopeCurrent(epoch, ownerId)) {
      return local;
    }

    const remotes: Array<{
      deviceId: string;
      deviceName?: string | null;
      snapshot: TaskFlowSnapshot;
      isOfflineCached?: boolean;
    }> = [];
    const peerStatuses: TaskFlowPeerStatus[] = [];

    for (const live of liveByDeviceId.values()) {
      remotes.push({
        deviceId: live.deviceId,
        deviceName: live.deviceName,
        snapshot: live.snapshot,
        isOfflineCached: false,
      });
      peerStatuses.push({
        deviceId: live.deviceId,
        deviceName: live.deviceName,
        transport: live.transport,
        online: true,
        ...(live.tailscaleIp ? { tailscaleIp: live.tailscaleIp } : {}),
      });
    }

    for (const cached of peerCache.getTaskFlowPeers(selfDeviceId)) {
      if (liveByDeviceId.has(cached.deviceId)) continue;
      remotes.push({
        deviceId: cached.deviceId,
        deviceName: cached.deviceName,
        snapshot: cached.snapshot,
        isOfflineCached: true,
      });
      peerStatuses.push({
        deviceId: cached.deviceId,
        deviceName: cached.deviceName,
        transport: 'cache',
        online: false,
        cachedAtMs: cached.cachedAtMs,
        ...(cached.tailscaleIp ? { tailscaleIp: cached.tailscaleIp } : {}),
      });
    }

    return mergeTaskFlowSnapshots(local, remotes, peerStatuses);
  };

  const mergeGoalBoard = async (local: GoalBoardSnapshot): Promise<GoalBoardSnapshot> => {
    const ownerId = getEffectiveOwnerId();
    if (!ownerId) {
      return local;
    }
    const epoch = sessionEpoch;

    const selfDeviceId = deps.getSelfDeviceId();
    const selfDeviceName = deps.getSelfDeviceName();
    ensureMeshListeningIfCloudActive();

    const liveByDeviceId = await fetchLiveRemoteGoalBoards();
    if (!isScopeCurrent(epoch, ownerId)) {
      return local;
    }

    const remotes: CrossDeviceGoalBoardSource[] = [];
    for (const live of liveByDeviceId.values()) {
      remotes.push({
        deviceId: live.deviceId,
        deviceName: live.deviceName,
        config: live.config,
        isOfflineCached: false,
      });
    }

    for (const cached of peerCache.getGoalBoardPeers(selfDeviceId)) {
      if (liveByDeviceId.has(cached.deviceId)) continue;
      remotes.push({
        deviceId: cached.deviceId,
        deviceName: cached.deviceName,
        config: cached.config,
        isOfflineCached: true,
        cachedAtMs: cached.cachedAtMs,
      });
    }

    const merged = mergeCrossDeviceGoalBoards(
      {
        selfDeviceId,
        selfDeviceName,
        config: local.config,
      },
      remotes,
    );

    return {
      ownerId: local.ownerId,
      config: merged,
    };
  };

  const resolveKnownPeerMeta = (
    deviceId: string,
  ): { deviceName: string; tailscaleIp?: string } => {
    const live = liveRemoteGoalsByDevice.get(deviceId);
    if (live) {
      return {
        deviceName: live.deviceName,
        ...(live.tailscaleIp ? { tailscaleIp: live.tailscaleIp } : {}),
      };
    }
    const tsPeer = tailscaleMesh.getKnownPeers().find((p) => p.deviceId === deviceId);
    if (tsPeer) {
      return { deviceName: tsPeer.deviceName, tailscaleIp: tsPeer.ip };
    }
    const cached = peerCache.getGoalBoardPeers().find((p) => p.deviceId === deviceId);
    if (cached) {
      return {
        deviceName: cached.deviceName,
        ...(cached.tailscaleIp ? { tailscaleIp: cached.tailscaleIp } : {}),
      };
    }
    return { deviceName: deviceId };
  };

  const updatePeerGoalCacheAfterWrite = (
    deviceId: string,
    config: GoalBoardConfigV1,
    tailscaleIpOverride?: string,
  ): void => {
    const meta = resolveKnownPeerMeta(deviceId);
    const tailscaleIp = tailscaleIpOverride ?? meta.tailscaleIp;
    const sanitized = sanitizeRemoteGoalBoardSnapshot(config, deviceId, meta.deviceName);
    if (!sanitized) return;
    peerCache.putGoalBoardPeer({
      deviceId,
      deviceName: meta.deviceName,
      cachedAtMs: nowMs(),
      ...(tailscaleIp ? { tailscaleIp } : {}),
      config: sanitized,
    });
    indexRemotePeerGoals(deviceId, meta.deviceName, sanitized, tailscaleIp);
  };

  const isTailscalePeerAvailableForWrite = async (deviceId: string): Promise<boolean> => {
    if (tailscaleMesh.hasHealthyPeer(deviceId)) return true;
    try {
      await tailscaleMesh.discoverCindyPeers(false);
    } catch {
      return false;
    }
    return tailscaleMesh.hasHealthyPeer(deviceId);
  };

  const createGoalBoardWriter = (): CrossDeviceGoalBoardWriter => ({
    async resolveOwnerDeviceId(goalId: string): Promise<string | null> {
      // Never re-forward while processing an inbound Tailscale mesh write.
      if (inboundMeshWriteContext.getStore() === true) {
        return null;
      }
      const ownerId = getEffectiveOwnerId();
      if (!ownerId) return null;
      const epoch = sessionEpoch;

      const trimmed = goalId.trim();
      if (!trimmed) return null;
      const selfDeviceId = deps.getSelfDeviceId();

      const lookupKnown = (): string | null => {
        const liveHit = liveGoalOwnerById.get(trimmed);
        if (liveHit && liveHit.deviceId !== selfDeviceId) {
          return liveHit.deviceId;
        }
        const cachedHit = peerCache.findRemoteGoalOwner(trimmed);
        if (cachedHit && cachedHit.deviceId !== selfDeviceId) {
          return cachedHit.deviceId;
        }
        return null;
      };

      const direct = lookupKnown();
      if (direct) return direct;

      // Trigger one quick refresh if remote goal boards are stale.
      if (nowMs() - lastGoalBoardRefreshAtMs > GOAL_OWNER_REFRESH_STALE_MS) {
        await fetchLiveRemoteGoalBoards().catch(() => undefined);
        if (!isScopeCurrent(epoch, ownerId)) return null;
        return lookupKnown();
      }
      return null;
    },

    async upsert(
      deviceId: string,
      input: GoalUpsertInput,
    ): Promise<{ config: GoalBoardConfigV1; goal: GoalRecord }> {
      const ownerId = getEffectiveOwnerId();
      if (!ownerId) {
        throw makeOfflineError();
      }
      const epoch = sessionEpoch;
      const payload = stripTargetDeviceId(input);

      // 1. Prefer Tailscale direct mesh when peer is online on Tailscale.
      const tsAvailable = await isTailscalePeerAvailableForWrite(deviceId);
      if (!isScopeCurrent(epoch, ownerId)) {
        throw makeOfflineError();
      }
      if (tsAvailable) {
        try {
          const tsRes = await tailscaleMesh.writeRemoteGoal(deviceId, 'upsert', payload);
          if (!isScopeCurrent(epoch, ownerId)) {
            throw makeOfflineError();
          }
          const tsPeer = tailscaleMesh.getKnownPeers().find((p) => p.deviceId === deviceId);
          updatePeerGoalCacheAfterWrite(deviceId, tsRes.config, tsPeer?.ip);
          return tsRes;
        } catch (error) {
          if (!isScopeCurrent(epoch, ownerId)) {
            throw makeOfflineError();
          }
          log.debug('Tailscale remote goal upsert failed; trying device-link fallback', {
            deviceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (!isScopeCurrent(epoch, ownerId)) {
        throw makeOfflineError();
      }

      // 2. Fallback to device-link write RPC.
      const remoteWrite = deps.remote?.write;
      if (remoteWrite) {
        try {
          const raw = await withTimeout(
            remoteWrite(deviceId, GOAL_BOARD_UPSERT_CHANNEL, [payload], () => {
              if (!isScopeCurrent(epoch, ownerId)) {
                throw makeOfflineError();
              }
            }),
            deviceLinkWriteTimeoutMs,
            `device-link goal-board upsert (${deviceId})`,
          );
          if (!isScopeCurrent(epoch, ownerId)) {
            throw makeOfflineError();
          }
          const rec = asRecord(raw);
          const meta = resolveKnownPeerMeta(deviceId);
          const config = sanitizeRemoteGoalBoardSnapshot(rec?.config, deviceId, meta.deviceName);
          const normalizedGoal = normalizeGoalRecord(rec?.goal);
          if (config && normalizedGoal) {
            const stampedGoal: GoalRecord = {
              ...normalizedGoal,
              originDeviceId: normalizedGoal.originDeviceId ?? deviceId,
              originDeviceName: normalizedGoal.originDeviceName ?? meta.deviceName,
              isRemote: true,
            };
            updatePeerGoalCacheAfterWrite(deviceId, config);
            return { config, goal: stampedGoal };
          }
        } catch (error) {
          if (!isScopeCurrent(epoch, ownerId)) {
            throw makeOfflineError();
          }
          log.debug('device-link remote goal upsert failed', {
            deviceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      throw makeOfflineError();
    },

    async transitionItem(
      deviceId: string,
      input: { goalId: string } & GoalItemTransitionInput,
    ): Promise<GoalBoardTransitionStoreResult> {
      const ownerId = getEffectiveOwnerId();
      if (!ownerId) {
        return {
          ok: false,
          errorCode: 'ORIGIN_DEVICE_OFFLINE',
          message: ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE,
        };
      }
      const epoch = sessionEpoch;

      // 1. Prefer Tailscale direct mesh when peer is online on Tailscale.
      const tsAvailable = await isTailscalePeerAvailableForWrite(deviceId);
      if (!isScopeCurrent(epoch, ownerId)) {
        return {
          ok: false,
          errorCode: 'ORIGIN_DEVICE_OFFLINE',
          message: ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE,
        };
      }
      if (tsAvailable) {
        try {
          const tsOutcome = await tailscaleMesh.writeRemoteGoal(deviceId, 'transition', input);
          if (!isScopeCurrent(epoch, ownerId)) {
            return {
              ok: false,
              errorCode: 'ORIGIN_DEVICE_OFFLINE',
              message: ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE,
            };
          }
          if (tsOutcome.ok) {
            const tsPeer = tailscaleMesh.getKnownPeers().find((p) => p.deviceId === deviceId);
            updatePeerGoalCacheAfterWrite(deviceId, tsOutcome.config, tsPeer?.ip);
          }
          // Structured rejections (e.g. WAVE_GATE_BLOCKED, REVIEW_REQUIRED) are authoritative.
          return tsOutcome;
        } catch (error) {
          if (!isScopeCurrent(epoch, ownerId)) {
            return {
              ok: false,
              errorCode: 'ORIGIN_DEVICE_OFFLINE',
              message: ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE,
            };
          }
          log.debug('Tailscale remote goal transition failed; trying device-link fallback', {
            deviceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (!isScopeCurrent(epoch, ownerId)) {
        return {
          ok: false,
          errorCode: 'ORIGIN_DEVICE_OFFLINE',
          message: ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE,
        };
      }

      // 2. Fallback to device-link write RPC.
      const remoteWrite = deps.remote?.write;
      if (remoteWrite) {
        try {
          const raw = await withTimeout(
            remoteWrite(deviceId, GOAL_BOARD_TRANSITION_ITEM_CHANNEL, [input], () => {
              if (!isScopeCurrent(epoch, ownerId)) {
                throw makeOfflineError();
              }
            }),
            deviceLinkWriteTimeoutMs,
            `device-link goal-board transition (${deviceId})`,
          );
          if (!isScopeCurrent(epoch, ownerId)) {
            return {
              ok: false,
              errorCode: 'ORIGIN_DEVICE_OFFLINE',
              message: ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE,
            };
          }
          const rec = asRecord(raw);
          if (rec && rec.ok === false) {
            const code =
              typeof rec.errorCode === 'string' && VALID_TRANSITION_ERROR_CODES.has(rec.errorCode)
                ? (rec.errorCode as Extract<
                    GoalBoardTransitionStoreResult,
                    { ok: false }
                  >['errorCode'])
                : 'ORIGIN_DEVICE_OFFLINE';
            const message =
              typeof rec.message === 'string' && rec.message.trim()
                ? rec.message
                : ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE;
            return { ok: false, errorCode: code, message };
          }
          if (rec && rec.ok === true) {
            const meta = resolveKnownPeerMeta(deviceId);
            const config = sanitizeRemoteGoalBoardSnapshot(rec.config, deviceId, meta.deviceName);
            const normalizedGoal = normalizeGoalRecord(rec.goal);
            const itemObj = asRecord(rec.item);
            const itemId = typeof itemObj?.id === 'string' ? itemObj.id : '';
            if (config && normalizedGoal) {
              const stampedGoal: GoalRecord = {
                ...normalizedGoal,
                originDeviceId: normalizedGoal.originDeviceId ?? deviceId,
                originDeviceName: normalizedGoal.originDeviceName ?? meta.deviceName,
                isRemote: true,
              };
              const matchedItem = stampedGoal.items.find((item) => item.id === itemId);
              if (matchedItem) {
                const newlyUnlockedIds = Array.isArray(rec.newlyUnlockedIds)
                  ? rec.newlyUnlockedIds.filter((id): id is string => typeof id === 'string')
                  : [];
                updatePeerGoalCacheAfterWrite(deviceId, config);
                return {
                  ok: true,
                  config,
                  goal: stampedGoal,
                  item: matchedItem,
                  newlyUnlockedIds,
                };
              }
            }
          }
        } catch (error) {
          if (!isScopeCurrent(epoch, ownerId)) {
            return {
              ok: false,
              errorCode: 'ORIGIN_DEVICE_OFFLINE',
              message: ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE,
            };
          }
          log.debug('device-link remote goal transition failed', {
            deviceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return {
        ok: false,
        errorCode: 'ORIGIN_DEVICE_OFFLINE',
        message: ORIGIN_DEVICE_OFFLINE_ERROR_MESSAGE,
      };
    },

    async remove(deviceId: string, goalId: string): Promise<GoalBoardConfigV1> {
      const ownerId = getEffectiveOwnerId();
      if (!ownerId) {
        throw makeOfflineError();
      }
      const epoch = sessionEpoch;

      // 1. Prefer Tailscale direct mesh when peer is online on Tailscale.
      const tsAvailable = await isTailscalePeerAvailableForWrite(deviceId);
      if (!isScopeCurrent(epoch, ownerId)) {
        throw makeOfflineError();
      }
      if (tsAvailable) {
        try {
          const tsConfig = await tailscaleMesh.writeRemoteGoal(deviceId, 'remove', { goalId });
          if (!isScopeCurrent(epoch, ownerId)) {
            throw makeOfflineError();
          }
          const tsPeer = tailscaleMesh.getKnownPeers().find((p) => p.deviceId === deviceId);
          updatePeerGoalCacheAfterWrite(deviceId, tsConfig, tsPeer?.ip);
          return tsConfig;
        } catch (error) {
          if (!isScopeCurrent(epoch, ownerId)) {
            throw makeOfflineError();
          }
          log.debug('Tailscale remote goal remove failed; trying device-link fallback', {
            deviceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (!isScopeCurrent(epoch, ownerId)) {
        throw makeOfflineError();
      }

      // 2. Fallback to device-link write RPC.
      const remoteWrite = deps.remote?.write;
      if (remoteWrite) {
        try {
          const raw = await withTimeout(
            remoteWrite(deviceId, GOAL_BOARD_REMOVE_CHANNEL, [goalId], () => {
              if (!isScopeCurrent(epoch, ownerId)) {
                throw makeOfflineError();
              }
            }),
            deviceLinkWriteTimeoutMs,
            `device-link goal-board remove (${deviceId})`,
          );
          if (!isScopeCurrent(epoch, ownerId)) {
            throw makeOfflineError();
          }
          const rec = asRecord(raw);
          const meta = resolveKnownPeerMeta(deviceId);
          const config = sanitizeRemoteGoalBoardSnapshot(
            rec?.config ?? rec,
            deviceId,
            meta.deviceName,
          );
          if (config) {
            updatePeerGoalCacheAfterWrite(deviceId, config);
            return config;
          }
        } catch (error) {
          if (!isScopeCurrent(epoch, ownerId)) {
            throw makeOfflineError();
          }
          log.debug('device-link remote goal remove failed', {
            deviceId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      throw makeOfflineError();
    },
  });

  const goalBoardWriter = createGoalBoardWriter();

  return {
    mergeTaskFlow,
    mergeGoalBoard,
    createGoalBoardWriter,
    goalBoardWriter,
    tailscaleMesh,
    peerCache,

    async start(): Promise<void> {
      coordinatorStopped = false;
      if (!sessionInvalidationUnsub) {
        const subscribeInvalidation = deps.onSessionInvalidated ?? onAppSessionInvalidated;
        try {
          sessionInvalidationUnsub = subscribeInvalidation(() => {
            clearVolatileState();
            const invalidatedEpoch = sessionEpoch;
            void tailscaleMesh
              .stop()
              .catch(() => undefined)
              .then(() => {
                if (coordinatorStopped || sessionEpoch !== invalidatedEpoch) return;
                if (getEffectiveOwnerId()) {
                  void tailscaleMesh.start().catch(() => false);
                }
              });
          });
        } catch {
          // Optional in isolated unit tests.
        }
      }
      if (getEffectiveOwnerId()) {
        await tailscaleMesh.start().catch(() => false);
      }
    },

    async stop(): Promise<void> {
      coordinatorStopped = true;
      if (sessionInvalidationUnsub) {
        try {
          sessionInvalidationUnsub();
        } catch {
          // Ignore unsubscribe errors.
        }
        sessionInvalidationUnsub = null;
      }
      clearVolatileState();
      await tailscaleMesh.stop();
    },
  };
}
