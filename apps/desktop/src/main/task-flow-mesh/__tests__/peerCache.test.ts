import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { GoalBoardConfigV1 } from '../../../shared/goalBoard.js';
import type { TaskFlowSnapshot } from '../../../shared/taskFlowGraph.js';
import {
  DEFAULT_PEER_CACHE_MAX_PEERS,
  DEFAULT_PEER_CACHE_TTL_MS,
  createTaskFlowPeerCache,
} from '../peerCache.js';

function makeTaskFlowSnapshot(deviceId: string, title = 'Remote Task'): TaskFlowSnapshot {
  return {
    nodes: [
      {
        id: `session:${deviceId}:s1`,
        kind: 'session',
        title,
        status: 'running',
        deviceId,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_010_000,
      },
    ],
    edges: [],
    selfDeviceId: deviceId,
    observedAt: 1_700_000_010_000,
    hiddenScheduledCount: 0,
  };
}

function makeGoalBoard(goalIds: string[]): GoalBoardConfigV1 {
  return {
    version: 1,
    updatedAtMs: 1_700_000_020_000,
    goals: goalIds.map((id) => ({
      id,
      title: `Goal ${id}`,
      objective: `Finish ${id}`,
      status: 'active',
      exitCriteria: [],
      items: [],
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_020_000,
    })),
  };
}

describe('peerCache', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-peer-cache-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('persists Task Flow and Goal Board peers atomically across restarts and clearMemoryCache', () => {
    const cachePath = path.join(tempDir, 'task-flow-peer-cache', 'peers.v1.json');
    const now = 1_700_000_100_000;

    const cache1 = createTaskFlowPeerCache({
      filePath: () => cachePath,
      nowMs: () => now,
    });

    cache1.putTaskFlowPeer({
      deviceId: 'dev-mac',
      deviceName: 'Mac Studio',
      cachedAtMs: now - 5_000,
      tailscaleIp: '::ffff:100.64.0.10',
      snapshot: makeTaskFlowSnapshot('dev-mac', 'Compile iOS'),
    });
    cache1.putTaskFlowPeer({
      deviceId: 'dev-linux',
      deviceName: 'Linux GPU',
      cachedAtMs: now - 1_000,
      tailscaleIp: '100.100.1.2',
      snapshot: makeTaskFlowSnapshot('dev-linux', 'Train Model'),
    });
    cache1.putGoalBoardPeer({
      deviceId: 'dev-mac',
      deviceName: 'Mac Studio',
      cachedAtMs: now - 2_000,
      tailscaleIp: '100.64.0.10',
      config: makeGoalBoard(['goal-ios']),
    });

    expect(fs.existsSync(cachePath)).toBe(true);

    // Clear memory cache and verify reload from disk
    cache1.clearMemoryCache();
    const tfPeers = cache1.getTaskFlowPeers();
    expect(tfPeers.map((p) => p.deviceId)).toEqual(['dev-linux', 'dev-mac']);
    expect(tfPeers[1].tailscaleIp).toBe('100.64.0.10');

    // Excludes self device id
    expect(cache1.getTaskFlowPeers('dev-linux').map((p) => p.deviceId)).toEqual(['dev-mac']);

    // Fresh cache instance reading same file
    const cache2 = createTaskFlowPeerCache({
      filePath: () => cachePath,
      nowMs: () => now,
    });
    const gbPeers = cache2.getGoalBoardPeers();
    expect(gbPeers).toHaveLength(1);
    expect(gbPeers[0].deviceId).toBe('dev-mac');
    expect(gbPeers[0].config.goals[0].id).toBe('goal-ios');
    expect(cache2.getGoalBoardPeers('dev-mac')).toEqual([]);
  });

  it('expires entries older than ttlMs (7 days default)', () => {
    const cachePath = path.join(tempDir, 'ttl-peers.json');
    let now = 1_700_000_000_000;

    const cache = createTaskFlowPeerCache({
      filePath: () => cachePath,
      nowMs: () => now,
    });

    cache.putTaskFlowPeer({
      deviceId: 'dev-old',
      deviceName: 'Old Peer',
      cachedAtMs: now,
      snapshot: makeTaskFlowSnapshot('dev-old'),
    });
    cache.putGoalBoardPeer({
      deviceId: 'dev-old',
      deviceName: 'Old Peer',
      cachedAtMs: now,
      config: makeGoalBoard(['goal-expiring']),
    });

    // Just before 7-day expiry -> still valid
    now += DEFAULT_PEER_CACHE_TTL_MS - 1;
    expect(cache.getTaskFlowPeers()).toHaveLength(1);
    expect(cache.findRemoteGoalOwner('goal-expiring')?.deviceId).toBe('dev-old');

    // At 7-day expiry -> expired in memory and on disk reload
    now += 1;
    expect(cache.getTaskFlowPeers()).toEqual([]);
    expect(cache.getGoalBoardPeers()).toEqual([]);
    expect(cache.findRemoteGoalOwner('goal-expiring')).toBeNull();

    cache.clearMemoryCache();
    expect(cache.getTaskFlowPeers()).toEqual([]);
    expect(cache.getGoalBoardPeers()).toEqual([]);
  });

  it('evicts oldest peers when exceeding maxPeers (default 24)', () => {
    const cachePath = path.join(tempDir, 'evict-peers.json');
    const baseTime = 1_700_000_000_000;

    const cache = createTaskFlowPeerCache({
      filePath: () => cachePath,
      nowMs: () => baseTime + 100_000,
    });

    for (let i = 0; i < DEFAULT_PEER_CACHE_MAX_PEERS + 3; i += 1) {
      cache.putTaskFlowPeer({
        deviceId: `dev-${i}`,
        deviceName: `Device ${i}`,
        cachedAtMs: baseTime + i * 1_000,
        snapshot: makeTaskFlowSnapshot(`dev-${i}`),
      });
    }

    const retained = cache.getTaskFlowPeers();
    expect(retained).toHaveLength(DEFAULT_PEER_CACHE_MAX_PEERS);
    const ids = new Set(retained.map((p) => p.deviceId));
    expect(ids.has('dev-0')).toBe(false);
    expect(ids.has('dev-1')).toBe(false);
    expect(ids.has('dev-2')).toBe(false);
    expect(ids.has(`dev-${DEFAULT_PEER_CACHE_MAX_PEERS + 2}`)).toBe(true);
  });

  it('finds remote goal owners, falls back to taskFlow tailscaleIp, and prefers freshest peer', () => {
    const cachePath = path.join(tempDir, 'owners.json');
    const now = 1_700_000_500_000;

    const cache = createTaskFlowPeerCache({
      filePath: () => cachePath,
      nowMs: () => now,
    });

    cache.putTaskFlowPeer({
      deviceId: 'dev-a',
      deviceName: 'Desktop A',
      cachedAtMs: now - 10_000,
      tailscaleIp: '100.64.5.1',
      snapshot: makeTaskFlowSnapshot('dev-a'),
    });
    // Goal board entry omits tailscaleIp -> should pick up from taskFlowPeers entry
    cache.putGoalBoardPeer({
      deviceId: 'dev-a',
      deviceName: 'Desktop A',
      cachedAtMs: now - 9_000,
      config: makeGoalBoard(['goal-1', 'goal-shared']),
    });
    cache.putGoalBoardPeer({
      deviceId: 'dev-b',
      deviceName: 'Laptop B',
      cachedAtMs: now - 1_000,
      tailscaleIp: '100.64.5.2',
      config: makeGoalBoard(['goal-shared']),
    });

    expect(cache.findRemoteGoalOwner('goal-1')).toEqual({
      deviceId: 'dev-a',
      deviceName: 'Desktop A',
      tailscaleIp: '100.64.5.1',
    });
    expect(cache.findRemoteGoalOwner('dev-a::goal-1')).toEqual({
      deviceId: 'dev-a',
      deviceName: 'Desktop A',
      tailscaleIp: '100.64.5.1',
    });
    expect(cache.findRemoteGoalOwner('goal-shared')).toEqual({
      deviceId: 'dev-b',
      deviceName: 'Laptop B',
      tailscaleIp: '100.64.5.2',
    });
    expect(cache.findRemoteGoalOwner('goal-missing')).toBeNull();
    expect(cache.findRemoteGoalOwner('   ')).toBeNull();
  });

  it('isolates owner switches cleanly and survives corrupt files or fs errors without throwing', () => {
    let activeOwner = 'owner-a';
    const filePath = () => path.join(tempDir, activeOwner, 'peers.v1.json');
    const now = 1_700_000_000_000;

    const cache = createTaskFlowPeerCache({ filePath, nowMs: () => now });
    cache.putTaskFlowPeer({
      deviceId: 'peer-a',
      deviceName: 'Peer A',
      cachedAtMs: now,
      snapshot: makeTaskFlowSnapshot('peer-a'),
    });
    expect(cache.getTaskFlowPeers().map((p) => p.deviceId)).toEqual(['peer-a']);

    // Switch owner -> automatically loads new owner's empty namespace
    activeOwner = 'owner-b';
    expect(cache.getTaskFlowPeers()).toEqual([]);

    // Corrupt JSON on disk -> never throws
    const corruptPath = path.join(tempDir, 'corrupt', 'peers.v1.json');
    fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
    fs.writeFileSync(corruptPath, '{not valid json', 'utf8');
    const corruptCache = createTaskFlowPeerCache({
      filePath: () => corruptPath,
      nowMs: () => now,
    });
    expect(() => corruptCache.getTaskFlowPeers()).not.toThrow();
    expect(corruptCache.getTaskFlowPeers()).toEqual([]);

    // Unwritable target (existing directory as file path) -> never crashes main process
    const dirAsFile = path.join(tempDir, 'directory-target');
    fs.mkdirSync(dirAsFile, { recursive: true });
    const unwritableCache = createTaskFlowPeerCache({
      filePath: () => dirAsFile,
      nowMs: () => now,
    });
    expect(() =>
      unwritableCache.putTaskFlowPeer({
        deviceId: 'peer-z',
        deviceName: 'Peer Z',
        cachedAtMs: now,
        snapshot: makeTaskFlowSnapshot('peer-z'),
      }),
    ).not.toThrow();
    expect(unwritableCache.getTaskFlowPeers().map((p) => p.deviceId)).toEqual(['peer-z']);
  });
});
