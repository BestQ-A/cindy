import crypto from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import type { TaskFlowEdge, TaskFlowNode, TaskFlowSnapshot } from '../../../shared/taskFlowGraph.js';
import {
  MAX_TASK_FLOW_EDGES,
  MAX_TASK_FLOW_NODES,
  MAX_TASK_FLOW_STEPS_PER_NODE,
  MAX_TASK_FLOW_WIRE_GZ_BASE64_BYTES,
  TASK_FLOW_WIRE_FORMAT,
  decodeTaskFlowWireSnapshot,
  encodeTaskFlowWireSnapshot,
  sanitizeRemoteGoalBoardSnapshot,
} from '../wireCodec.js';

function makeNode(overrides: Partial<TaskFlowNode> & { id: string }): TaskFlowNode {
  return {
    kind: 'session',
    title: `Task ${overrides.id}`,
    status: 'completed',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_001_000,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<TaskFlowSnapshot> = {}): TaskFlowSnapshot {
  return {
    nodes: [],
    edges: [],
    selfDeviceId: 'dev-remote',
    selfDeviceName: 'Remote Mac',
    observedAt: 1_700_000_100_000,
    hiddenScheduledCount: 2,
    ...overrides,
  };
}

describe('wireCodec', () => {
  it('round-trips gzipped TaskFlowSnapshot preserving rich telemetry and offline flags', async () => {
    const richNode = makeNode({
      id: 'session:dev-remote:s-1',
      title: 'Deploy mesh service',
      subtitle: 'Ops Bot',
      status: 'running',
      source: 'chat',
      deviceId: 'dev-remote',
      deviceName: 'Remote Mac',
      botId: 'bot-1',
      botName: 'Ops Bot',
      botAvatar: '🚀',
      folderId: 'folder-ops',
      folderBreadcrumb: ['Platform', 'Ops'],
      sessionId: 's-1',
      parentNodeId: 'bot:dev-remote:bot-1',
      progressPct: 67,
      stepCounts: { completed: 2, total: 3 },
      startedAtMs: 1_700_000_000_500,
      updatedAtMs: 1_700_000_050_000,
      isCrossDevice: true,
      isPlaceholder: true,
      isOfflineCached: true,
      latestActivitySummary: 'Running vitest suite',
      lastErrorSummary: 'Transient retry on port 9000',
      queuedInputCount: 3,
      internalSteps: [
        {
          stepId: 'step-1',
          content: 'Build package',
          status: 'completed',
          blocks: ['step-2'],
          owner: 'builder',
          createdAtMs: 1_700_000_000_500,
          completedAtMs: 1_700_000_010_000,
        },
        {
          stepId: 'step-2',
          content: 'Run verification',
          status: 'in_progress',
          blockedBy: ['step-1'],
          startedAtMs: 1_700_000_010_500,
          updatedAtMs: 1_700_000_040_000,
        },
      ],
    });

    const edge: TaskFlowEdge = {
      id: 'edge-1',
      from: 'bot:dev-remote:bot-1',
      to: 'session:dev-remote:s-1',
      kind: 'delegated',
      label: '委派',
      timestampMs: 1_700_000_000_500,
      count: 2,
      isCrossDevice: true,
    };

    const original = makeSnapshot({ nodes: [richNode], edges: [edge] });
    const envelope = await encodeTaskFlowWireSnapshot(original);
    expect(envelope.format).toBe(TASK_FLOW_WIRE_FORMAT);
    expect('snapshotGz' in envelope).toBe(true);

    const decoded = await decodeTaskFlowWireSnapshot(envelope, 'fallback-dev', 'Fallback PC');
    expect(decoded).not.toBeNull();
    expect(decoded?.nodes).toHaveLength(1);
    const node = decoded!.nodes[0];
    expect(node.latestActivitySummary).toBe('Running vitest suite');
    expect(node.lastErrorSummary).toBe('Transient retry on port 9000');
    expect(node.queuedInputCount).toBe(3);
    expect(node.progressPct).toBe(67);
    expect(node.stepCounts).toEqual({ completed: 2, total: 3 });
    expect(node.isCrossDevice).toBe(true);
    expect(node.isPlaceholder).toBe(true);
    expect(node.isOfflineCached).toBe(true);
    expect(node.internalSteps).toHaveLength(2);
    expect(node.internalSteps?.[0].blocks).toEqual(['step-2']);
    expect(node.internalSteps?.[1].blockedBy).toEqual(['step-1']);
    expect(decoded?.edges).toEqual([edge]);
    expect(decoded?.hiddenScheduledCount).toBe(2);
  });

  it('decodes plain envelopes and legacy raw TaskFlowSnapshot objects', async () => {
    const snap = makeSnapshot({
      selfDeviceId: null,
      selfDeviceName: null,
      nodes: [makeNode({ id: 'n-1', deviceId: '', deviceName: '' })],
    });

    const fromPlainEnvelope = await decodeTaskFlowWireSnapshot(
      { format: TASK_FLOW_WIRE_FORMAT, snapshot: snap },
      'peer-1',
      'Peer One',
    );
    expect(fromPlainEnvelope?.selfDeviceId).toBe('peer-1');
    expect(fromPlainEnvelope?.selfDeviceName).toBe('Peer One');
    expect(fromPlainEnvelope?.nodes[0].deviceId).toBe('peer-1');
    expect(fromPlainEnvelope?.nodes[0].deviceName).toBe('Peer One');

    const fromRaw = await decodeTaskFlowWireSnapshot(snap, 'peer-2', 'Peer Two');
    expect(fromRaw?.selfDeviceId).toBe('peer-2');
    expect(fromRaw?.nodes).toHaveLength(1);

    expect(await decodeTaskFlowWireSnapshot({ format: 'unknown-v9', snapshot: snap }, 'p')).toBeNull();
    expect(await decodeTaskFlowWireSnapshot({ format: TASK_FLOW_WIRE_FORMAT, snapshotGz: '!!!not-gzip!!!' }, 'p')).toBeNull();
    expect(await decodeTaskFlowWireSnapshot(null, 'p')).toBeNull();
    expect(await decodeTaskFlowWireSnapshot({}, 'p')).toBeNull();
  });

  it('rejects zip bombs exceeding the 24 MiB decompressed cap', async () => {
    const inflatedBomb = Buffer.alloc(25 * 1024 * 1024, 'a');
    const bombGz = gzipSync(inflatedBomb).toString('base64');

    const decoded = await decodeTaskFlowWireSnapshot(
      { format: TASK_FLOW_WIRE_FORMAT, snapshotGz: bombGz },
      'evil-peer',
      'Evil Peer',
    );
    expect(decoded).toBeNull();
  });

  it('enforces max 600 nodes, max 2000 edges, max 60 steps/node, and strips invalid entries', async () => {
    const manySteps = Array.from({ length: 85 }, (_, i) => ({
      stepId: `st-${i}`,
      content: `Step ${i}`,
      status: i % 2 === 0 ? 'completed' : 'pending',
    }));

    const nodes = [
      // Invalid node (missing title) should be dropped
      { id: 'bad-1', kind: 'session', title: '', status: 'running', createdAtMs: 1, updatedAtMs: 2 },
      // Valid node with excess steps, out-of-range progress/stepCounts, and invalid status
      {
        ...makeNode({
          id: 'n-0',
          progressPct: 250,
          stepCounts: { completed: 99, total: 10 },
          queuedInputCount: -5,
        }),
        status: 'bogus_status',
        internalSteps: manySteps,
      },
      ...Array.from({ length: 650 }, (_, i) => makeNode({ id: `n-${i + 1}` })),
    ];

    const edges = [
      // Self-loop should be dropped
      { id: 'self', from: 'n-0', to: 'n-0', kind: 'delegated' },
      // Unknown kind should be dropped
      { id: 'bad-kind', from: 'n-0', to: 'n-1', kind: 'teleport' },
      ...Array.from({ length: 2200 }, (_, i) => ({
        id: `e-${i}`,
        from: `n-${i % 100}`,
        to: `n-${(i % 100) + 1}`,
        kind: 'handoff',
      })),
    ];

    const decoded = await decodeTaskFlowWireSnapshot(
      { format: TASK_FLOW_WIRE_FORMAT, snapshot: { nodes, edges, observedAt: 1000 } },
      'peer-cap',
      'Peer Cap',
    );

    expect(decoded).not.toBeNull();
    expect(decoded!.nodes).toHaveLength(MAX_TASK_FLOW_NODES);
    expect(decoded!.edges).toHaveLength(MAX_TASK_FLOW_EDGES);

    const first = decoded!.nodes[0];
    expect(first.id).toBe('n-0');
    expect(first.status).toBe('idle');
    expect(first.progressPct).toBe(100);
    expect(first.stepCounts).toEqual({ completed: 10, total: 10 });
    expect(first.queuedInputCount).toBeUndefined();
    expect(first.internalSteps).toHaveLength(MAX_TASK_FLOW_STEPS_PER_NODE);
  });

  it('progressively trims oldest completed/isolated nodes when encoded base64 exceeds 1_450_000 bytes', async () => {
    const runningNode = makeNode({
      id: 'running-hot',
      status: 'running',
      updatedAtMs: 1_700_000_000_000,
      latestActivitySummary: 'Active critical job',
    });
    const connectedCompleted = makeNode({
      id: 'connected-done',
      status: 'completed',
      updatedAtMs: 1_700_999_999_999,
    });

    // Generate incompressible random payloads so gzip exceeds 1_450_000 base64 bytes
    const heavyNodes: TaskFlowNode[] = [runningNode, connectedCompleted];
    const edges: TaskFlowEdge[] = [
      { id: 'keep-edge', from: 'running-hot', to: 'connected-done', kind: 'delegated' },
    ];

    // 180 completed isolated nodes (trimmed first, oldest first)
    for (let i = 0; i < 180; i += 1) {
      heavyNodes.push(
        makeNode({
          id: `old-iso-${i}`,
          status: 'completed',
          updatedAtMs: 1_700_000_000_000 + i,
          latestActivitySummary: crypto.randomBytes(3600).toString('base64'),
        }),
      );
    }

    // 220 completed connected chain nodes (oldest chain nodes trimmed next -> drops their edges)
    for (let i = 0; i < 220; i += 1) {
      heavyNodes.push(
        makeNode({
          id: `chain-${i}`,
          status: 'completed',
          updatedAtMs: 1_700_000_000_000 + i,
          latestActivitySummary: crypto.randomBytes(3600).toString('base64'),
        }),
      );
      if (i > 0) {
        edges.push({
          id: `chain-edge-${i}`,
          from: `chain-${i - 1}`,
          to: `chain-${i}`,
          kind: 'handoff',
        });
      }
    }

    const oversized = makeSnapshot({ nodes: heavyNodes, edges });
    const envelope = await encodeTaskFlowWireSnapshot(oversized);

    expect(envelope.format).toBe(TASK_FLOW_WIRE_FORMAT);
    expect('snapshotGz' in envelope).toBe(true);
    if ('snapshotGz' in envelope) {
      expect(Buffer.byteLength(envelope.snapshotGz, 'utf8')).toBeLessThanOrEqual(
        MAX_TASK_FLOW_WIRE_GZ_BASE64_BYTES,
      );
    }

    const decoded = await decodeTaskFlowWireSnapshot(envelope, 'dev-remote', 'Remote Mac');
    expect(decoded).not.toBeNull();
    expect(decoded!.nodes.length).toBeLessThan(heavyNodes.length);
    const ids = new Set(decoded!.nodes.map((n) => n.id));
    expect(ids.has('running-hot')).toBe(true);
    expect(ids.has('connected-done')).toBe(true);
    // Oldest isolated completed node must be trimmed
    expect(ids.has('old-iso-0')).toBe(false);
    // Oldest connected completed chain node must also be trimmed under >1.45MB pressure
    expect(ids.has('chain-0')).toBe(false);
    // Edges referencing trimmed nodes must be filtered out; retained edges stay valid
    expect(decoded!.edges.some((e) => e.id === 'keep-edge')).toBe(true);
    expect(decoded!.edges.some((e) => e.id === 'chain-edge-1')).toBe(false);
    expect(decoded!.edges.every((e) => ids.has(e.from) && ids.has(e.to))).toBe(true);
  });

  describe('sanitizeRemoteGoalBoardSnapshot', () => {
    it('normalizes GoalBoardConfigV1 and wrapped snapshots and stamps remote device metadata', () => {
      const raw = {
        ownerId: 'owner-1',
        config: {
          version: 1,
          updatedAtMs: 1_700_000_500_000,
          goals: [
            {
              id: 'goal-alpha',
              title: 'Ship Cross-Device Mesh',
              objective: 'Sync goals across Mac and Windows',
              status: 'active',
              exitCriteria: ['All tests pass', 'All tests pass'],
              items: [
                { id: 'w1', title: 'Codec', status: 'completed', blockedBy: [], updatedAtMs: 100 },
                { id: 'w2', title: 'Cache', status: 'pending', blockedBy: ['w1'], updatedAtMs: 200 },
              ],
              createdAtMs: 100,
              updatedAtMs: 200,
            },
          ],
        },
      };

      const sanitized = sanitizeRemoteGoalBoardSnapshot(raw, 'dev-mac', 'MacBook Pro');
      expect(sanitized).not.toBeNull();
      expect(sanitized!.version).toBe(1);
      expect(sanitized!.goals).toHaveLength(1);
      const goal = sanitized!.goals[0];
      expect(goal.id).toBe('goal-alpha');
      expect(goal.originDeviceId).toBe('dev-mac');
      expect(goal.originDeviceName).toBe('MacBook Pro');
      // `recomputeGoalGraph` automatically promoted w2 from pending -> ready because w1 is completed
      expect(goal.items.find((i) => i.id === 'w2')?.status).toBe('ready');
      expect(goal.exitCriteria).toEqual(['All tests pass']);
    });

    it('returns null for malformed inputs or unsupported versions', () => {
      expect(sanitizeRemoteGoalBoardSnapshot(null, 'dev-1')).toBeNull();
      expect(sanitizeRemoteGoalBoardSnapshot('invalid', 'dev-1')).toBeNull();
      expect(sanitizeRemoteGoalBoardSnapshot({}, 'dev-1')).toBeNull();
      expect(sanitizeRemoteGoalBoardSnapshot({ version: 2, goals: [] }, 'dev-1')).toBeNull();
    });
  });
});
