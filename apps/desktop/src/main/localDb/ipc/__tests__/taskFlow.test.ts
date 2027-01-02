import Database from 'better-sqlite3';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrizzleProxy } from '../../client/drizzleProxy';
import type { DbTransport } from '../../client/DbTransport';

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  isDeviceLinkInvoke: false,
  assertTrusted: vi.fn(),
  homesSelfDeviceId: null as string | null,
  authDeviceId: null as string | null,
  authThrows: false,
  deviceNameValue: 'Workstation-A',
  deviceNameThrows: false,
  dbClient: null as { drizzle: unknown } | null,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      harness.handlers.set(channel, handler);
    },
  },
}));

vi.mock('../../../device-link/invoke-context', () => ({
  isDeviceLinkInvoke: () => harness.isDeviceLinkInvoke,
}));

vi.mock('../../../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: (...args: unknown[]) => harness.assertTrusted(...args),
}));

vi.mock('../../../companion-cloud/homes', () => ({
  companionHomes: {
    snapshot: () => ({
      enabled: Boolean(harness.homesSelfDeviceId),
      selfDeviceId: harness.homesSelfDeviceId,
      actors: [],
      demotedBotIds: [],
    }),
  },
}));

vi.mock('../../../authManager.js', () => ({
  getDeviceId: () => {
    if (harness.authThrows) throw new Error('auth unavailable');
    return harness.authDeviceId ?? '';
  },
}));

vi.mock('../../../device-link/deviceName', () => ({
  deviceName: () => {
    if (harness.deviceNameThrows) throw new Error('deviceName unavailable');
    return harness.deviceNameValue;
  },
}));

vi.mock('../../client/current', () => ({
  tryGetDbClient: () => harness.dbClient,
}));

import {
  agentInputQueueSnapshots,
  botDelegations,
  botGroupPlans,
  botGroupPlanSteps,
  botProfiles,
  botSessionLinks,
  messages,
  orcaTeams,
  orcaWorkers,
  sessions,
  subagentRuns,
} from '../../schema';
import {
  collectLocalTaskFlowSnapshot,
  getTaskFlowSnapshot,
  registerCrossDeviceTaskFlowReader,
  registerTaskFlowIpc,
} from '../taskFlow';
import {
  decodeTaskFlowWireSnapshot,
  TASK_FLOW_WIRE_FORMAT,
  type TaskFlowWireEnvelope,
} from '../../../task-flow-mesh/wireCodec';
import {
  assignItemsToFolder,
  botHierarchyItemKey,
  createBotFolder,
  createEmptyBotHierarchyConfig,
} from '../../../../shared/botHierarchy';

function createFakeDb(tables: Map<unknown, unknown[]>) {
  return {
    select: () => ({
      from: (table: unknown) => {
        const rows = tables.get(table) ?? [];
        const result = Promise.resolve(rows) as Promise<unknown[]> & {
          where: () => Promise<unknown[]>;
        };
        result.where = () => Promise.resolve(rows);
        return result;
      },
    }),
  };
}

describe('collectLocalTaskFlowSnapshot', () => {
  beforeEach(() => {
    harness.handlers.clear();
    harness.isDeviceLinkInvoke = false;
    harness.assertTrusted.mockReset();
    harness.homesSelfDeviceId = null;
    harness.authDeviceId = null;
    harness.authThrows = false;
    harness.deviceNameValue = 'Workstation-A';
    harness.deviceNameThrows = false;
    harness.dbClient = null;
    registerCrossDeviceTaskFlowReader(null);
  });

  afterEach(() => {
    registerCrossDeviceTaskFlowReader(null);
  });

  it('collects companion ownership, send_to_session cross-machine handoffs, subagents, group steps, orca dispatch, and internal plan steps', async () => {
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 10_000;
    const t2 = t0 + 25_000;
    const t3 = t0 + 40_000;

    const created = createBotFolder(createEmptyBotHierarchyConfig(t3), {
      id: 'f-ops',
      name: '运维集群',
      now: t3,
    });
    const hierarchy = assignItemsToFolder(
      created.config,
      [botHierarchyItemKey('bot-cindy')],
      'f-ops',
      { now: t3 },
    );

    const tables = new Map<unknown, unknown[]>([
      [
        botProfiles,
        [
          {
            id: 'bot-cindy',
            displayName: 'Cindy',
            description: '主协调官',
            avatar: '🤖',
            status: 'active',
            canonicalSessionId: 's-main',
            createdAt: t0,
            updatedAt: t3,
          },
        ],
      ],
      [
        botSessionLinks,
        [
          {
            id: 'l1',
            botId: 'bot-cindy',
            sessionId: 's-main',
            role: 'canonical',
          },
        ],
      ],
      [
        sessions,
        [
          {
            id: 's-main',
            title: 'Cindy 主会话',
            status: 'active',
            source: 'bot',
            parentSessionId: null,
            activeTurnStartedAt: t3 - 1000,
            lastTurnEndedAt: t2,
            lastActivityAt: t3,
            userSendAt: t0,
            createdAt: t0,
            updatedAt: t3,
            agentDeviceId: null,
          },
          {
            id: 's-child',
            title: '本地排查',
            status: 'active',
            source: 'desktop',
            parentSessionId: null,
            activeTurnStartedAt: t1,
            lastTurnEndedAt: t2,
            lastActivityAt: t2,
            userSendAt: t1,
            createdAt: t1,
            updatedAt: t2,
            agentDeviceId: null,
          },
          {
            id: 's-cron',
            title: 'Nightly cleanup',
            status: 'archived',
            source: 'scheduler',
            parentSessionId: null,
            activeTurnStartedAt: null,
            lastTurnEndedAt: t1,
            lastActivityAt: t1,
            userSendAt: t0,
            createdAt: t0,
            updatedAt: t1,
            agentDeviceId: null,
          },
        ],
      ],
      [botDelegations, []],
      [
        botGroupPlans,
        [
          {
            id: 'gp-1',
            groupId: 'grp-1',
            status: 'running',
            requestText: '协同升级',
            organizerBotId: 'bot-cindy',
            organizerName: 'Cindy',
            createdAt: t1,
            updatedAt: t2,
          },
        ],
      ],
      [
        botGroupPlanSteps,
        [
          {
            planId: 'gp-1',
            position: 0,
            botId: 'bot-cindy',
            botName: 'Cindy',
            task: '确认发布说明',
            status: 'done',
            startedAt: t1,
            finishedAt: t2,
          },
        ],
      ],
      [
        orcaTeams,
        [
          { id: 'orca-t1', leadSessionId: 's-main', status: 'active', createdAt: t1, updatedAt: t2 },
        ],
      ],
      [
        orcaWorkers,
        [
          {
            id: 'ow-1',
            teamId: 'orca-t1',
            sessionId: 's-child',
            status: 'running',
            label: 'Worker A',
            role: 'developer',
            executionDeviceId: 'dev-remote',
            remoteSessionId: 'remote-s9',
            createdAt: t1,
            updatedAt: t2,
          },
        ],
      ],
      [
        subagentRuns,
        [
          {
            id: 'sub-1',
            sessionId: 's-child',
            provider: 'claude-code',
            logicalAgentId: 'a1',
            status: 'completed',
            title: '扫描仓库',
            description: null,
            startedAt: t1 + 1000,
            updatedAt: t2,
            endedAt: t2,
            rewindAt: null,
            deletedAt: null,
          },
        ],
      ],
      [
        messages,
        [
          {
            id: 'm1',
            clientId: 'm1',
            sessionId: 's-main',
            role: 'tool_use',
            toolUseId: 'tu-send-remote',
            agentMeta: null,
            rewindAt: null,
            createdAt: t1,
            content: JSON.stringify({
              toolName: 'send_to_session',
              toolUseId: 'tu-send-remote',
              input: {
                target_session_id: 'dev-remote::remote-s1',
                wake_kind: 'created',
                target_title: 'KEMOVE 远端采集',
              },
            }),
          },
          {
            id: 'm2',
            clientId: 'm2',
            sessionId: 's-main',
            role: 'tool_result',
            toolUseId: 'tu-send-remote',
            agentMeta: null,
            rewindAt: null,
            createdAt: t1 + 50,
            content: JSON.stringify({
              ok: true,
              target_session_id: 'dev-remote::remote-s1',
              wake_kind: 'created',
              target_title: 'KEMOVE 远端采集',
            }),
          },
          {
            id: 'm3',
            clientId: 'm3',
            sessionId: 's-child',
            role: 'tool_use',
            toolUseId: 'tu-t1',
            agentMeta: null,
            rewindAt: null,
            createdAt: t1 + 500,
            content: JSON.stringify({
              toolName: 'TaskCreate',
              toolUseId: 'tu-t1',
              input: { subject: '读取端口状态' },
            }),
          },
          {
            id: 'm4',
            clientId: 'm4',
            sessionId: 's-child',
            role: 'tool_result',
            toolUseId: 'tu-t1',
            agentMeta: null,
            rewindAt: null,
            createdAt: t1 + 510,
            content: 'Task #1 created successfully: 读取端口状态',
          },
          {
            id: 'm5',
            clientId: 'm5',
            sessionId: 's-child',
            role: 'tool_use',
            toolUseId: 'tu-t2',
            agentMeta: null,
            rewindAt: null,
            createdAt: t1 + 600,
            content: JSON.stringify({
              toolName: 'TaskCreate',
              toolUseId: 'tu-t2',
              input: { subject: '输出审计报告', blockedBy: ['1'] },
            }),
          },
          {
            id: 'm6',
            clientId: 'm6',
            sessionId: 's-child',
            role: 'tool_result',
            toolUseId: 'tu-t2',
            agentMeta: null,
            rewindAt: null,
            createdAt: t1 + 610,
            content: 'Task #2 created successfully: 输出审计报告',
          },
        ],
      ],
    ]);

    const snapshot = await collectLocalTaskFlowSnapshot(
      { includeScheduled: false },
      {
        db: createFakeDb(tables) as never,
        selfDeviceId: 'dev-local',
        selfDeviceName: 'Local-PC',
        readHierarchy: () => hierarchy,
        readResponsibilities: async (botId) => (botId === 'bot-cindy' ? ['s-child'] : []),
        nowMs: () => t3,
      },
    );

    expect(snapshot.hiddenScheduledCount).toBe(1);
    expect(snapshot.nodes.some((n) => n.sessionId === 's-cron')).toBe(false);

    const botNode = snapshot.nodes.find((n) => n.id === 'bot:dev-local:bot-cindy');
    expect(botNode?.folderBreadcrumb).toEqual(['运维集群']);
    expect(botNode?.status).toBe('running');

    const childSess = snapshot.nodes.find((n) => n.sessionId === 's-child');
    expect(childSess?.internalSteps).toHaveLength(2);
    expect(childSess?.internalSteps?.[1]?.blockedBy).toEqual(['1']);

    const remotePlaceholder = snapshot.nodes.find((n) => n.sessionId === 'remote-s1');
    expect(remotePlaceholder).toMatchObject({
      deviceId: 'dev-remote',
      isCrossDevice: true,
      isPlaceholder: true,
      title: 'KEMOVE 远端采集',
    });

    expect(
      snapshot.edges.some(
        (e) =>
          e.kind === 'created_task' &&
          e.from === 'session:dev-local:s-main' &&
          e.to === 'session:dev-remote:remote-s1' &&
          e.isCrossDevice === true,
      ),
    ).toBe(true);
    expect(
      snapshot.edges.some(
        (e) => e.kind === 'orca_dispatch' && e.to === 'session:dev-remote:remote-s9',
      ),
    ).toBe(true);
    expect(
      snapshot.edges.some((e) => e.kind === 'subagent_spawn' && e.from === 'session:dev-local:s-child'),
    ).toBe(true);
  });

  it('resolves selfDeviceId from companionHomes then authManager fallback and selfDeviceName from deviceName()', async () => {
    const tables = new Map<unknown, unknown[]>([[sessions, []]]);

    harness.homesSelfDeviceId = 'dev-from-homes';
    harness.authDeviceId = 'dev-from-auth';
    harness.deviceNameValue = 'Studio-Mac';
    const fromHomes = await collectLocalTaskFlowSnapshot(
      {},
      { db: createFakeDb(tables) as never, readHierarchy: () => createEmptyBotHierarchyConfig() },
    );
    expect(fromHomes.selfDeviceId).toBe('dev-from-homes');
    expect(fromHomes.selfDeviceName).toBe('Studio-Mac');

    harness.homesSelfDeviceId = null;
    const fromAuth = await collectLocalTaskFlowSnapshot(
      {},
      { db: createFakeDb(tables) as never, readHierarchy: () => createEmptyBotHierarchyConfig() },
    );
    expect(fromAuth.selfDeviceId).toBe('dev-from-auth');
    expect(fromAuth.selfDeviceName).toBe('Studio-Mac');

    harness.authThrows = true;
    harness.deviceNameThrows = true;
    const unavailable = await collectLocalTaskFlowSnapshot(
      {},
      { db: createFakeDb(tables) as never, readHierarchy: () => createEmptyBotHierarchyConfig() },
    );
    expect(unavailable.selfDeviceId).toBeNull();
    expect(unavailable.selfDeviceName).toBeNull();
  });

  it('registers local-db:task-flow:local-snapshot returning gzipped wire envelope without invoking crossDeviceReader', async () => {
    const t0 = 1_700_000_100_000;
    const tables = new Map<unknown, unknown[]>([
      [
        sessions,
        [
          {
            id: 's-wire-1',
            title: 'Local Wire Session',
            status: 'active',
            source: 'desktop',
            parentSessionId: null,
            activeTurnStartedAt: null,
            lastTurnEndedAt: t0,
            lastActivityAt: t0,
            userSendAt: t0 - 1000,
            createdAt: t0 - 2000,
            updatedAt: t0,
            agentDeviceId: null,
          },
          {
            id: 's-wire-cron',
            title: 'Scheduled Cron Job',
            status: 'archived',
            source: 'scheduler',
            parentSessionId: null,
            activeTurnStartedAt: null,
            lastTurnEndedAt: t0,
            lastActivityAt: t0,
            userSendAt: t0 - 1000,
            createdAt: t0 - 2000,
            updatedAt: t0,
            agentDeviceId: null,
          },
        ],
      ],
    ]);

    harness.dbClient = { drizzle: createFakeDb(tables) };
    harness.homesSelfDeviceId = 'dev-wire-local';
    harness.deviceNameValue = 'Wire-Box';

    const crossReaderSpy = vi.fn(async (local, opts) => ({
      ...local,
      nodes: [
        ...local.nodes,
        {
          id: 'session:dev-peer:remote-only',
          kind: 'session' as const,
          title: `Peer node (${opts?.limitSessions ?? 'default'})`,
          status: 'running' as const,
          deviceId: 'dev-peer',
          sessionId: 'remote-only',
          createdAtMs: t0,
          updatedAtMs: t0,
        },
      ],
    }));
    registerCrossDeviceTaskFlowReader(crossReaderSpy);

    registerTaskFlowIpc();
    const localSnapshotHandler = harness.handlers.get('local-db:task-flow:local-snapshot');
    const mergedSnapshotHandler = harness.handlers.get('local-db:task-flow:snapshot');
    expect(localSnapshotHandler).toBeDefined();
    expect(mergedSnapshotHandler).toBeDefined();

    // Local renderer call checks trusted renderer and never invokes crossDeviceReader
    const fakeEvent = { sender: { id: 1 } };
    const envelope = (await localSnapshotHandler!(fakeEvent, {
      includeScheduled: false,
      includeRemote: true,
    })) as TaskFlowWireEnvelope;
    expect(harness.assertTrusted).toHaveBeenCalledTimes(1);
    expect(harness.assertTrusted).toHaveBeenCalledWith(fakeEvent);
    expect(crossReaderSpy).not.toHaveBeenCalled();
    expect(envelope.format).toBe(TASK_FLOW_WIRE_FORMAT);
    expect('snapshotGz' in envelope && typeof envelope.snapshotGz === 'string').toBe(true);

    const decoded = await decodeTaskFlowWireSnapshot(envelope, 'fallback-id', 'fallback-name');
    expect(decoded).not.toBeNull();
    expect(decoded!.selfDeviceId).toBe('dev-wire-local');
    expect(decoded!.selfDeviceName).toBe('Wire-Box');
    expect(decoded!.nodes.map((n) => n.sessionId)).toEqual(['s-wire-1']);
    expect(decoded!.hiddenScheduledCount).toBe(1);

    // Device-link invoke skips assertTrustedAppRendererEvent and still never recurses
    harness.assertTrusted.mockClear();
    harness.isDeviceLinkInvoke = true;
    const remoteEnvelope = (await localSnapshotHandler!(fakeEvent, {
      includeScheduled: true,
      limitSessions: 25,
    })) as TaskFlowWireEnvelope;
    expect(harness.assertTrusted).not.toHaveBeenCalled();
    expect(crossReaderSpy).not.toHaveBeenCalled();
    const decodedWithSched = await decodeTaskFlowWireSnapshot(remoteEnvelope, 'fallback-id');
    expect(decodedWithSched!.nodes.map((n) => n.sessionId).sort()).toEqual([
      's-wire-1',
      's-wire-cron',
    ]);

    // Meanwhile local-db:task-flow:snapshot forwards opts to crossDeviceReader
    const merged = (await mergedSnapshotHandler!(fakeEvent, {
      includeScheduled: false,
      limitSessions: 42,
    })) as Awaited<ReturnType<typeof getTaskFlowSnapshot>>;
    expect(crossReaderSpy).toHaveBeenCalledTimes(1);
    expect(crossReaderSpy.mock.calls[0]?.[1]).toEqual({
      includeScheduled: false,
      includeRemote: true,
      limitSessions: 42,
    });
    expect(merged.nodes.some((n) => n.sessionId === 'remote-only')).toBe(true);
  });

  describe('2-step targeted tool_result SQL query (real better-sqlite3 + drizzle)', () => {
    const TASK_FLOW_TABLES: readonly SQLiteTable[] = [
      sessions,
      botProfiles,
      botSessionLinks,
      botDelegations,
      botGroupPlans,
      botGroupPlanSteps,
      orcaTeams,
      orcaWorkers,
      subagentRuns,
      messages,
      agentInputQueueSnapshots,
    ];

    function createInMemoryTaskFlowDb() {
      const sqlite = new Database(':memory:');
      for (const table of TASK_FLOW_TABLES) {
        const cfg = getTableConfig(table);
        const colDefs = cfg.columns.map((col) => `"${col.name}" ${col.getSQLType()}`).join(', ');
        sqlite.exec(`CREATE TABLE "${cfg.name}" (${colDefs})`);
      }

      const executedQueries: Array<{ sql: string; params: unknown[]; rows: unknown[][] }> = [];
      const transport: Pick<DbTransport, 'send'> = {
        async send<R>(_op: string, args: unknown): Promise<R> {
          const { sql, params } = args as { sql: string; params: unknown[] };
          const rows = sqlite.prepare(sql).raw().all(...params) as unknown[][];
          executedQueries.push({ sql, params: [...params], rows });
          return rows as R;
        },
      };

      const drizzleDb = createDrizzleProxy(transport);
      return { sqlite, drizzleDb, executedQueries };
    }

    it('fetches only matching send_to_session and TaskCreate tool_result rows and skips unrelated Bash/Read tool_results', async () => {
      const { sqlite, drizzleDb, executedQueries } = createInMemoryTaskFlowDb();
      try {
        const t0 = 1_700_001_000_000;
        const insertSession = sqlite.prepare(`
          INSERT INTO sessions (
            id, title, status, source, fast_mode,
            active_turn_started_at, last_turn_ended_at, last_activity_at,
            user_send_at, created_at, updated_at
          ) VALUES (?, ?, 'active', 'desktop', 0, ?, ?, ?, ?, ?, ?)
        `);
        insertSession.run('s-main', '主调度会话', null, t0 + 5000, t0 + 5000, t0, t0, t0 + 5000);
        insertSession.run('s-plan', '计划执行会话', null, t0 + 5000, t0 + 5000, t0, t0, t0 + 5000);

        const insertMessage = sqlite.prepare(`
          INSERT INTO messages (
            id, client_id, session_id, role, content, tool_use_id, created_at, rewind_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
        `);
        // Matching send_to_session tool_use + tool_result
        insertMessage.run(
          'm-send-use',
          'm-send-use',
          's-main',
          'tool_use',
          JSON.stringify({
            toolName: 'send_to_session',
            toolUseId: 'tu-send-1',
            input: { target_session_id: 'dev-remote::remote-s2', wake_kind: 'created' },
          }),
          'tu-send-1',
          t0 + 100,
        );
        insertMessage.run(
          'm-send-res',
          'm-send-res',
          's-main',
          'tool_result',
          JSON.stringify({
            ok: true,
            target_session_id: 'dev-remote::remote-s2',
            wake_kind: 'created',
            target_title: '远端校验任务',
          }),
          'tu-send-1',
          t0 + 120,
        );
        // Matching TaskCreate tool_use + tool_result
        insertMessage.run(
          'm-task-use',
          'm-task-use',
          's-plan',
          'tool_use',
          JSON.stringify({
            toolName: 'TaskCreate',
            toolUseId: 'tu-task-1',
            input: { subject: '核对采集日志' },
          }),
          'tu-task-1',
          t0 + 200,
        );
        insertMessage.run(
          'm-task-res',
          'm-task-res',
          's-plan',
          'tool_result',
          'Task #1 created successfully: 核对采集日志',
          'tu-task-1',
          t0 + 220,
        );
        // Unrelated Bash & Read tool_use + large tool_result rows + orphan tool_result
        insertMessage.run(
          'm-bash-use',
          'm-bash-use',
          's-main',
          'tool_use',
          JSON.stringify({ toolName: 'Bash', toolUseId: 'tu-bash-1', input: { command: 'ls -la' } }),
          'tu-bash-1',
          t0 + 300,
        );
        insertMessage.run(
          'm-bash-res',
          'm-bash-res',
          's-main',
          'tool_result',
          'UNRELATED_BASH_OUTPUT_' + 'x'.repeat(2048),
          'tu-bash-1',
          t0 + 320,
        );
        insertMessage.run(
          'm-read-use',
          'm-read-use',
          's-plan',
          'tool_use',
          JSON.stringify({ toolName: 'Read', toolUseId: 'tu-read-1', input: { path: '/etc/hosts' } }),
          'tu-read-1',
          t0 + 400,
        );
        insertMessage.run(
          'm-read-res',
          'm-read-res',
          's-plan',
          'tool_result',
          'UNRELATED_READ_OUTPUT_' + 'y'.repeat(2048),
          'tu-read-1',
          t0 + 420,
        );
        insertMessage.run(
          'm-orphan-res',
          'm-orphan-res',
          's-plan',
          'tool_result',
          'UNRELATED_ORPHAN_OUTPUT',
          'tu-orphan-1',
          t0 + 450,
        );

        const snapshot = await collectLocalTaskFlowSnapshot(
          { includeScheduled: false },
          {
            db: drizzleDb as never,
            selfDeviceId: 'dev-local',
            selfDeviceName: 'Local-PC',
            readHierarchy: () => createEmptyBotHierarchyConfig(),
            readResponsibilities: async () => [],
            nowMs: () => t0 + 10_000,
          },
        );

        // Matching send_to_session edge & placeholder node produced properly
        expect(
          snapshot.edges.some(
            (e) =>
              e.kind === 'created_task' &&
              e.from === 'session:dev-local:s-main' &&
              e.to === 'session:dev-remote:remote-s2' &&
              e.isCrossDevice === true,
          ),
        ).toBe(true);
        const remoteNode = snapshot.nodes.find((n) => n.sessionId === 'remote-s2');
        expect(remoteNode).toMatchObject({
          title: '远端校验任务',
          isCrossDevice: true,
          isPlaceholder: true,
        });

        // Matching TaskCreate step produced properly
        const planNode = snapshot.nodes.find((n) => n.sessionId === 's-plan');
        expect(planNode?.internalSteps).toHaveLength(1);
        expect(planNode?.internalSteps?.[0]).toMatchObject({
          stepId: '1',
          content: '核对采集日志',
        });

        // Verify SQL queries against `messages`: tool_result query is targeted by tool_use_id
        const toolResultQueries = executedQueries.filter(
          (q) => q.sql.includes('"messages"') && q.params.includes('tool_result'),
        );
        expect(toolResultQueries).toHaveLength(1);
        expect(toolResultQueries[0]!.sql).toContain('"messages"."tool_use_id" in');
        expect(toolResultQueries[0]!.params).toEqual(
          expect.arrayContaining(['tool_result', 'tu-send-1', 'tu-task-1']),
        );
        expect(toolResultQueries[0]!.params).not.toContain('tu-bash-1');
        expect(toolResultQueries[0]!.params).not.toContain('tu-read-1');
        expect(toolResultQueries[0]!.params).not.toContain('tu-orphan-1');

        // Only the 2 matching tool_result rows were returned by SQLite; unrelated rows were never fetched
        expect(toolResultQueries[0]!.rows).toHaveLength(2);
        const returnedText = JSON.stringify(toolResultQueries[0]!.rows);
        expect(returnedText).toContain('m-send-res');
        expect(returnedText).toContain('m-task-res');
        expect(returnedText).not.toContain('m-bash-res');
        expect(returnedText).not.toContain('m-read-res');
        expect(returnedText).not.toContain('m-orphan-res');
      } finally {
        sqlite.close();
      }
    });

    it('executes zero tool_result queries when there are no matching plan/handoff tool_use rows', async () => {
      const { sqlite, drizzleDb, executedQueries } = createInMemoryTaskFlowDb();
      try {
        const t0 = 1_700_002_000_000;
        sqlite
          .prepare(
            `INSERT INTO sessions (
              id, title, status, source, fast_mode,
              last_turn_ended_at, last_activity_at, user_send_at, created_at, updated_at
            ) VALUES ('s-plain', '普通排查会话', 'active', 'desktop', 0, ?, ?, ?, ?, ?)`,
          )
          .run(t0 + 2000, t0 + 2000, t0, t0, t0 + 2000);

        const insertMessage = sqlite.prepare(`
          INSERT INTO messages (
            id, client_id, session_id, role, content, tool_use_id, created_at, rewind_at
          ) VALUES (?, ?, 's-plain', ?, ?, ?, ?, NULL)
        `);
        insertMessage.run(
          'm-b1',
          'm-b1',
          'tool_use',
          JSON.stringify({ toolName: 'Bash', toolUseId: 'tu-only-bash', input: { command: 'pwd' } }),
          'tu-only-bash',
          t0 + 100,
        );
        insertMessage.run(
          'm-b2',
          'm-b2',
          'tool_result',
          'MASSIVE_BASH_OUTPUT',
          'tu-only-bash',
          t0 + 120,
        );

        const snapshot = await collectLocalTaskFlowSnapshot(
          { includeScheduled: false },
          {
            db: drizzleDb as never,
            selfDeviceId: 'dev-local',
            selfDeviceName: 'Local-PC',
            readHierarchy: () => createEmptyBotHierarchyConfig(),
            readResponsibilities: async () => [],
            nowMs: () => t0 + 5000,
          },
        );

        expect(snapshot.nodes.some((n) => n.sessionId === 's-plain')).toBe(true);
        const toolResultQueries = executedQueries.filter(
          (q) => q.sql.includes('"messages"') && q.params.includes('tool_result'),
        );
        expect(toolResultQueries).toHaveLength(0);
      } finally {
        sqlite.close();
      }
    });

    it('batches tool_result queries in chunks of 400 tool_use_ids', async () => {
      const { sqlite, drizzleDb, executedQueries } = createInMemoryTaskFlowDb();
      try {
        const t0 = 1_700_003_000_000;
        sqlite
          .prepare(
            `INSERT INTO sessions (
              id, title, status, source, fast_mode,
              last_turn_ended_at, last_activity_at, user_send_at, created_at, updated_at
            ) VALUES ('s-many', '批量步骤会话', 'active', 'desktop', 0, ?, ?, ?, ?, ?)`,
          )
          .run(t0 + 5000, t0 + 5000, t0, t0, t0 + 5000);

        const insertMessage = sqlite.prepare(`
          INSERT INTO messages (
            id, client_id, session_id, role, content, tool_use_id, created_at, rewind_at
          ) VALUES (?, ?, 's-many', ?, ?, ?, ?, NULL)
        `);
        const total = 405;
        sqlite.transaction(() => {
          for (let i = 1; i <= total; i++) {
            const tuId = `tu-batch-${i}`;
            insertMessage.run(
              `mu-${i}`,
              `mu-${i}`,
              'tool_use',
              JSON.stringify({
                toolName: 'TaskCreate',
                toolUseId: tuId,
                input: { subject: `步骤 ${i}` },
              }),
              tuId,
              t0 + i * 2,
            );
            insertMessage.run(
              `mr-${i}`,
              `mr-${i}`,
              'tool_result',
              `Task #${i} created successfully: 步骤 ${i}`,
              tuId,
              t0 + i * 2 + 1,
            );
          }
          insertMessage.run(
            'mr-unrelated',
            'mr-unrelated',
            'tool_result',
            'UNRELATED_RESULT',
            'tu-unrelated',
            t0 + 10_000,
          );
        })();

        const snapshot = await collectLocalTaskFlowSnapshot(
          { includeScheduled: false },
          {
            db: drizzleDb as never,
            selfDeviceId: 'dev-local',
            selfDeviceName: 'Local-PC',
            readHierarchy: () => createEmptyBotHierarchyConfig(),
            readResponsibilities: async () => [],
            nowMs: () => t0 + 20_000,
          },
        );

        const node = snapshot.nodes.find((n) => n.sessionId === 's-many');
        expect(node?.internalSteps).toHaveLength(total);

        const toolResultQueries = executedQueries.filter(
          (q) => q.sql.includes('"messages"') && q.params.includes('tool_result'),
        );
        expect(toolResultQueries).toHaveLength(2);
        expect(toolResultQueries[0]!.rows).toHaveLength(400);
        expect(toolResultQueries[1]!.rows).toHaveLength(5);
      } finally {
        sqlite.close();
      }
    });
  });
});
