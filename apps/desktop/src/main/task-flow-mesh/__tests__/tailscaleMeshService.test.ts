import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyGoalItemTransition,
  createEmptyGoalBoardConfig,
  recomputeGoalGraph,
  type GoalBoardConfigV1,
  type GoalRecord,
} from '../../../shared/goalBoard.js';
import type { TaskFlowSnapshot } from '../../../shared/taskFlowGraph.js';
import { LOCAL_DATA_OWNER_ID } from '../../appSessionState.js';
import type { TaskFlowSnapshotRequest } from '../../localDb/ipc/taskFlow.js';
import type {
  GoalBoardSnapshot,
  GoalBoardTransitionStoreResult,
  GoalUpsertInput,
} from '../../maker-ipc/goalBoardStore.js';
import type { TailscaleTopology } from '../tailscaleDiscovery.js';
import {
  TAILSCALE_MESH_AUTH_HEADER,
  TAILSCALE_MESH_CHALLENGE_HEADER,
  TAILSCALE_MESH_DEVICE_ID_HEADER,
  TAILSCALE_MESH_NONCE_HEADER,
  TAILSCALE_MESH_PROTOCOL_VERSION,
  TAILSCALE_MESH_SERVER_CHALLENGE_HEADER,
  TAILSCALE_MESH_TARGET_DEVICE_ID_HEADER,
  TAILSCALE_MESH_TIMESTAMP_HEADER,
  buildMeshRequestAuthHeaders,
  collectTopologyIps,
  computeHealthResponseProof,
  computeMeshRequestSignature,
  createTailscaleTaskFlowMesh,
  type TailscaleTaskFlowMesh,
} from '../tailscaleMeshService.js';

const TEST_SECRET = 'test-account-mesh-secret-0123456789abcdef';
const WRONG_SECRET = 'wrong-account-mesh-secret-fedcba9876543210';

function rawHttpRequest(opts: {
  host: string;
  port: number;
  method: 'GET' | 'POST';
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; rawBody: Buffer }> {
  return new Promise((resolve, reject) => {
    const bodyBuf =
      opts.body === undefined
        ? undefined
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(opts.body, 'utf8');
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (bodyBuf !== undefined && !headers['Content-Length']) {
      headers['Content-Length'] = String(bodyBuf.length);
    }

    const req = http.request(
      {
        host: opts.host,
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            rawBody: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}

async function fetchHealthChallenge(port: number, clientNonce = 'a'.repeat(32)): Promise<{
  statusCode: number;
  body: Record<string, unknown>;
}> {
  const res = await rawHttpRequest({
    host: '127.0.0.1',
    port,
    method: 'GET',
    path: '/v1/health',
    headers: { [TAILSCALE_MESH_CHALLENGE_HEADER]: clientNonce },
  });
  return {
    statusCode: res.statusCode,
    body: JSON.parse(res.rawBody.toString('utf8')) as Record<string, unknown>,
  };
}

function makeServerGoalStore(deviceId: string, deviceName: string) {
  let config: GoalBoardConfigV1 = createEmptyGoalBoardConfig();

  const readLocalGoalBoard = async (): Promise<GoalBoardSnapshot> => ({
    ownerId: 'owner-cloud-1',
    config,
  });

  const upsertLocalGoal = async (
    input: GoalUpsertInput,
  ): Promise<{ config: GoalBoardConfigV1; goal: GoalRecord }> => {
    const id = input.id?.trim() || 'goal-created-1';
    const now = 1_700_000_500_000;
    const goal = recomputeGoalGraph({
      id,
      title: input.title,
      objective: input.objective ?? input.title,
      originDeviceId: deviceId,
      originDeviceName: deviceName,
      isRemote: false,
      status: input.status ?? 'active',
      exitCriteria: input.exitCriteria ?? [],
      items: (input.items ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        status: item.status ?? 'pending',
        blockedBy: item.blockedBy ?? [],
        artifactPaths: item.artifactPaths ?? [],
        ...(item.ownerRole ? { ownerRole: item.ownerRole } : {}),
        ...(item.reviewerRole ? { reviewerRole: item.reviewerRole } : {}),
        updatedAtMs: now,
      })),
      createdAtMs: now,
      updatedAtMs: now,
    });

    const exists = config.goals.some((g) => g.id === id);
    config = {
      version: 1,
      updatedAtMs: now,
      goals: exists
        ? config.goals.map((g) => (g.id === id ? goal : g))
        : [...config.goals, goal],
    };
    return { config, goal };
  };

  const transitionLocalGoalItem = async (
    input: { goalId: string } & Parameters<typeof applyGoalItemTransition>[1],
  ): Promise<GoalBoardTransitionStoreResult> => {
    const target = config.goals.find((g) => g.id === input.goalId);
    if (!target) {
      return {
        ok: false,
        errorCode: 'GOAL_NOT_FOUND',
        message: `Goal ${input.goalId} not found`,
      };
    }
    const outcome = applyGoalItemTransition(target, input, 1_700_000_600_000);
    if (!outcome.ok) return outcome;
    config = {
      version: 1,
      updatedAtMs: 1_700_000_600_000,
      goals: config.goals.map((g) => (g.id === input.goalId ? outcome.goal : g)),
    };
    return {
      ok: true,
      config,
      goal: outcome.goal,
      item: outcome.item,
      newlyUnlockedIds: outcome.newlyUnlockedIds,
    };
  };

  const removeLocalGoal = async (goalId: string): Promise<GoalBoardConfigV1> => {
    config = {
      version: 1,
      updatedAtMs: 1_700_000_700_000,
      goals: config.goals.filter((g) => g.id !== goalId),
    };
    return config;
  };

  return {
    readLocalGoalBoard,
    upsertLocalGoal,
    transitionLocalGoalItem,
    removeLocalGoal,
  };
}

describe('tailscaleMeshService', () => {
  const activeMeshes: TailscaleTaskFlowMesh[] = [];

  afterEach(async () => {
    await Promise.all(activeMeshes.splice(0).map((m) => m.stop()));
  });

  it('computes domain-separated, secret-isolated, directional HMAC proofs', () => {
    const healthA = computeHealthResponseProof({
      ownerId: 'owner-alpha',
      meshSecret: TEST_SECRET,
      serverDeviceId: 'dev-server',
      clientNonce: 'a'.repeat(32),
      serverChallenge: 'b'.repeat(32),
    });
    const healthWrongSecret = computeHealthResponseProof({
      ownerId: 'owner-alpha',
      meshSecret: WRONG_SECRET,
      serverDeviceId: 'dev-server',
      clientNonce: 'a'.repeat(32),
      serverChallenge: 'b'.repeat(32),
    });
    expect(healthA).toMatch(/^[0-9a-f]{64}$/);
    expect(healthA).not.toBe(healthWrongSecret);

    const forwardSig = computeMeshRequestSignature({
      ownerId: 'owner-alpha',
      meshSecret: TEST_SECRET,
      senderDeviceId: 'dev-a',
      targetDeviceId: 'dev-b',
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      timestampMs: 1_700_000_000_000,
      nonce: 'c'.repeat(32),
      serverChallenge: 'd'.repeat(32),
    });
    const reflectedSig = computeMeshRequestSignature({
      ownerId: 'owner-alpha',
      meshSecret: TEST_SECRET,
      senderDeviceId: 'dev-b',
      targetDeviceId: 'dev-a',
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      timestampMs: 1_700_000_000_000,
      nonce: 'c'.repeat(32),
      serverChallenge: 'd'.repeat(32),
    });
    expect(forwardSig).toMatch(/^[0-9a-f]{64}$/);
    expect(forwardSig).not.toBe(reflectedSig);
  });

  it('filters topology peers strictly to same Tailscale userId when !allowLoopbackForTests', async () => {
    const topology: TailscaleTopology = {
      available: true,
      self: {
        ip: '100.64.0.10',
        hostName: 'my-box',
        dnsName: 'my-box.ts.net',
        userId: 1001,
        online: true,
      },
      peers: [
        {
          ip: '100.64.0.11',
          hostName: 'my-laptop',
          dnsName: 'my-laptop.ts.net',
          userId: 1001,
          online: true,
          active: true,
          os: 'macOS',
        },
        {
          ip: '100.64.0.22',
          hostName: 'coworker-box',
          dnsName: 'coworker-box.ts.net',
          userId: 2002,
          online: true,
          active: true,
          os: 'linux',
        },
        {
          ip: '100.64.0.33',
          hostName: 'null-user-box',
          dnsName: 'null-user-box.ts.net',
          userId: null,
          online: true,
          active: true,
          os: 'windows',
        },
      ],
      observedAtMs: 1_700_000_000_000,
    };

    const allowedIps = collectTopologyIps(topology, false);
    expect([...allowedIps].sort()).toEqual(['100.64.0.10', '100.64.0.11']);

    // When self.userId is null, reject all peers (fail closed).
    const noSelfUserIps = collectTopologyIps(
      {
        ...topology,
        self: { ...topology.self!, userId: null },
      },
      false,
    );
    expect([...noSelfUserIps]).toEqual([]);

    // Production discoverCindyPeers skips mismatched & null userId peers before probing.
    const mesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-cloud-1',
      getSelfDeviceId: () => 'dev-self',
      getSelfDeviceName: () => 'Self',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-self',
        observedAt: 1,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-cloud-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => ({
        ...topology,
        // Keep only foreign & null userId peers so discoverCindyPeers must return immediately with 0 probes.
        peers: topology.peers.slice(1),
      }),
      allowLoopbackForTests: false,
    });
    activeMeshes.push(mesh);

    expect(await mesh.discoverCindyPeers(true)).toEqual([]);
  });

  it('serves authenticated loopback HTTP requests, gzip TaskFlow, GoalBoard, and preserves WAVE_GATE_BLOCKED', async () => {
    let serverOwner: string | null = 'owner-cloud-1';
    const now = 1_700_000_100_000;
    const collectLocalTaskFlow = vi.fn(
      async (opts?: TaskFlowSnapshotRequest): Promise<TaskFlowSnapshot> => ({
        nodes: [
          {
            id: 'session:dev-server:s-1',
            kind: 'session',
            title: opts?.includeScheduled ? 'Scheduled + Active' : 'Active Only',
            status: 'running',
            deviceId: 'dev-server',
            deviceName: 'Mac Studio',
            sessionId: 's-1',
            queuedInputCount: 3,
            createdAtMs: 1_700_000_000_000,
            updatedAtMs: 1_700_000_050_000,
          },
        ],
        edges: [],
        selfDeviceId: 'dev-server',
        selfDeviceName: 'Mac Studio',
        observedAt: 1_700_000_050_000,
        hiddenScheduledCount: opts?.includeScheduled ? 0 : 2,
      }),
    );

    const store = makeServerGoalStore('dev-server', 'Mac Studio');
    const serverTopology: TailscaleTopology = {
      available: true,
      self: {
        ip: '127.0.0.1',
        hostName: 'mac-studio',
        dnsName: 'mac-studio.ts.net',
        userId: 100,
        online: true,
      },
      peers: [
        {
          ip: '100.64.0.2',
          hostName: 'win-box',
          dnsName: 'win-box.ts.net',
          userId: 100,
          online: true,
          active: true,
          os: 'windows',
        },
      ],
      observedAtMs: now,
    };

    const serverMesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => serverOwner,
      getSelfDeviceId: () => 'dev-server',
      getSelfDeviceName: () => 'Mac Studio',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow,
      ...store,
      discoverTopology: async () => serverTopology,
      port: 0,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(serverMesh);

    expect(await serverMesh.start()).toBe(true);
    const addr = serverMesh.getListeningAddress();
    expect(addr).not.toBeNull();
    expect(addr!.host).toBe('127.0.0.1');
    expect(addr!.port).toBeGreaterThan(0);

    // 1. Challenge-response on /v1/health
    const missingChallenge = await rawHttpRequest({
      host: '127.0.0.1',
      port: addr!.port,
      method: 'GET',
      path: '/v1/health',
    });
    expect(missingChallenge.statusCode).toBe(403);
    expect(JSON.parse(missingChallenge.rawBody.toString('utf8'))).toEqual({
      ok: false,
      error: 'AUTH_REQUIRED',
    });

    const clientNonce = '1'.repeat(32);
    const healthOk = await fetchHealthChallenge(addr!.port, clientNonce);
    expect(healthOk.statusCode).toBe(200);
    const serverChallenge = String(healthOk.body.challenge ?? '');
    expect(serverChallenge).toMatch(/^[0-9a-f]{32}$/);
    expect(healthOk.body).toEqual({
      ok: true,
      protocolVersion: TAILSCALE_MESH_PROTOCOL_VERSION,
      deviceId: 'dev-server',
      deviceName: 'Mac Studio',
      challenge: serverChallenge,
      proof: computeHealthResponseProof({
        ownerId: 'owner-cloud-1',
        meshSecret: TEST_SECRET,
        serverDeviceId: 'dev-server',
        clientNonce,
        serverChallenge,
      }),
    });

    // 2. Wrong secret / signature -> 403 OWNER_MISMATCH
    const wrongSigHeaders = buildMeshRequestAuthHeaders({
      ownerId: 'owner-cloud-1',
      meshSecret: WRONG_SECRET,
      senderDeviceId: 'dev-client',
      targetDeviceId: 'dev-server',
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      timestampMs: now,
      nonce: '2'.repeat(32),
      serverChallenge,
    });
    const wrongSigRes = await rawHttpRequest({
      host: '127.0.0.1',
      port: addr!.port,
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      headers: wrongSigHeaders,
    });
    expect(wrongSigRes.statusCode).toBe(403);
    expect(JSON.parse(wrongSigRes.rawBody.toString('utf8'))).toEqual({
      ok: false,
      error: 'OWNER_MISMATCH',
    });

    // Malformed short auth header -> 403 OWNER_MISMATCH (no timingSafeEqual throw)
    const shortSigRes = await rawHttpRequest({
      host: '127.0.0.1',
      port: addr!.port,
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      headers: {
        ...wrongSigHeaders,
        [TAILSCALE_MESH_AUTH_HEADER]: 'short',
      },
    });
    expect(shortSigRes.statusCode).toBe(403);
    expect(JSON.parse(shortSigRes.rawBody.toString('utf8'))).toEqual({
      ok: false,
      error: 'OWNER_MISMATCH',
    });

    // 3. Signed-out, 'local', AND LOCAL_DATA_OWNER_ID ('local-v1') -> 403 AUTH_REQUIRED
    for (const invalidOwner of [null, 'local', LOCAL_DATA_OWNER_ID] as const) {
      serverOwner = invalidOwner;
      const blockedRes = await fetchHealthChallenge(addr!.port, clientNonce);
      expect(blockedRes.statusCode).toBe(403);
      expect(blockedRes.body).toEqual({ ok: false, error: 'AUTH_REQUIRED' });
    }
    serverOwner = 'owner-cloud-1';

    // 4. Oversized POST body (> 256 KiB) -> 413 PAYLOAD_TOO_LARGE
    const hugeBody = JSON.stringify({ title: 'x'.repeat(270 * 1024) });
    const hugeHeaders = buildMeshRequestAuthHeaders({
      ownerId: 'owner-cloud-1',
      meshSecret: TEST_SECRET,
      senderDeviceId: 'dev-client',
      targetDeviceId: 'dev-server',
      method: 'POST',
      path: '/v1/goal-board/upsert',
      timestampMs: now,
      nonce: '3'.repeat(32),
      serverChallenge,
      body: hugeBody,
    });
    const tooLargeRes = await rawHttpRequest({
      host: '127.0.0.1',
      port: addr!.port,
      method: 'POST',
      path: '/v1/goal-board/upsert',
      headers: {
        ...hugeHeaders,
        'Content-Type': 'application/json',
      },
      body: hugeBody,
    });
    expect(tooLargeRes.statusCode).toBe(413);
    expect(JSON.parse(tooLargeRes.rawBody.toString('utf8'))).toEqual({
      ok: false,
      error: 'PAYLOAD_TOO_LARGE',
    });

    // 5. Raw gzip Task Flow snapshot verification + anti-replay on same nonce
    const gzipPath = '/v1/task-flow/snapshot?includeScheduled=1&limitSessions=42';
    const gzipAuthHeaders = buildMeshRequestAuthHeaders({
      ownerId: 'owner-cloud-1',
      meshSecret: TEST_SECRET,
      senderDeviceId: 'dev-client',
      targetDeviceId: 'dev-server',
      method: 'GET',
      path: gzipPath,
      timestampMs: now,
      nonce: '4'.repeat(32),
      serverChallenge,
    });
    const gzipRes = await rawHttpRequest({
      host: '127.0.0.1',
      port: addr!.port,
      method: 'GET',
      path: gzipPath,
      headers: {
        ...gzipAuthHeaders,
        'Accept-Encoding': 'gzip',
      },
    });
    expect(gzipRes.statusCode).toBe(200);
    expect(gzipRes.headers['content-encoding']).toBe('gzip');
    const decompressed = JSON.parse(gunzipSync(gzipRes.rawBody).toString('utf8')) as TaskFlowSnapshot;
    expect(decompressed.nodes[0]?.title).toBe('Scheduled + Active');
    expect(collectLocalTaskFlow).toHaveBeenCalledWith({
      includeScheduled: true,
      includeRemote: false,
      limitSessions: 42,
    });

    // Replaying exact same signed request (same nonce) -> 403 REPLAY_DETECTED
    const replayRes = await rawHttpRequest({
      host: '127.0.0.1',
      port: addr!.port,
      method: 'GET',
      path: gzipPath,
      headers: gzipAuthHeaders,
    });
    expect(replayRes.statusCode).toBe(403);
    expect(JSON.parse(replayRes.rawBody.toString('utf8'))).toEqual({
      ok: false,
      error: 'REPLAY_DETECTED',
    });

    // 6. Client mesh end-to-end discovery, task-flow gzip fetch, goal-board fetch & writes
    const clientMesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-cloud-1',
      getSelfDeviceId: () => 'dev-client',
      getSelfDeviceName: () => 'Win Workstation',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-client',
        observedAt: 1,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-cloud-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => ({
        available: true,
        self: {
          ip: '100.64.0.2',
          hostName: 'win-box',
          dnsName: 'win-box.ts.net',
          userId: 100,
          online: true,
        },
        peers: [
          {
            ip: '127.0.0.1',
            hostName: 'mac-studio',
            dnsName: 'mac-studio.ts.net',
            userId: 100,
            online: true,
            active: true,
            os: 'macOS',
          },
        ],
        observedAtMs: now,
      }),
      peerPort: addr!.port,
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(clientMesh);

    const peers = await clientMesh.discoverCindyPeers(true);
    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({
      deviceId: 'dev-server',
      deviceName: 'Mac Studio',
      ip: '127.0.0.1',
      port: addr!.port,
    });

    const remoteFlows = await clientMesh.fetchRemoteTaskFlows({
      includeScheduled: false,
      limitSessions: 80,
    });
    expect(remoteFlows).toHaveLength(1);
    expect(remoteFlows[0]!.deviceId).toBe('dev-server');
    expect(remoteFlows[0]!.snapshot.nodes[0]?.queuedInputCount).toBe(3);

    // Remote goal upsert -> goal-board snapshot fetch -> WAVE_GATE_BLOCKED -> unlock -> remove
    const upserted = await clientMesh.writeRemoteGoal('dev-server', 'upsert', {
      id: 'goal-mesh-1',
      title: 'Ship Tailscale Mesh',
      items: [
        { id: 'A', title: 'Protocol', status: 'ready' },
        { id: 'B', title: 'Integration', status: 'pending', blockedBy: ['A'] },
      ],
    });
    expect(upserted.goal.id).toBe('goal-mesh-1');
    expect(upserted.goal.isRemote).toBe(true);
    expect(upserted.goal.originDeviceId).toBe('dev-server');

    const remoteBoards = await clientMesh.fetchRemoteGoalBoards();
    expect(remoteBoards).toHaveLength(1);
    expect(remoteBoards[0]!.config.goals.map((g) => g.id)).toEqual(['goal-mesh-1']);

    const blocked = await clientMesh.writeRemoteGoal('dev-server', 'transition', {
      goalId: 'goal-mesh-1',
      itemId: 'B',
      status: 'in_progress',
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.errorCode).toBe('WAVE_GATE_BLOCKED');
    }

    const completedA = await clientMesh.writeRemoteGoal('dev-server', 'transition', {
      goalId: 'goal-mesh-1',
      itemId: 'A',
      status: 'completed',
    });
    expect(completedA.ok).toBe(true);
    if (completedA.ok) {
      expect(completedA.newlyUnlockedIds).toEqual(['B']);
      expect(completedA.goal.items.find((i) => i.id === 'B')?.status).toBe('ready');
    }

    const afterRemove = await clientMesh.writeRemoteGoal('dev-server', 'remove', {
      goalId: 'goal-mesh-1',
    });
    expect(afterRemove.goals).toHaveLength(0);
  });

  it('prevents owner-tag harvesting on /v1/health and blocks authentication reflection attacks', async () => {
    const now = 1_700_000_200_000;
    const capturedProbeHeaders: http.IncomingHttpHeaders[] = [];

    // Malicious Tailnet peer captures every header sent during /v1/health discovery
    const evilServer = http.createServer((req, res) => {
      capturedProbeHeaders.push({ ...req.headers });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          protocolVersion: TAILSCALE_MESH_PROTOCOL_VERSION,
          deviceId: 'dev-evil',
          deviceName: 'Evil Peer',
          challenge: 'e'.repeat(32),
          proof: 'f'.repeat(64),
        }),
      );
    });
    await new Promise<void>((resolve) => evilServer.listen(0, '127.0.0.1', () => resolve()));
    const evilPort = (evilServer.address() as { port: number }).port;

    try {
      const victimMesh = createTailscaleTaskFlowMesh({
        getOwnerId: () => 'owner-victim',
        getSelfDeviceId: () => 'dev-victim',
        getSelfDeviceName: () => 'Victim Mac',
        getMeshSecret: () => TEST_SECRET,
        collectLocalTaskFlow: async () => ({
          nodes: [],
          edges: [],
          selfDeviceId: 'dev-victim',
          observedAt: now,
          hiddenScheduledCount: 0,
        }),
        readLocalGoalBoard: async () => ({
          ownerId: 'owner-victim',
          config: createEmptyGoalBoardConfig(),
        }),
        upsertLocalGoal: async () => {
          throw new Error('must not be mutated');
        },
        transitionLocalGoalItem: async () => {
          throw new Error('must not be mutated');
        },
        removeLocalGoal: async () => {
          throw new Error('must not be mutated');
        },
        discoverTopology: async () => ({
          available: true,
          self: { ip: '127.0.0.1', hostName: 'victim', dnsName: null, userId: 1, online: true },
          peers: [
            {
              ip: '127.0.0.1',
              hostName: 'evil',
              dnsName: null,
              userId: 1,
              online: true,
              active: true,
              os: 'linux',
            },
          ],
          observedAtMs: now,
        }),
        port: 0,
        peerPort: evilPort,
        bindHostOverride: '127.0.0.1',
        allowLoopbackForTests: true,
        nowMs: () => now,
      });
      activeMeshes.push(victimMesh);
      expect(await victimMesh.start()).toBe(true);
      const victimPort = victimMesh.getListeningAddress()!.port;

      // Victim discovers peers -> probes evilServer, rejects invalid proof
      // Note: peer ip === self.ip in above topology; use distinct self ip for discovery probe
      const victimClient = createTailscaleTaskFlowMesh({
        getOwnerId: () => 'owner-victim',
        getSelfDeviceId: () => 'dev-victim',
        getSelfDeviceName: () => 'Victim Mac',
        getMeshSecret: () => TEST_SECRET,
        collectLocalTaskFlow: async () => ({
          nodes: [],
          edges: [],
          selfDeviceId: 'dev-victim',
          observedAt: now,
          hiddenScheduledCount: 0,
        }),
        readLocalGoalBoard: async () => ({
          ownerId: 'owner-victim',
          config: createEmptyGoalBoardConfig(),
        }),
        upsertLocalGoal: async () => {
          throw new Error('unused');
        },
        transitionLocalGoalItem: async () => {
          throw new Error('unused');
        },
        removeLocalGoal: async () => createEmptyGoalBoardConfig(),
        discoverTopology: async () => ({
          available: true,
          self: { ip: '100.64.0.50', hostName: 'victim', dnsName: null, userId: 1, online: true },
          peers: [
            {
              ip: '127.0.0.1',
              hostName: 'evil',
              dnsName: null,
              userId: 1,
              online: true,
              active: true,
              os: 'linux',
            },
          ],
          observedAtMs: now,
        }),
        peerPort: evilPort,
        allowLoopbackForTests: true,
        nowMs: () => now,
      });
      activeMeshes.push(victimClient);

      expect(await victimClient.discoverCindyPeers(true)).toEqual([]);
      expect(capturedProbeHeaders).toHaveLength(1);
      const probed = capturedProbeHeaders[0]!;
      expect(probed[TAILSCALE_MESH_CHALLENGE_HEADER]).toMatch(/^[0-9a-f]{32}$/);
      // MUST NOT broadcast any static owner tag, auth signature, or device identity on /v1/health!
      expect(probed['x-cindy-owner-tag']).toBeUndefined();
      expect(probed[TAILSCALE_MESH_AUTH_HEADER]).toBeUndefined();
      expect(probed[TAILSCALE_MESH_DEVICE_ID_HEADER]).toBeUndefined();
      expect(probed[TAILSCALE_MESH_TARGET_DEVICE_ID_HEADER]).toBeUndefined();

      // Replaying captured /v1/health probe headers against victim's snapshot endpoint fails with 403
      const replayProbeRes = await rawHttpRequest({
        host: '127.0.0.1',
        port: victimPort,
        method: 'GET',
        path: '/v1/goal-board/snapshot',
        headers: {
          [TAILSCALE_MESH_CHALLENGE_HEADER]: String(probed[TAILSCALE_MESH_CHALLENGE_HEADER]),
        },
      });
      expect(replayProbeRes.statusCode).toBe(403);

      // Even if a peer captures a genuinely signed directional request sent FROM dev-victim TO dev-other,
      // reflecting those headers back to dev-victim's listener MUST fail with 403!
      const victimHealth = await fetchHealthChallenge(victimPort, '7'.repeat(32));
      const victimChallenge = String(victimHealth.body.challenge ?? '');
      const outboundHeadersFromVictim = buildMeshRequestAuthHeaders({
        ownerId: 'owner-victim',
        meshSecret: TEST_SECRET,
        senderDeviceId: 'dev-victim',
        targetDeviceId: 'dev-other',
        method: 'GET',
        path: '/v1/goal-board/snapshot',
        timestampMs: now,
        nonce: '8'.repeat(32),
        serverChallenge: victimChallenge,
      });
      const reflectedRes = await rawHttpRequest({
        host: '127.0.0.1',
        port: victimPort,
        method: 'GET',
        path: '/v1/goal-board/snapshot',
        headers: outboundHeadersFromVictim,
      });
      expect(reflectedRes.statusCode).toBe(403);
      expect(JSON.parse(reflectedRes.rawBody.toString('utf8'))).toEqual({
        ok: false,
        error: 'OWNER_MISMATCH',
      });
    } finally {
      await new Promise<void>((resolve) => evilServer.close(() => resolve()));
    }
  });

  it('fails closed without meshSecret or verified peer allowlist, and enforces device-link allowlist when configured', async () => {
    const now = 1_700_000_300_000;
    const baseTopology: TailscaleTopology = {
      available: true,
      self: { ip: '127.0.0.1', hostName: 'host', dnsName: null, userId: 1, online: true },
      peers: [],
      observedAtMs: now,
    };

    // 1. Neither getMeshSecret nor getVerifiedPeerDeviceIds -> fail closed (403 AUTH_REQUIRED)
    const unconfiguredMesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-cloud-1',
      getSelfDeviceId: () => 'dev-server',
      getSelfDeviceName: () => 'Server',
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-server',
        observedAt: now,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-cloud-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => baseTopology,
      port: 0,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(unconfiguredMesh);
    expect(await unconfiguredMesh.start()).toBe(true);
    const unconfiguredPort = unconfiguredMesh.getListeningAddress()!.port;
    const unconfiguredHealth = await fetchHealthChallenge(unconfiguredPort);
    expect(unconfiguredHealth.statusCode).toBe(403);
    expect(unconfiguredHealth.body).toEqual({ ok: false, error: 'AUTH_REQUIRED' });

    // 2. Device-link verified device allowlist (no meshSecret): only allowlisted deviceIds pass
    const allowlistedServer = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-cloud-1',
      getSelfDeviceId: () => 'dev-server',
      getSelfDeviceName: () => 'Server',
      getVerifiedPeerDeviceIds: () => new Set(['dev-trusted']),
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-server',
        observedAt: now,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-cloud-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => baseTopology,
      port: 0,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(allowlistedServer);
    expect(await allowlistedServer.start()).toBe(true);
    const allowPort = allowlistedServer.getListeningAddress()!.port;

    const health = await fetchHealthChallenge(allowPort);
    expect(health.statusCode).toBe(200);
    const challenge = String(health.body.challenge ?? '');

    // Untrusted deviceId rejected with 403 PEER_NOT_VERIFIED
    const rogueHeaders = buildMeshRequestAuthHeaders({
      ownerId: 'owner-cloud-1',
      senderDeviceId: 'dev-rogue',
      targetDeviceId: 'dev-server',
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      timestampMs: now,
      nonce: 'a'.repeat(32),
      serverChallenge: challenge,
    });
    const rogueRes = await rawHttpRequest({
      host: '127.0.0.1',
      port: allowPort,
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      headers: rogueHeaders,
    });
    expect(rogueRes.statusCode).toBe(403);
    expect(JSON.parse(rogueRes.rawBody.toString('utf8'))).toEqual({
      ok: false,
      error: 'PEER_NOT_VERIFIED',
    });

    // Trusted deviceId succeeds with 200
    const trustedHeaders = buildMeshRequestAuthHeaders({
      ownerId: 'owner-cloud-1',
      senderDeviceId: 'dev-trusted',
      targetDeviceId: 'dev-server',
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      timestampMs: now,
      nonce: 'b'.repeat(32),
      serverChallenge: challenge,
    });
    const trustedRes = await rawHttpRequest({
      host: '127.0.0.1',
      port: allowPort,
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      headers: trustedHeaders,
    });
    expect(trustedRes.statusCode).toBe(200);
  });

  it('re-verifies owner after async body/snapshot awaits, skips binding without cloud owner, and awaits listeningPromise in stop()', async () => {
    const now = 1_700_000_400_000;
    let currentOwner: string | null = LOCAL_DATA_OWNER_ID;

    // 1. Local mode ('local-v1') skips binding and never starts server
    const localMesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => currentOwner,
      getSelfDeviceId: () => 'dev-server',
      getSelfDeviceName: () => 'Server',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-server',
        observedAt: now,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: currentOwner,
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => ({
        available: true,
        self: { ip: '127.0.0.1', hostName: 'srv', dnsName: null, userId: 1, online: true },
        peers: [],
        observedAtMs: now,
      }),
      port: 0,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(localMesh);
    expect(await localMesh.start()).toBe(false);
    expect(localMesh.isListening()).toBe(false);

    // 2. Switching to cloud owner allows binding; switching back to local closes server on ensureListening()
    currentOwner = 'owner-A';
    expect(await localMesh.start()).toBe(true);
    expect(localMesh.isListening()).toBe(true);
    currentOwner = LOCAL_DATA_OWNER_ID;
    expect(await localMesh.ensureListening()).toBe(false);
    expect(localMesh.isListening()).toBe(false);

    // 3. Mid-request owner switch during POST body streaming & snapshot read returns 403 and blocks mutation
    currentOwner = 'owner-A';
    const upsertSpy = vi.fn(async () => ({
      config: createEmptyGoalBoardConfig(),
      goal: recomputeGoalGraph({
        id: 'g1',
        title: 'should not commit',
        objective: 'x',
        status: 'active',
        exitCriteria: [],
        items: [],
        createdAtMs: now,
        updatedAtMs: now,
      }),
    }));
    let releaseRead!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let resolveSnapshot!: (snap: GoalBoardSnapshot) => void;
    const raceMesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => currentOwner,
      getSelfDeviceId: () => 'dev-server',
      getSelfDeviceName: () => 'Server',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-server',
        observedAt: now,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: () => {
        releaseRead();
        return new Promise<GoalBoardSnapshot>((resolve) => {
          resolveSnapshot = resolve;
        });
      },
      upsertLocalGoal: upsertSpy,
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => ({
        available: true,
        self: { ip: '127.0.0.1', hostName: 'srv', dnsName: null, userId: 1, online: true },
        peers: [],
        observedAtMs: now,
      }),
      port: 0,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(raceMesh);
    expect(await raceMesh.start()).toBe(true);
    const racePort = raceMesh.getListeningAddress()!.port;

    const health = await fetchHealthChallenge(racePort);
    const challenge = String(health.body.challenge ?? '');

    // Stream POST body in two chunks and switch owner before final chunk arrives
    const postPayload = JSON.stringify({ title: 'Account A Mutation' });
    const postHeaders = buildMeshRequestAuthHeaders({
      ownerId: 'owner-A',
      meshSecret: TEST_SECRET,
      senderDeviceId: 'dev-client',
      targetDeviceId: 'dev-server',
      method: 'POST',
      path: '/v1/goal-board/upsert',
      timestampMs: now,
      nonce: 'c'.repeat(32),
      serverChallenge: challenge,
      body: postPayload,
    });
    const postStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: racePort,
          method: 'POST',
          path: '/v1/goal-board/upsert',
          headers: {
            ...postHeaders,
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(postPayload)),
          },
          agent: false,
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.write(postPayload.slice(0, 8));
      setTimeout(() => {
        currentOwner = 'owner-B';
        req.end(postPayload.slice(8));
      }, 20);
    });
    expect(postStatus).toBe(403);
    expect(upsertSpy).not.toHaveBeenCalled();

    // Mid-snapshot-read owner switch returns 403 and never leaks Account B's snapshot to Account A caller
    currentOwner = 'owner-A';
    const health2 = await fetchHealthChallenge(racePort);
    const challenge2 = String(health2.body.challenge ?? '');
    const snapHeaders = buildMeshRequestAuthHeaders({
      ownerId: 'owner-A',
      meshSecret: TEST_SECRET,
      senderDeviceId: 'dev-client',
      targetDeviceId: 'dev-server',
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      timestampMs: now,
      nonce: 'd'.repeat(32),
      serverChallenge: challenge2,
    });
    const snapReqPromise = rawHttpRequest({
      host: '127.0.0.1',
      port: racePort,
      method: 'GET',
      path: '/v1/goal-board/snapshot',
      headers: snapHeaders,
    });
    await readStarted;
    currentOwner = 'owner-B';
    resolveSnapshot({ ownerId: 'owner-A', config: createEmptyGoalBoardConfig() });
    const snapRes = await snapReqPromise;
    expect(snapRes.statusCode).toBe(403);

    // 4. stop() awaits an in-flight listeningPromise and leaves no bound socket behind
    let resolveTopo!: (t: TailscaleTopology) => void;
    const delayedMesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-A',
      getSelfDeviceId: () => 'dev-delayed',
      getSelfDeviceName: () => 'Delayed',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-delayed',
        observedAt: now,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-A',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: () =>
        new Promise<TailscaleTopology>((resolve) => {
          resolveTopo = resolve;
        }),
      port: 0,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(delayedMesh);

    const startPromise = delayedMesh.start();
    let stopResolved = false;
    const stopPromise = delayedMesh.stop().then(() => {
      stopResolved = true;
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(stopResolved).toBe(false);

    resolveTopo({
      available: true,
      self: { ip: '127.0.0.1', hostName: 'delayed', dnsName: null, userId: 1, online: true },
      peers: [],
      observedAtMs: now,
    });

    expect(await startPromise).toBe(false);
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(delayedMesh.isListening()).toBe(false);
  });

  it('rejects non-tailnet IPs with 403 PEER_NOT_IN_TAILNET and throttles topology refreshes to 1/5s', async () => {
    const nowInit = 10_000;
    // Case A: allowLoopbackForTests is false -> 127.0.0.1 fails CGNAT 100.64.0.0/10 check immediately.
    const strictMesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-net-1',
      getSelfDeviceId: () => 'dev-strict',
      getSelfDeviceName: () => 'Strict Host',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-strict',
        observedAt: 1,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-net-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => ({
        available: true,
        self: { ip: '100.64.0.10', hostName: 'strict', dnsName: null, userId: 1, online: true },
        peers: [],
        observedAtMs: 1,
      }),
      port: 0,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: false,
      nowMs: () => nowInit,
    });
    activeMeshes.push(strictMesh);

    expect(await strictMesh.start()).toBe(true);
    const strictAddr = strictMesh.getListeningAddress()!;

    const rejectedLoopback = await fetchHealthChallenge(strictAddr.port);
    expect(rejectedLoopback.statusCode).toBe(403);
    expect(rejectedLoopback.body).toEqual({
      ok: false,
      error: 'PEER_NOT_IN_TAILNET',
    });

    // Case B: allowLoopbackForTests is true, but 127.0.0.1 is NOT in Tailnet topology ->
    // refreshes topology once (throttled to 1/5s) and rejects with PEER_NOT_IN_TAILNET.
    let now = 10_000;
    const discoverSpy = vi.fn(
      async (): Promise<TailscaleTopology> => ({
        available: true,
        self: { ip: '100.64.0.10', hostName: 'host', dnsName: null, userId: 1, online: true },
        peers: [
          {
            ip: '100.64.0.11',
            hostName: 'peer',
            dnsName: null,
            userId: 1,
            online: true,
            active: true,
            os: 'linux',
          },
        ],
        observedAtMs: now,
      }),
    );

    const missingPeerMesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-net-1',
      getSelfDeviceId: () => 'dev-host',
      getSelfDeviceName: () => 'Host',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-host',
        observedAt: 1,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-net-1',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: discoverSpy,
      port: 0,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(missingPeerMesh);

    expect(await missingPeerMesh.start()).toBe(true);
    expect(discoverSpy).toHaveBeenCalledTimes(1);
    const missingAddr = missingPeerMesh.getListeningAddress()!;

    const miss1 = await fetchHealthChallenge(missingAddr.port);
    expect(miss1.statusCode).toBe(403);
    expect(miss1.body).toEqual({
      ok: false,
      error: 'PEER_NOT_IN_TAILNET',
    });
    expect(discoverSpy).toHaveBeenCalledTimes(2);

    now += 1_000;
    const miss2 = await fetchHealthChallenge(missingAddr.port);
    expect(miss2.statusCode).toBe(403);
    expect(discoverSpy).toHaveBeenCalledTimes(2);

    now += 5_000;
    const miss3 = await fetchHealthChallenge(missingAddr.port);
    expect(miss3.statusCode).toBe(403);
    expect(discoverSpy).toHaveBeenCalledTimes(3);
  });

  it('negatively caches mismatched-owner peers for 120s, handles EADDRINUSE gracefully, and blocks 0.0.0.0 bind', async () => {
    let now = 500_000;
    let probeCount = 0;

    const foreignServer = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-foreign',
      getSelfDeviceId: () => 'dev-foreign',
      getSelfDeviceName: () => 'Foreign Mac',
      getMeshSecret: () => WRONG_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-foreign',
        observedAt: 1,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-foreign',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => ({
        available: true,
        self: { ip: '127.0.0.1', hostName: 'foreign', dnsName: null, userId: 2, online: true },
        peers: [],
        observedAtMs: now,
      }),
      port: 0,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(foreignServer);
    expect(await foreignServer.start()).toBe(true);
    const foreignPort = foreignServer.getListeningAddress()!.port;

    // 1. EADDRINUSE on same host + port does not throw
    const colliding = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-mine',
      getSelfDeviceId: () => 'dev-mine',
      getSelfDeviceName: () => 'Mine',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-mine',
        observedAt: 1,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-mine',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => ({
        available: true,
        self: { ip: '127.0.0.1', hostName: 'mine', dnsName: null, userId: 1, online: true },
        peers: [],
        observedAtMs: now,
      }),
      port: foreignPort,
      bindHostOverride: '127.0.0.1',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(colliding);
    expect(await colliding.start()).toBe(false);
    expect(colliding.isListening()).toBe(false);

    // 2. Refuses unsafe 0.0.0.0 bindHostOverride
    const unsafeMesh = createTailscaleTaskFlowMesh({
      getOwnerId: () => 'owner-mine',
      getSelfDeviceId: () => 'dev-unsafe',
      getSelfDeviceName: () => 'Unsafe',
      getMeshSecret: () => TEST_SECRET,
      collectLocalTaskFlow: async () => ({
        nodes: [],
        edges: [],
        selfDeviceId: 'dev-unsafe',
        observedAt: 1,
        hiddenScheduledCount: 0,
      }),
      readLocalGoalBoard: async () => ({
        ownerId: 'owner-mine',
        config: createEmptyGoalBoardConfig(),
      }),
      upsertLocalGoal: async () => {
        throw new Error('unused');
      },
      transitionLocalGoalItem: async () => {
        throw new Error('unused');
      },
      removeLocalGoal: async () => createEmptyGoalBoardConfig(),
      discoverTopology: async () => ({
        available: true,
        self: { ip: '100.64.0.5', hostName: 'unsafe', dnsName: null, userId: 1, online: true },
        peers: [],
        observedAtMs: now,
      }),
      port: 0,
      bindHostOverride: '0.0.0.0',
      allowLoopbackForTests: true,
      nowMs: () => now,
    });
    activeMeshes.push(unsafeMesh);
    expect(await unsafeMesh.start()).toBe(false);

    // 3. Negative peer cache prevents re-probing mismatched-owner IP for 120s
    const countServer = http.createServer((_req, res) => {
      probeCount += 1;
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'OWNER_MISMATCH' }));
    });
    await new Promise<void>((resolve) => countServer.listen(0, '127.0.0.1', () => resolve()));
    const countPort = (countServer.address() as { port: number }).port;

    try {
      const client = createTailscaleTaskFlowMesh({
        getOwnerId: () => 'owner-mine',
        getSelfDeviceId: () => 'dev-mine',
        getSelfDeviceName: () => 'Mine',
        getMeshSecret: () => TEST_SECRET,
        collectLocalTaskFlow: async () => ({
          nodes: [],
          edges: [],
          selfDeviceId: 'dev-mine',
          observedAt: 1,
          hiddenScheduledCount: 0,
        }),
        readLocalGoalBoard: async () => ({
          ownerId: 'owner-mine',
          config: createEmptyGoalBoardConfig(),
        }),
        upsertLocalGoal: async () => {
          throw new Error('unused');
        },
        transitionLocalGoalItem: async () => {
          throw new Error('unused');
        },
        removeLocalGoal: async () => createEmptyGoalBoardConfig(),
        discoverTopology: async () => ({
          available: true,
          self: { ip: '100.64.0.99', hostName: 'mine', dnsName: null, userId: 1, online: true },
          peers: [
            {
              ip: '127.0.0.1',
              hostName: 'foreign',
              dnsName: null,
              userId: 1,
              online: true,
              active: true,
              os: 'macOS',
            },
          ],
          observedAtMs: now,
        }),
        peerPort: countPort,
        allowLoopbackForTests: true,
        nowMs: () => now,
      });
      activeMeshes.push(client);

      expect(await client.discoverCindyPeers(false)).toEqual([]);
      expect(probeCount).toBe(1);

      now += 60_000;
      expect(await client.discoverCindyPeers(false)).toEqual([]);
      expect(probeCount).toBe(1);

      now += 65_000;
      expect(await client.discoverCindyPeers(false)).toEqual([]);
      expect(probeCount).toBe(2);
    } finally {
      await new Promise<void>((resolve) => countServer.close(() => resolve()));
    }
  });
});
