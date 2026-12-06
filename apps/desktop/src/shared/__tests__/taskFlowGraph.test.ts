import { describe, expect, it } from 'vitest';
import {
  buildTaskFlowSwimlanes,
  canonicalizeSessionNodeId,
  computeLineage,
  filterTaskFlowGraph,
  layoutTaskFlowDag,
  mergeTaskFlowSnapshots,
  type TaskFlowPeerStatus,
  type TaskFlowSnapshot,
} from '../taskFlowGraph';

describe('taskFlowGraph engine', () => {
  it('merges cross-device snapshots and replaces placeholder target nodes with authoritative remote nodes', () => {
    const localSnapshot: TaskFlowSnapshot = {
      selfDeviceId: 'dev-local',
      selfDeviceName: 'Local-PC',
      observedAt: 1_000,
      hiddenScheduledCount: 3,
      nodes: [
        {
          id: canonicalizeSessionNodeId('dev-local', 's1'),
          kind: 'session',
          title: 'Cindy coordinator',
          status: 'running',
          deviceId: 'dev-local',
          deviceName: 'Local-PC',
          sessionId: 's1',
          createdAtMs: 100,
          updatedAtMs: 900,
        },
        {
          id: canonicalizeSessionNodeId('dev-remote', 'dev-remote::s2'),
          kind: 'session',
          title: 'Remote placeholder',
          status: 'waiting',
          deviceId: 'dev-remote',
          sessionId: 's2',
          isCrossDevice: true,
          isPlaceholder: true,
          createdAtMs: 200,
          updatedAtMs: 200,
        },
      ],
      edges: [
        {
          id: 'e1',
          from: canonicalizeSessionNodeId('dev-local', 's1'),
          to: canonicalizeSessionNodeId('dev-remote', 's2'),
          kind: 'handoff',
          timestampMs: 200,
        },
      ],
    };

    const remoteSnapshot: TaskFlowSnapshot = {
      selfDeviceId: 'dev-remote',
      selfDeviceName: 'optix-display',
      observedAt: 1_100,
      hiddenScheduledCount: 1,
      nodes: [
        {
          id: 'raw-s2',
          kind: 'session',
          title: 'KEMOVE migration worker',
          status: 'completed',
          deviceId: 'dev-remote',
          deviceName: 'optix-display',
          sessionId: 's2',
          folderId: 'f-infra',
          folderBreadcrumb: ['运维组', '网络'],
          createdAtMs: 190,
          completedAtMs: 850,
          updatedAtMs: 850,
        },
      ],
      edges: [],
    };

    const merged = mergeTaskFlowSnapshots(localSnapshot, [
      { deviceId: 'dev-remote', deviceName: 'optix-display', snapshot: remoteSnapshot },
    ]);

    expect(merged.hiddenScheduledCount).toBe(4);
    expect(merged.nodes).toHaveLength(2);
    const remoteNode = merged.nodes.find((n) => n.sessionId === 's2');
    expect(remoteNode?.title).toBe('KEMOVE migration worker');
    expect(remoteNode?.status).toBe('completed');
    expect(remoteNode?.isPlaceholder).toBe(false);
    expect(remoteNode?.folderBreadcrumb).toEqual(['运维组', '网络']);
    expect(merged.edges[0]?.isCrossDevice).toBe(true);
    expect(merged.edges[0]?.to).toBe(canonicalizeSessionNodeId('dev-remote', 's2'));
  });

  it('expands internal steps into plan_step nodes, blocked_by edges, and handles cycles safely in DAG layout', () => {
    const snapshot: TaskFlowSnapshot = {
      selfDeviceId: 'dev-local',
      observedAt: 5_000,
      hiddenScheduledCount: 1,
      nodes: [
        {
          id: 'session:dev-local:s1',
          kind: 'session',
          title: 'Main task',
          status: 'running',
          deviceId: 'dev-local',
          deviceName: 'Local-PC',
          sessionId: 's1',
          createdAtMs: 1_000,
          updatedAtMs: 4_000,
          internalSteps: [
            { stepId: '1', content: 'Fetch config', status: 'completed', createdAtMs: 1_100, completedAtMs: 2_000 },
            { stepId: '2', content: 'Apply config', status: 'in_progress', blockedBy: ['1'], createdAtMs: 1_100, startedAtMs: 2_000 },
          ],
        },
        {
          id: 'session:dev-local:s2',
          kind: 'session',
          title: 'Scheduled sweep',
          status: 'completed',
          source: 'scheduler',
          deviceId: 'dev-local',
          sessionId: 's2',
          createdAtMs: 500,
          updatedAtMs: 600,
        },
      ],
      edges: [
        // Intentional reverse/cycle pair when testing cycle breaker
        { id: 'c1', from: 'session:dev-local:s1', to: 'plan-step:session:dev-local:s1:1', kind: 'delegated' },
      ],
    };

    const filtered = filterTaskFlowGraph(snapshot, {
      expandInternalSteps: true,
      includeScheduled: false,
      nowMs: 5_000,
    });

    // Scheduler node s2 is excluded; s1 + 2 plan_step nodes remain
    expect(filtered.nodes).toHaveLength(3);
    expect(filtered.edges.some((e) => e.kind === 'blocked_by')).toBe(true);

    // Add explicit cycle edge to verify layoutTaskFlowDag does not loop or fail
    const cyclicEdges = [
      ...filtered.edges,
      {
        id: 'cycle-back',
        from: 'plan-step:session:dev-local:s1:2',
        to: 'session:dev-local:s1',
        kind: 'reported' as const,
      },
    ];
    const layout = layoutTaskFlowDag(filtered.nodes, cyclicEdges);
    expect(layout.nodes).toHaveLength(3);
    expect(layout.edges.some((e) => e.isBackEdge)).toBe(true);

    const lineage = computeLineage('plan-step:session:dev-local:s1:1', filtered.edges);
    expect(lineage.upstreamNodeIds.has('session:dev-local:s1')).toBe(true);
    expect(lineage.downstreamNodeIds.has('plan-step:session:dev-local:s1:2')).toBe(true);

    const swim = buildTaskFlowSwimlanes(filtered.nodes, filtered.edges, 'chain', 5_000);
    expect(swim.lanes).toHaveLength(1);
    expect(swim.lanes[0].nodes).toHaveLength(3);
  });

  it('clusters connected chains above isolated nodes and separates main spine from branches in DAG layout', () => {
    const nodes = [
      { id: 'root', kind: 'session' as const, title: '主需求', status: 'running' as const, createdAtMs: 100, updatedAtMs: 500 },
      { id: 'main-2', kind: 'session' as const, title: '核心开发', status: 'running' as const, createdAtMs: 200, updatedAtMs: 600 },
      { id: 'main-3', kind: 'session' as const, title: '联调上线', status: 'waiting' as const, createdAtMs: 300, updatedAtMs: 700 },
      { id: 'side-1', kind: 'subagent' as const, title: '文档补充', status: 'completed' as const, createdAtMs: 250, updatedAtMs: 400 },
      { id: 'solo', kind: 'session' as const, title: '独立空闲会话', status: 'idle' as const, createdAtMs: 50, updatedAtMs: 100 },
    ];
    const edges = [
      { id: 'e1', from: 'root', to: 'main-2', kind: 'delegated' as const },
      { id: 'e2', from: 'main-2', to: 'main-3', kind: 'handoff' as const },
      { id: 'e3', from: 'root', to: 'side-1', kind: 'delegated' as const },
    ];
    const layout = layoutTaskFlowDag(nodes, edges);
    expect(layout.chains).toHaveLength(1);
    expect(layout.isolatedCount).toBe(1);

    const byId = new Map(layout.nodes.map((n) => [n.node.id, n]));
    expect(byId.get('root')?.role).toBe('spine');
    expect(byId.get('main-2')?.role).toBe('spine');
    expect(byId.get('main-3')?.role).toBe('spine');
    expect(byId.get('root')?.row).toBe(0);
    expect(byId.get('main-2')?.row).toBe(0);
    expect(byId.get('main-3')?.row).toBe(0);

    expect(byId.get('side-1')?.role).toBe('branch');
    expect(byId.get('side-1')?.row).toBeGreaterThanOrEqual(1);
    expect(byId.get('solo')?.role).toBe('isolated');
    expect(byId.get('solo')!.y).toBeGreaterThan(byId.get('side-1')!.y);
  });

  it('prefers live nodes over offline-cached nodes in both merge orders and attaches peer statuses', () => {
    const localSnapshot: TaskFlowSnapshot = {
      selfDeviceId: 'dev-local',
      selfDeviceName: 'Local-PC',
      observedAt: 1_000,
      hiddenScheduledCount: 0,
      nodes: [
        {
          id: canonicalizeSessionNodeId('dev-remote', 's-shared'),
          kind: 'session',
          title: 'Remote placeholder',
          status: 'waiting',
          deviceId: 'dev-remote',
          sessionId: 's-shared',
          isCrossDevice: true,
          isPlaceholder: true,
          createdAtMs: 100,
          updatedAtMs: 100,
        },
      ],
      edges: [],
    };

    const cachedRemoteSnapshot: TaskFlowSnapshot = {
      selfDeviceId: 'dev-remote',
      selfDeviceName: 'Remote-Mac',
      observedAt: 1_500,
      hiddenScheduledCount: 0,
      nodes: [
        {
          id: 'raw-shared',
          kind: 'session',
          title: 'Cached version (newer clock)',
          status: 'waiting',
          deviceId: 'dev-remote',
          sessionId: 's-shared',
          latestActivitySummary: 'cached activity',
          lastErrorSummary: 'cached warning',
          queuedInputCount: 4,
          createdAtMs: 100,
          updatedAtMs: 9_999,
        },
        {
          id: 'raw-cached-only',
          kind: 'session',
          title: 'Only in offline cache',
          status: 'paused',
          deviceId: 'dev-remote',
          sessionId: 's-cached-only',
          createdAtMs: 200,
          updatedAtMs: 800,
        },
      ],
      edges: [],
    };

    const liveRemoteSnapshot: TaskFlowSnapshot = {
      selfDeviceId: 'dev-remote',
      selfDeviceName: 'Remote-Mac',
      observedAt: 1_600,
      hiddenScheduledCount: 0,
      nodes: [
        {
          id: 'raw-shared',
          kind: 'session',
          title: 'Live authoritative version',
          status: 'running',
          deviceId: 'dev-remote',
          sessionId: 's-shared',
          queuedInputCount: 0,
          createdAtMs: 100,
          updatedAtMs: 1_200,
        },
      ],
      edges: [],
    };

    const peers: TaskFlowPeerStatus[] = [
      {
        deviceId: 'dev-remote',
        deviceName: 'Remote-Mac',
        transport: 'tailscale',
        online: true,
        tailscaleIp: '100.64.0.12',
      },
      {
        deviceId: 'dev-offline',
        deviceName: 'Offline-Box',
        transport: 'cache',
        online: false,
        cachedAtMs: 1_400,
        error: 'timeout',
      },
    ];

    // Order 1: cached remote before live remote
    const cachedThenLive = mergeTaskFlowSnapshots(
      localSnapshot,
      [
        {
          deviceId: 'dev-remote',
          deviceName: 'Remote-Mac',
          snapshot: cachedRemoteSnapshot,
          isOfflineCached: true,
        },
        {
          deviceId: 'dev-remote',
          deviceName: 'Remote-Mac',
          snapshot: liveRemoteSnapshot,
          isOfflineCached: false,
        },
      ],
      peers,
    );

    expect(cachedThenLive.peers).toEqual(peers);
    const shared1 = cachedThenLive.nodes.find((n) => n.sessionId === 's-shared');
    expect(shared1?.title).toBe('Live authoritative version');
    expect(shared1?.status).toBe('running');
    expect(shared1?.isPlaceholder).toBe(false);
    expect(shared1?.isCrossDevice).toBe(true);
    expect(shared1?.isOfflineCached).not.toBe(true);
    // Live node keeps explicit 0 and inherits missing telemetry summaries from cached node
    expect(shared1?.queuedInputCount).toBe(0);
    expect(shared1?.latestActivitySummary).toBe('cached activity');
    expect(shared1?.lastErrorSummary).toBe('cached warning');

    const cachedOnly = cachedThenLive.nodes.find((n) => n.sessionId === 's-cached-only');
    expect(cachedOnly?.isOfflineCached).toBe(true);

    // Order 2: live remote before cached remote
    const liveThenCached = mergeTaskFlowSnapshots(localSnapshot, [
      {
        deviceId: 'dev-remote',
        deviceName: 'Remote-Mac',
        snapshot: liveRemoteSnapshot,
        isOfflineCached: false,
      },
      {
        deviceId: 'dev-remote',
        deviceName: 'Remote-Mac',
        snapshot: cachedRemoteSnapshot,
        isOfflineCached: true,
      },
    ]);

    expect(liveThenCached.peers).toBeUndefined();
    const shared2 = liveThenCached.nodes.find((n) => n.sessionId === 's-shared');
    expect(shared2?.title).toBe('Live authoritative version');
    expect(shared2?.status).toBe('running');
    expect(shared2?.isOfflineCached).not.toBe(true);
    expect(shared2?.queuedInputCount).toBe(0);
    expect(shared2?.latestActivitySummary).toBe('cached activity');
    expect(shared2?.lastErrorSummary).toBe('cached warning');
  });

  it('preserves telemetry fields cleanly when merging equal-freshness nodes in either timestamp direction', () => {
    const baseLocal: TaskFlowSnapshot = {
      selfDeviceId: 'dev-local',
      observedAt: 2_000,
      hiddenScheduledCount: 0,
      nodes: [
        {
          id: canonicalizeSessionNodeId('dev-remote', 's-newer-incoming'),
          kind: 'session',
          title: 'Older node with telemetry',
          status: 'running',
          deviceId: 'dev-remote',
          sessionId: 's-newer-incoming',
          latestActivitySummary: 'running tests',
          lastErrorSummary: 'flaky timeout',
          queuedInputCount: 3,
          createdAtMs: 100,
          updatedAtMs: 500,
        },
        {
          id: canonicalizeSessionNodeId('dev-remote', 's-newer-existing'),
          kind: 'session',
          title: 'Newer existing missing telemetry',
          status: 'running',
          deviceId: 'dev-remote',
          sessionId: 's-newer-existing',
          latestActivitySummary: 'existing activity',
          createdAtMs: 100,
          updatedAtMs: 900,
        },
      ],
      edges: [],
    };

    const remoteSnap: TaskFlowSnapshot = {
      selfDeviceId: 'dev-remote',
      observedAt: 2_100,
      hiddenScheduledCount: 0,
      nodes: [
        {
          id: 'r1',
          kind: 'session',
          title: 'Newer incoming partial telemetry',
          status: 'completed',
          deviceId: 'dev-remote',
          sessionId: 's-newer-incoming',
          latestActivitySummary: 'all green',
          createdAtMs: 100,
          updatedAtMs: 800,
        },
        {
          id: 'r2',
          kind: 'session',
          title: 'Older incoming carrying missing fields',
          status: 'waiting',
          deviceId: 'dev-remote',
          sessionId: 's-newer-existing',
          latestActivitySummary: 'stale activity',
          lastErrorSummary: 'disk full',
          queuedInputCount: 2,
          createdAtMs: 100,
          updatedAtMs: 400,
        },
      ],
      edges: [],
    };

    const merged = mergeTaskFlowSnapshots(baseLocal, [
      { deviceId: 'dev-remote', snapshot: remoteSnap },
    ]);

    const newerIncoming = merged.nodes.find((n) => n.sessionId === 's-newer-incoming');
    expect(newerIncoming?.title).toBe('Newer incoming partial telemetry');
    expect(newerIncoming?.latestActivitySummary).toBe('all green');
    expect(newerIncoming?.lastErrorSummary).toBe('flaky timeout');
    expect(newerIncoming?.queuedInputCount).toBe(3);

    const newerExisting = merged.nodes.find((n) => n.sessionId === 's-newer-existing');
    expect(newerExisting?.title).toBe('Newer existing missing telemetry');
    expect(newerExisting?.latestActivitySummary).toBe('existing activity');
    expect(newerExisting?.lastErrorSummary).toBe('disk full');
    expect(newerExisting?.queuedInputCount).toBe(2);
  });

  it('stamps isOfflineCached when peer status indicates offline cache even if remote flag is omitted', () => {
    const local: TaskFlowSnapshot = {
      selfDeviceId: 'dev-local',
      observedAt: 1_000,
      hiddenScheduledCount: 0,
      nodes: [],
      edges: [],
    };
    const remote: TaskFlowSnapshot = {
      selfDeviceId: 'dev-peer',
      observedAt: 900,
      hiddenScheduledCount: 0,
      nodes: [
        {
          id: 'raw-1',
          kind: 'session',
          title: 'Cached peer task',
          status: 'waiting',
          deviceId: 'dev-peer',
          sessionId: 's1',
          createdAtMs: 100,
          updatedAtMs: 900,
        },
      ],
      edges: [],
    };
    const peers: TaskFlowPeerStatus[] = [
      {
        deviceId: 'dev-peer',
        deviceName: 'Peer-Box',
        transport: 'cache',
        online: false,
        cachedAtMs: 950,
      },
    ];

    const merged = mergeTaskFlowSnapshots(
      local,
      [{ deviceId: 'dev-peer', deviceName: 'Peer-Box', snapshot: remote }],
      peers,
    );

    expect(merged.nodes).toHaveLength(1);
    expect(merged.nodes[0].isOfflineCached).toBe(true);
    expect(merged.peers).toEqual(peers);
  });
});
