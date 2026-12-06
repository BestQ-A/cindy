/**
 * Owner-scoped offline peer cache for remote Task Flow snapshots and Goal Boards.
 *
 * Persists to `<ownerScopedUserData>/task-flow-peer-cache/peers.v1.json` via
 * `atomicWriteFileSync` / `readAtomicFileSync`, enforces a 7-day TTL and 24-peer
 * LRU cap per collection, and swallows all filesystem errors so disk issues
 * never crash the Electron main process.
 */

import os from 'node:os';
import path from 'node:path';

import type { GoalBoardConfigV1 } from '../../shared/goalBoard.js';
import type { TaskFlowSnapshot } from '../../shared/taskFlowGraph.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { normalizeIpAddress } from './tailscaleDiscovery.js';
import { sanitizeRemoteGoalBoardSnapshot, sanitizeTaskFlowSnapshot } from './wireCodec.js';

export const DEFAULT_PEER_CACHE_MAX_PEERS = 24;
export const DEFAULT_PEER_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PEER_CACHE_FILE_VERSION = 1;

export interface CachedPeerTaskFlow {
  deviceId: string;
  deviceName: string;
  cachedAtMs: number;
  tailscaleIp?: string;
  snapshot: TaskFlowSnapshot;
}

export interface CachedPeerGoalBoard {
  deviceId: string;
  deviceName: string;
  cachedAtMs: number;
  tailscaleIp?: string;
  config: GoalBoardConfigV1;
}

export interface RemoteGoalOwnerInfo {
  deviceId: string;
  deviceName: string;
  tailscaleIp?: string;
}

export interface TaskFlowPeerCacheDeps {
  filePath?: () => string;
  nowMs?: () => number;
  maxPeers?: number;
  ttlMs?: number;
}

export interface TaskFlowPeerCache {
  getTaskFlowPeers(excludeDeviceId?: string | null): CachedPeerTaskFlow[];
  putTaskFlowPeer(entry: CachedPeerTaskFlow): void;
  getGoalBoardPeers(excludeDeviceId?: string | null): CachedPeerGoalBoard[];
  putGoalBoardPeer(entry: CachedPeerGoalBoard): void;
  findRemoteGoalOwner(goalId: string): RemoteGoalOwnerInfo | null;
  clearMemoryCache(): void;
}

interface PersistedPeerCacheV1 {
  version: typeof PEER_CACHE_FILE_VERSION;
  taskFlowPeers: Record<string, CachedPeerTaskFlow>;
  goalBoardPeers: Record<string, CachedPeerGoalBoard>;
}

function defaultCacheFilePath(): string {
  try {
    return ownerScopedUserDataPath('task-flow-peer-cache', 'peers.v1.json');
  } catch {
    return path.join(
      os.tmpdir(),
      'cindy-task-flow-peer-cache',
      String(process.pid),
      'peers.v1.json',
    );
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanString(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const chars = Array.from(trimmed);
  return chars.length > maxLen ? chars.slice(0, maxLen).join('') : trimmed;
}

function cleanCachedAtMs(value: unknown, fallbackNowMs: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallbackNowMs;
}

function cleanTailscaleIp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return normalizeIpAddress(value) ?? undefined;
}

function isExpired(cachedAtMs: number, nowMs: number, ttlMs: number): boolean {
  return nowMs - cachedAtMs >= ttlMs;
}

function enforceMaxPeers<T extends { cachedAtMs: number }>(
  map: Map<string, T>,
  maxPeers: number,
): void {
  if (map.size <= maxPeers) return;
  const sorted = [...map.entries()].sort((a, b) => b[1].cachedAtMs - a[1].cachedAtMs);
  map.clear();
  for (const [key, value] of sorted.slice(0, maxPeers)) {
    map.set(key, value);
  }
}

function pruneExpired<T extends { cachedAtMs: number }>(
  map: Map<string, T>,
  nowMs: number,
  ttlMs: number,
): void {
  for (const [key, value] of map.entries()) {
    if (isExpired(value.cachedAtMs, nowMs, ttlMs)) {
      map.delete(key);
    }
  }
}

export function createTaskFlowPeerCache(deps?: TaskFlowPeerCacheDeps): TaskFlowPeerCache {
  const resolveFilePath = deps?.filePath ?? defaultCacheFilePath;
  const nowMs = deps?.nowMs ?? Date.now;
  const maxPeers =
    typeof deps?.maxPeers === 'number' && Number.isFinite(deps.maxPeers) && deps.maxPeers >= 1
      ? Math.trunc(deps.maxPeers)
      : DEFAULT_PEER_CACHE_MAX_PEERS;
  const ttlMs =
    typeof deps?.ttlMs === 'number' && Number.isFinite(deps.ttlMs) && deps.ttlMs > 0
      ? deps.ttlMs
      : DEFAULT_PEER_CACHE_TTL_MS;

  let loadedPath: string | null = null;
  const taskFlowPeers = new Map<string, CachedPeerTaskFlow>();
  const goalBoardPeers = new Map<string, CachedPeerGoalBoard>();

  const safeResolvePath = (): string | null => {
    try {
      const target = resolveFilePath();
      return typeof target === 'string' && target.trim() ? target : null;
    } catch {
      return null;
    }
  };

  const ensureLoaded = (): string | null => {
    const currentPath = safeResolvePath();
    if (!currentPath) {
      return null;
    }
    if (loadedPath === currentPath) {
      return currentPath;
    }

    taskFlowPeers.clear();
    goalBoardPeers.clear();
    loadedPath = currentPath;

    let rawText: string | null = null;
    try {
      rawText = readAtomicFileSync(currentPath);
    } catch {
      return currentPath;
    }
    if (!rawText) return currentPath;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return currentPath;
    }

    const root = asRecord(parsed);
    if (!root || root.version !== PEER_CACHE_FILE_VERSION) {
      return currentPath;
    }

    const now = nowMs();

    const rawTaskFlowMap = asRecord(root.taskFlowPeers);
    if (rawTaskFlowMap) {
      for (const [key, rawEntry] of Object.entries(rawTaskFlowMap)) {
        const rec = asRecord(rawEntry);
        if (!rec) continue;
        const deviceId = cleanString(rec.deviceId, 128) || cleanString(key, 128);
        if (!deviceId) continue;
        const deviceName = cleanString(rec.deviceName, 128) || deviceId;
        const cachedAtMs = cleanCachedAtMs(rec.cachedAtMs, 0);
        if (cachedAtMs <= 0 || isExpired(cachedAtMs, now, ttlMs)) continue;
        const snapshot = sanitizeTaskFlowSnapshot(rec.snapshot, deviceId, deviceName);
        if (!snapshot) continue;
        const tailscaleIp = cleanTailscaleIp(rec.tailscaleIp);
        taskFlowPeers.set(deviceId, {
          deviceId,
          deviceName,
          cachedAtMs,
          ...(tailscaleIp ? { tailscaleIp } : {}),
          snapshot,
        });
      }
      enforceMaxPeers(taskFlowPeers, maxPeers);
    }

    const rawGoalBoardMap = asRecord(root.goalBoardPeers);
    if (rawGoalBoardMap) {
      for (const [key, rawEntry] of Object.entries(rawGoalBoardMap)) {
        const rec = asRecord(rawEntry);
        if (!rec) continue;
        const deviceId = cleanString(rec.deviceId, 128) || cleanString(key, 128);
        if (!deviceId) continue;
        const deviceName = cleanString(rec.deviceName, 128) || deviceId;
        const cachedAtMs = cleanCachedAtMs(rec.cachedAtMs, 0);
        if (cachedAtMs <= 0 || isExpired(cachedAtMs, now, ttlMs)) continue;
        const config = sanitizeRemoteGoalBoardSnapshot(rec.config, deviceId, deviceName);
        if (!config) continue;
        const tailscaleIp = cleanTailscaleIp(rec.tailscaleIp);
        goalBoardPeers.set(deviceId, {
          deviceId,
          deviceName,
          cachedAtMs,
          ...(tailscaleIp ? { tailscaleIp } : {}),
          config,
        });
      }
      enforceMaxPeers(goalBoardPeers, maxPeers);
    }

    return currentPath;
  };

  const persistToDisk = (targetPath: string | null): void => {
    if (!targetPath) return;
    const payload: PersistedPeerCacheV1 = {
      version: PEER_CACHE_FILE_VERSION,
      taskFlowPeers: Object.fromEntries(taskFlowPeers.entries()),
      goalBoardPeers: Object.fromEntries(goalBoardPeers.entries()),
    };
    try {
      atomicWriteFileSync(targetPath, JSON.stringify(payload));
    } catch {
      // Never crash main process on cache write failures (e.g. disk full / AV lock).
    }
  };

  return {
    getTaskFlowPeers(excludeDeviceId?: string | null): CachedPeerTaskFlow[] {
      ensureLoaded();
      const now = nowMs();
      pruneExpired(taskFlowPeers, now, ttlMs);
      const exclude = cleanString(excludeDeviceId, 128);
      return [...taskFlowPeers.values()]
        .filter((entry) => !exclude || entry.deviceId !== exclude)
        .sort((a, b) => b.cachedAtMs - a.cachedAtMs);
    },

    putTaskFlowPeer(entry: CachedPeerTaskFlow): void {
      const targetPath = ensureLoaded();
      const deviceId = cleanString(entry?.deviceId, 128);
      if (!deviceId) return;
      const now = nowMs();
      const deviceName = cleanString(entry.deviceName, 128) || deviceId;
      const cachedAtMs = cleanCachedAtMs(entry.cachedAtMs, now);
      const snapshot = sanitizeTaskFlowSnapshot(entry.snapshot, deviceId, deviceName);
      if (!snapshot) return;
      const tailscaleIp = cleanTailscaleIp(entry.tailscaleIp);

      pruneExpired(taskFlowPeers, now, ttlMs);
      if (!isExpired(cachedAtMs, now, ttlMs)) {
        taskFlowPeers.set(deviceId, {
          deviceId,
          deviceName,
          cachedAtMs,
          ...(tailscaleIp ? { tailscaleIp } : {}),
          snapshot,
        });
        enforceMaxPeers(taskFlowPeers, maxPeers);
      }
      persistToDisk(targetPath);
    },

    getGoalBoardPeers(excludeDeviceId?: string | null): CachedPeerGoalBoard[] {
      ensureLoaded();
      const now = nowMs();
      pruneExpired(goalBoardPeers, now, ttlMs);
      const exclude = cleanString(excludeDeviceId, 128);
      return [...goalBoardPeers.values()]
        .filter((entry) => !exclude || entry.deviceId !== exclude)
        .sort((a, b) => b.cachedAtMs - a.cachedAtMs);
    },

    putGoalBoardPeer(entry: CachedPeerGoalBoard): void {
      const targetPath = ensureLoaded();
      const deviceId = cleanString(entry?.deviceId, 128);
      if (!deviceId) return;
      const now = nowMs();
      const deviceName = cleanString(entry.deviceName, 128) || deviceId;
      const cachedAtMs = cleanCachedAtMs(entry.cachedAtMs, now);
      const config = sanitizeRemoteGoalBoardSnapshot(entry.config, deviceId, deviceName);
      if (!config) return;
      const tailscaleIp = cleanTailscaleIp(entry.tailscaleIp);

      pruneExpired(goalBoardPeers, now, ttlMs);
      if (!isExpired(cachedAtMs, now, ttlMs)) {
        goalBoardPeers.set(deviceId, {
          deviceId,
          deviceName,
          cachedAtMs,
          ...(tailscaleIp ? { tailscaleIp } : {}),
          config,
        });
        enforceMaxPeers(goalBoardPeers, maxPeers);
      }
      persistToDisk(targetPath);
    },

    findRemoteGoalOwner(goalId: string): RemoteGoalOwnerInfo | null {
      const targetGoalId = cleanString(goalId, 256);
      if (!targetGoalId) return null;

      ensureLoaded();
      const now = nowMs();
      pruneExpired(goalBoardPeers, now, ttlMs);
      pruneExpired(taskFlowPeers, now, ttlMs);

      const sortedPeers = [...goalBoardPeers.values()].sort(
        (a, b) => b.cachedAtMs - a.cachedAtMs,
      );
      for (const peer of sortedPeers) {
        if (
          peer.config.goals.some(
            (goal) => goal.id === targetGoalId || `${peer.deviceId}::${goal.id}` === targetGoalId,
          )
        ) {
          const tailscaleIp = peer.tailscaleIp ?? taskFlowPeers.get(peer.deviceId)?.tailscaleIp;
          return {
            deviceId: peer.deviceId,
            deviceName: peer.deviceName,
            ...(tailscaleIp ? { tailscaleIp } : {}),
          };
        }
      }
      return null;
    },

    clearMemoryCache(): void {
      loadedPath = null;
      taskFlowPeers.clear();
      goalBoardPeers.clear();
    },
  };
}
