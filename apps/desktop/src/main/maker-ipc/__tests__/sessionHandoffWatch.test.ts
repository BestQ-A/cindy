import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  root: '',
  warn: vi.fn(),
  info: vi.fn(),
  ownerId: 'owner-handoff-1',
  stableListeners: new Set<() => void>(),
  invalidationListeners: new Set<() => void>(),
  mockOrcaSendToSession: vi.fn(),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: harness.warn, error: vi.fn(), info: harness.info, debug: vi.fn() }),
}));

vi.mock('electron', () => ({
  app: { getPath: () => harness.root },
}));

vi.mock('../../appSessionState.js', () => ({
  onAppSessionStable: (cb: () => void) => {
    harness.stableListeners.add(cb);
    return () => { harness.stableListeners.delete(cb); };
  },
  onAppSessionInvalidated: (cb: () => void) => {
    harness.invalidationListeners.add(cb);
    return () => {
      harness.invalidationListeners.delete(cb);
    };
  },
  ownerScopedUserDataPath: (...parts: string[]) =>
    path.join(harness.root, 'owners', harness.ownerId, ...parts),
}));

vi.mock('../register.js', () => ({
  tryGetOrcaCollabService: () => ({
    sendToSession: harness.mockOrcaSendToSession,
  }),
}));

import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import {
  _resetSessionActiveTurnStateForTests,
  addOnSessionTurnEndedListener,
  drainSessionActiveTurnWrites,
  markSessionTurnEnded,
} from '../../localDb/sessionActiveTurn.js';
import {
  HOST_HANDOFF_CALLBACK_MARKER,
  handleHandoffTargetTurnSettled,
  hasActiveHandoffWatch,
  clearHandoffWatchesForTarget,
  listHandoffWatches,
  initSessionHandoffWatch,
  recordHandoffReply,
  registerHandoffWatch,
  resetSessionHandoffWatchForTests,
} from '../sessionHandoffWatch.js';

function createHandoffTestDb(): { rawDb: DatabaseSync; dbClient: DbClient } {
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New Maker',
      status TEXT NOT NULL DEFAULT 'active',
      source TEXT NOT NULL DEFAULT 'desktop',
      cleared_at INTEGER,
      hidden_at INTEGER,
      active_turn_started_at INTEGER,
      active_turn_pid INTEGER,
      last_turn_ended_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE TABLE agent_input_queue_snapshots (
      session_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  let nextEndedAt = Date.now();
  const mockDrizzle = {
    update: () => ({
      set: () => ({
        where: async () => {
          nextEndedAt = Date.now();
        },
      }),
    }),
    select: () => ({
      from: () => ({
        where: async () => [{ activeTurnStartedAt: null, lastTurnEndedAt: nextEndedAt }],
      }),
    }),
  };

  const dbClient = {
    drizzle: mockDrizzle,
    exec: async (sql: string, params: Array<null | number | string> = []) => rawDb.prepare(sql).run(...params),
    query: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const stmt = rawDb.prepare(sql);
      return stmt.all(...(params as Array<null | number | bigint | string>)) as T[];
    },
  } as unknown as DbClient;
  return { rawDb, dbClient };
}

describe('sessionHandoffWatch', () => {
  let rawDb: DatabaseSync | null = null;
  let dbClient: DbClient | null = null;
  let nowMs = 1_700_000_000_000;

  beforeEach(() => {
    harness.ownerId = 'owner-handoff-1';
    harness.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-handoff-watch-'));
    harness.warn.mockReset();
    harness.info.mockReset();
    harness.mockOrcaSendToSession.mockReset();
    harness.mockOrcaSendToSession.mockResolvedValue({ ok: true });
    nowMs = 1_700_000_000_000;
    const created = createHandoffTestDb();
    rawDb = created.rawDb;
    dbClient = created.dbClient;
    setCurrentDbClient(dbClient, 'test-user');
    resetSessionHandoffWatchForTests();
    _resetSessionActiveTurnStateForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetSessionHandoffWatchForTests();
    _resetSessionActiveTurnStateForTests();
    if (dbClient) {
      clearCurrentDbClient(dbClient);
      dbClient = null;
    }
    rawDb?.close();
    rawDb = null;
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it('ignores self-dispatch and loop callback messages', () => {
    expect(
      registerHandoffWatch({
        targetSessionId: 'sess-a',
        dispatcherSessionId: 'sess-a',
        dispatchSummary: 'self ping',
      }),
    ).toBeNull();

    expect(
      registerHandoffWatch({
        targetSessionId: 'sess-b',
        dispatcherSessionId: 'sess-a',
        dispatchSummary: `${HOST_HANDOFF_CALLBACK_MARKER}\nlooped message`,
      }),
    ).toBeNull();

    expect(listHandoffWatches({ now: () => nowMs })).toHaveLength(0);
  });

  it('deduplicates repeated watches for the same target and dispatcher pair and persists across reloads', () => {
    const first = registerHandoffWatch(
      {
        targetSessionId: 'sess-m01',
        dispatcherSessionId: 'sess-cindy',
        targetTitle: 'M01 主程',
        dispatchSummary: 'First dispatch summary',
        nowMs: 1_000,
      },
      { now: () => 1_000 },
    );
    const second = registerHandoffWatch(
      {
        targetSessionId: 'sess-m01',
        dispatcherSessionId: 'sess-cindy',
        targetTitle: 'M01 主程',
        dispatchSummary: 'Second updated summary',
        nowMs: 2_000,
      },
      { now: () => 2_000 },
    );

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();

    resetSessionHandoffWatchForTests();
    const loaded = listHandoffWatches({ now: () => 2_500 });
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.dispatchSummary).toBe('Second updated summary');
    expect(loaded[0]?.registeredAtMs).toBe(2_000);
  });

  it('ignores stale turn endings, defers while queue has pending items, and delivers callback once on drain', async () => {
    const restorablePayload = JSON.stringify([
      {
        clientId: 'q1',
        text: 'Follow-up step',
        persistedContent: 'Follow-up step',
        chatMessage: { role: 'user', content: 'Follow-up step' },
        createOpts: { agentKind: 'claude-code' },
      },
    ]);

    rawDb!.exec(`
      INSERT INTO sessions (id, title, created_at, updated_at) VALUES
        ('sess-cindy', 'Cindy 主会话', 100, 100),
        ('sess-m01', 'M01 主程', 100, 100);
      INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES
        ('m1', 'c1', 'sess-m01', 'assistant', '{"text":"Wave 2.8 finished, QR ready at m081-preview-qr.html"}', 19000, NULL);
    `);
    rawDb!
      .prepare('INSERT INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES (?, ?, ?)')
      .run('sess-m01', restorablePayload, 2000);

    registerHandoffWatch(
      {
        targetSessionId: 'sess-m01',
        dispatcherSessionId: 'sess-cindy',
        targetTitle: 'M01 主程',
        dispatchSummary: 'Run Wave 2.8 and return QR',
        nowMs: 10_000,
      },
      { now: () => 10_000 },
    );

    // Stale end (< registeredAtMs + 300): suppressed
    expect(
      await handleHandoffTargetTurnSettled('sess-m01', 10_100, { now: () => 10_100 }),
    ).toBe(0);
    expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();

    // Pending restorable queue item present: deferred
    expect(
      await handleHandoffTargetTurnSettled('sess-m01', 15_000, { now: () => 15_000 }),
    ).toBe(0);
    expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();
    expect(listHandoffWatches({ now: () => 15_000 })).toHaveLength(1);

    // Queue drained (only ORCA stop marker left): delivers callback once
    rawDb!.exec(`
      UPDATE agent_input_queue_snapshots
      SET payload = '[{"type":"orca-report-stop","version":1}]'
      WHERE session_id = 'sess-m01';
    `);

    const delivered = await handleHandoffTargetTurnSettled('sess-m01', 20_000, {
      now: () => 20_000,
    });
    expect(delivered).toBe(1);
    expect(harness.mockOrcaSendToSession).toHaveBeenCalledTimes(1);
    const callArg = harness.mockOrcaSendToSession.mock.calls[0]?.[0] as {
      targetSessionId: string;
      message: string;
    };
    expect(callArg.targetSessionId).toBe('sess-cindy');
    expect(callArg.message).toContain(HOST_HANDOFF_CALLBACK_MARKER);
    expect(callArg.message).toContain('状态: 已完成');
    expect(callArg.message).toContain('Wave 2.8 finished, QR ready at m081-preview-qr.html');

    // Consumed at-most-once: second call is a no-op
    expect(
      await handleHandoffTargetTurnSettled('sess-m01', 25_000, { now: () => 25_000 }),
    ).toBe(0);
    expect(listHandoffWatches({ now: () => 25_000 })).toHaveLength(0);
  });

  function watch(dispatcherSessionId: string, registeredAt: number) {
    registerHandoffWatch({
      targetSessionId: 'target', dispatcherSessionId, dispatchSummary: 'check', nowMs: registeredAt,
    });
  }

  function addMessage(id: string, role: string, createdAt: number, rewindAt: number | null = null) {
    rawDb!.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, id, 'target', role, id, createdAt, rewindAt);
  }

  it.each(['handoff gap', 'delayed event', 'reload and unrelated input', 'db unavailable', 'fast error'])(
    'keeps the provisioning watch through an early turn end: %s', async scenario => {
      const early = Date.parse('2026-12-30T05:29:42.220Z');
      const inputAt = early + 65;
      const fast = scenario === 'fast error';
      const end = early + (fast ? 150 : 100_000);
      const queued = {
        clientId: 'first-input', text: 'check', persistedContent: 'check',
        chatMessage: { role: 'user', content: 'check' }, createOpts: { agentKind: 'codex' },
      };
      rawDb!.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)')
        .run('target', JSON.stringify([queued]), early - 1_100);
      registerHandoffWatch({
        targetSessionId: 'target', dispatcherSessionId: 'sender', dispatchSummary: 'check',
        provisioningInputClientId: 'first-input', nowMs: early - (fast ? 100 : 1_000),
      });
      if (scenario === 'reload and unrelated input') {
        resetSessionHandoffWatchForTests();
        addMessage('other-input', 'user', early - 200);
        addMessage('other-output', 'assistant', early - 100);
      }
      rawDb!.prepare('UPDATE agent_input_queue_snapshots SET payload = ?, updated_at = ? WHERE session_id = ?')
        .run('[]', early - 1, 'target');
      const delayed = scenario === 'delayed event';
      if (delayed) addMessage('first-input', 'user', inputAt);
      const before = await handleHandoffTargetTurnSettled('target', early, {
        now: () => early + (delayed ? 100 : 0),
        ...(scenario === 'db unavailable' ? { getDbClient: () => null } : {}),
      });
      const retained = listHandoffWatches({ now: () => early + 100 }).length;
      const premature = harness.mockOrcaSendToSession.mock.calls.length;
      const prematureStatus = harness.mockOrcaSendToSession.mock.calls[0]?.[0].message
        .match(/状态: (\S+)/)?.[1] ?? null;
      if (!delayed) addMessage('first-input', 'user', inputAt);
      if (!fast) addMessage('progress', 'assistant', early + 3_677);
      addMessage('terminal-result', fast ? 'error' : 'assistant', end - 1);
      const actual = await handleHandoffTargetTurnSettled('target', end, { now: () => end });
      const duplicate = await handleHandoffTargetTurnSettled('target', end, { now: () => end + 1 });
      expect({ before, retained, premature, prematureStatus, actual, duplicate }).toEqual({
        before: 0, retained: 1, premature: 0, prematureStatus: null, actual: 1, duplicate: 0,
      });
      expect(harness.mockOrcaSendToSession).toHaveBeenCalledTimes(1);
      const callback = harness.mockOrcaSendToSession.mock.calls[0]![0];
      expect(callback.targetSessionId).toBe('sender');
      expect(callback.message).toContain(fast ? '状态: 执行异常' : '状态: 已完成');
      expect(callback.message).toContain('terminal-result');
      expect(callback.message).toContain(new Date(end).toISOString());
      expect(listHandoffWatches({ now: () => end + 1 })).toHaveLength(0);
    },
  );

  async function settleOnce(withoutDb = false) {
    const deps = { now: () => 21_000, ...(withoutDb ? { getDbClient: () => null } : {}) };
    expect(await handleHandoffTargetTurnSettled('target', 20_000, deps)).toBe(1);
    expect(await handleHandoffTargetTurnSettled('target', 21_000, deps)).toBe(0);
    expect(harness.mockOrcaSendToSession).toHaveBeenCalledTimes(1);
    return harness.mockOrcaSendToSession.mock.calls[0]![0].message as string;
  }

  it.each(['old assistant', 'old error', 'later turn', 'no reply', 'rewound', 'no db', 'no text'])(
    'does not infer the outcome from unavailable or unrelated output: %s', async (scenario) => {
      watch('sender', 10_000);
      if (scenario === 'old assistant') addMessage('unrelated', 'assistant', 9_999);
      if (scenario === 'old error') addMessage('unrelated', 'error', 9_999);
      if (scenario === 'later turn') addMessage('unrelated', 'assistant', 20_001);
      if (scenario === 'rewound') addMessage('unrelated', 'assistant', 15_000, 16_000);
      if (scenario === 'no text') addMessage('{"text":" "}', 'assistant', 15_000);
      const message = await settleOnce(scenario === 'no db');
      expect(message).not.toContain('unrelated');
      expect(message).not.toContain('状态: 已完成');
      expect(message).not.toContain('状态: 执行异常');
      expect(message).toContain('待核验');
    },
  );

  it.each([
    ['assistant', 10_000, '已完成'],
    ['error', 20_000, '执行异常'],
  ] as const)('keeps the %s at the window boundary even when a later turn has replied', async (role, at, status) => {
    watch('sender', 10_000);
    addMessage('current-result', role, at);
    addMessage('next-result', 'assistant', 20_001);
    const message = await settleOnce();
    expect(message).toContain('状态: ' + status);
    expect(message).toContain('current-result');
    expect(message).not.toContain('next-result');
  });

  it('checks the summary against each dispatcher registration separately', async () => {
    watch('first', 10_000);
    addMessage('first-only', 'assistant', 12_000);
    watch('second', 15_000);
    expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(2);
    const calls = harness.mockOrcaSendToSession.mock.calls.map(([call]) => call);
    expect(calls).toHaveLength(2);
    expect(calls.find(call => call.targetSessionId === 'first').message).toContain('first-only');
    const second = calls.find(call => call.targetSessionId === 'second').message;
    expect(second).not.toContain('first-only');
    expect(second).toContain('待核验');
  });

  it('reports error status when target session ended with a terminal error message', async () => {
    rawDb!.exec(`
      INSERT INTO sessions (id, title, created_at, updated_at) VALUES
        ('sess-cindy', 'Cindy 主会话', 100, 100),
        ('sess-hb04', 'HB04 发行打包', 100, 100);
      INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES
        ('m-err', 'c-err', 'sess-hb04', 'error', '{"error":"WeChat CLI login expired"}', 12000, NULL);
    `);

    registerHandoffWatch(
      {
        targetSessionId: 'sess-hb04',
        dispatcherSessionId: 'sess-cindy',
        dispatchSummary: 'Upload 1.0.202611303 preview',
        nowMs: 10_000,
      },
      { now: () => 10_000 },
    );

    const delivered = await handleHandoffTargetTurnSettled('sess-hb04', 12_500, {
      now: () => 12_500,
    });
    expect(delivered).toBe(1);
    const callArg = harness.mockOrcaSendToSession.mock.calls[0]?.[0] as {
      message: string;
    };
    expect(callArg.message).toContain('状态: 执行异常');
    expect(callArg.message).toContain('WeChat CLI login expired');
  });

  it('invokes addOnSessionTurnEndedListener from sessionActiveTurn even when _onTurnEndedPersisted is null', async () => {
    const events: Array<{ sessionId: string; endedAt: number }> = [];
    const unsubscribe = addOnSessionTurnEndedListener((sessionId, endedAt) => {
      events.push({ sessionId, endedAt });
    });

    markSessionTurnEnded('sess-target');
    await drainSessionActiveTurnWrites('sess-target');
    expect(events).toHaveLength(1);
    expect(events[0]?.sessionId).toBe('sess-target');
    expect(typeof events[0]?.endedAt).toBe('number');

    unsubscribe();
    markSessionTurnEnded('sess-target');
    await drainSessionActiveTurnWrites('sess-target');
    expect(events).toHaveLength(1);
  });

  function provision(client = 'qA', dispatcher = 'S', at = 1000) {
    registerHandoffWatch({
      targetSessionId: 'target', dispatcherSessionId: dispatcher, dispatchSummary: 'job-' + client.slice(1),
      provisioningInputClientId: client, nowMs: at, ttlMs: 5000,
    }, { now: () => at });
  }

  function settle(at: number, fault?: 'missing' | 'input' | 'queue' | 'client') {
    const db = dbClient!;
    return handleHandoffTargetTurnSettled('target', at, {
      now: () => vi.isFakeTimers() ? Date.now() : at,
      getDbClient: () => {
        if (fault === 'missing') return null;
        if (fault === 'client') throw new Error('private-detail');
        return {
          query: async <T,>(sql: string, params?: unknown[]) => {
            if ((fault === 'input' && sql.includes("role = 'user'"))
              || (fault === 'queue' && sql.includes('agent_input_queue_snapshots'))) {
              throw new Error('private-detail');
            }
            return db.query<T>(sql, params);
          },
        };
      },
    });
  }

  function receipt(dispatcher = 'S') {
    const messages = harness.mockOrcaSendToSession.mock.calls
      .filter(([arg]) => arg.targetSessionId === dispatcher).map(([arg]) => arg.message as string);
    expect(messages).toHaveLength(1);
    return messages[0]!;
  }

  it.each(['missing', 'input', 'client'] as const)('isolates A after a real end with %s failure', async fault => {
    provision();
    addMessage('qA', 'user', 1050);
    addMessage('answer-A', 'assistant', 1100);
    expect(await settle(1500, fault)).toBe(0);
    expect(listHandoffWatches({ now: () => 1500 })).toHaveLength(1);
    expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();
    addMessage('qB', 'user', 2000);
    addMessage('answer-B', 'assistant', 2100);
    expect(await settle(2200)).toBe(1);
    expect(await settle(2300)).toBe(0);
    const message = receipt();
    expect(message).toContain('原派单摘要: job-A');
    expect(message).not.toContain('answer-B');
    expect(message).toContain('answer-A');
    expect(message).toContain('状态: 已完成');
    expect(message).toContain(new Date(1500).toISOString());
    expect(harness.warn).toHaveBeenCalledExactlyOnceWith('handoff watch', {
      code: fault === 'input' ? 'INPUT_READ' : 'DB_UNAVAILABLE',
    });
    expect(JSON.stringify(harness.warn.mock.calls)).not.toMatch(/private-detail|answer-|job-|qA/);
  });

  it.each(['reload', 'same tick', 'withdrawn B', 'delayed', 'two senders'] as const)(
    'bounds output at the next input including %s', async scenario => {
      provision();
      addMessage('qA', 'user', 1050);
      addMessage('answer-A', 'assistant', 1100);
      if (scenario === 'reload') {
        expect(await settle(1500, 'input')).toBe(0);
        resetSessionHandoffWatchForTests();
      }
      const at = scenario === 'same tick' ? 1100 : 2000;
      if (scenario === 'two senders') provision('qB', 'second', 1900);
      addMessage('qB', 'user', at, scenario === 'withdrawn B' ? 2150 : null);
      addMessage('error-B', 'error', at);
      expect(await settle(2200)).toBe(scenario === 'two senders' ? 2 : 1);
      expect(receipt()).not.toContain('error-B');
      expect(receipt()).toContain('answer-A');
      if (scenario === 'two senders') {
        expect(receipt('second')).toContain('error-B');
        expect(receipt('second')).toContain('状态: 执行异常');
      }
    },
  );

  it.each(['withdrawn input', 'withdrawn output', 'missing output', 'preceding error', 'late output'])(
    'returns unverified without a defensible result for %s', async scenario => {
      provision();
      if (scenario === 'preceding error') addMessage('stale-error', 'error', 1050);
      addMessage('qA', 'user', 1050, scenario === 'withdrawn input' ? 1300 : null);
      if (scenario === 'withdrawn output') addMessage('gone', 'assistant', 1100, 1200);
      if (scenario === 'late output') {
        expect(await settle(1500, 'missing')).toBe(0);
        resetSessionHandoffWatchForTests();
        addMessage('unbound', 'assistant', 1600);
      }
      if (scenario !== 'preceding error') {
        addMessage('qB', 'user', 2000);
        addMessage('answer-B', 'assistant', 2100);
      }
      expect(await settle(2200)).toBe(1);
      expect(receipt()).toContain('结果待核验');
      expect(receipt()).not.toMatch(/answer-B|gone|unbound|stale-error/);
    },
  );

  it('holds through a queue SELECT fault even with a restorable message', async () => {
    provision();
    addMessage('qA', 'user', 1050);
    addMessage('answer-A', 'assistant', 1100);
    const item = { clientId: 'qB', text: 'b', persistedContent: 'b',
      chatMessage: { role: 'user', content: 'b' }, createOpts: { agentKind: 'codex' } };
    rawDb!.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)').run('target', JSON.stringify([item]), 1200);
    const first = await settle(1500, 'queue');
    expect({ first, retained: listHandoffWatches({ now: () => 1500 }).length,
      success: harness.mockOrcaSendToSession.mock.calls[0]?.[0].message.includes('已完成') ?? false })
      .toEqual({ first: 0, retained: 1, success: false });
    expect(await settle(1600)).toBe(0);
    rawDb!.exec("UPDATE agent_input_queue_snapshots SET payload = '[]'");
    addMessage('qB', 'user', 2000);
    addMessage('error-B', 'error', 2100);
    expect(await settle(2200)).toBe(1);
    expect(receipt()).toContain('answer-A');
    expect(receipt()).not.toContain('error-B');
    expect(JSON.stringify(harness.warn.mock.calls)).not.toContain('private-detail');
  });

  it.each(['missing', 'input', 'queue', 'pre-input error', 'reload'] as const)(
    'expires exactly once without another turn after %s', async fault => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
      provision();
      if (fault === 'pre-input error') addMessage('unconfirmed', 'error', 1050);
      else addMessage('qA', 'user', 1050);
      vi.setSystemTime(1500);
      expect(await settle(1500, fault === 'reload' ? 'input' : fault === 'pre-input error' ? undefined : fault)).toBe(0);
      if (fault === 'reload') {
        resetSessionHandoffWatchForTests();
        initSessionHandoffWatch();
      }
      await vi.advanceTimersByTimeAsync(4499);
      expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(receipt()).toContain('结果待核验');
      expect(receipt()).not.toMatch(/unconfirmed|已完成|执行异常/);
      expect(listHandoffWatches()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(10000);
      expect(harness.mockOrcaSendToSession).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('keeps the replacement when registration re-enters during a read', async () => {
    provision();
    addMessage('qA', 'user', 1050);
    addMessage('answer-A', 'assistant', 1100);
    const query = dbClient!.query.bind(dbClient!);
    vi.spyOn(dbClient!, 'query').mockImplementationOnce((sql, params) => {
      provision('qB', 'S', 1400);
      return query(sql, params);
    });
    expect(await settle(1500)).toBe(0);
    expect(listHandoffWatches({ now: () => 1500 })[0]?.provisioningInputClientId).toBe('qB');
    addMessage('qB', 'user', 2000);
    addMessage('answer-B', 'assistant', 2100);
    expect(await settle(2200)).toBe(1);
    expect(receipt()).toContain('answer-B');
  });

  it('throttles the failed lookup and distinguishes an absent input', async () => {
    provision();
    expect(await settle(1100)).toBe(0);
    expect(harness.warn).not.toHaveBeenCalled();
    expect(await settle(1200, 'input')).toBe(0);
    expect(await settle(1300, 'input')).toBe(0);
    expect(harness.warn).toHaveBeenCalledExactlyOnceWith('handoff watch', { code: 'INPUT_READ' });
    addMessage('qA', 'user', 1400);
    addMessage('answer-A', 'assistant', 1450);
    expect(await settle(1500)).toBe(1);
    expect(receipt()).toContain('answer-A');
  });

  it('never upgrades an ambiguous gap across unreadable endings to success', async () => {
    provision();
    expect(await settle(1020, 'missing')).toBe(0);
    addMessage('qA', 'user', 1050);
    expect(await settle(1500, 'missing')).toBe(0);
    resetSessionHandoffWatchForTests();
    addMessage('unconfirmed', 'error', 1600);
    expect(await settle(1700)).toBe(1);
    expect(receipt()).toContain('结果待核验');
    expect(receipt()).not.toContain('unconfirmed');
  });

  it('does not use earlier progress in place of a withdrawn final message', async () => {
    provision();
    addMessage('qA', 'user', 1050);
    addMessage('progress-only', 'assistant', 1100);
    addMessage('retracted', 'assistant', 1200, 1300);
    expect(await settle(1500)).toBe(1);
    expect(receipt()).toContain('结果待核验');
    expect(receipt()).not.toMatch(/progress-only|retracted/);
  });

  it.each(['replacement', 'invalidation', 'recovery'])('cancels obsolete expiry on %s', async reason => {
    vi.useFakeTimers();
    vi.setSystemTime(1500);
    provision();
    addMessage('qA', 'user', 1050);
    addMessage('answer-A', 'assistant', 1100);
    expect(await settle(1500, 'missing')).toBe(0);
    vi.setSystemTime(2000);
    if (reason === 'replacement') provision('qB', 'S', 2000);
    if (reason === 'invalidation') harness.invalidationListeners.forEach(fn => fn());
    if (reason === 'recovery') expect(await settle(2000)).toBe(1);
    await vi.advanceTimersByTimeAsync(5500);
    expect(harness.mockOrcaSendToSession).toHaveBeenCalledTimes(reason === 'recovery' ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds an ordinary watch on a queue fault and limits its recovery to the observed end', async () => {
    watch('S', 1000);
    addMessage('answer-A', 'assistant', 1100);
    expect(await settle(1500, 'queue')).toBe(0);
    addMessage('answer-B', 'assistant', 2100);
    expect(await settle(2200)).toBe(1);
    expect(receipt()).toContain('answer-A');
    expect(receipt()).not.toContain('answer-B');
  });

  it('keeps an unreadable snapshot out of the empty state', async () => {
    provision();
    addMessage('qA', 'user', 1050);
    addMessage('answer-A', 'assistant', 1100);
    rawDb!.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)').run('target', '{', 1200);
    expect(await settle(1500)).toBe(0);
    expect(listHandoffWatches({ now: () => 1500 })).toHaveLength(1);
    expect(harness.warn).toHaveBeenCalledExactlyOnceWith('handoff watch', { code: 'QUEUE_READ' });
  });

  it('retains a pending receipt if the first read spans expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(5999);
    provision();
    addMessage('qA', 'user', 1050);
    addMessage('answer-A', 'assistant', 1100);
    const query = dbClient!.query.bind(dbClient!);
    vi.spyOn(dbClient!, 'query').mockImplementationOnce((sql, params) => {
      vi.setSystemTime(6001);
      return query(sql, params);
    });
    expect(await settle(5999)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(receipt()).toContain('结果待核验');
    expect(receipt()).not.toContain('answer-A');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resumes an already due unresolved watch once on restart', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1500);
    provision();
    expect(await settle(1500, 'missing')).toBe(0);
    resetSessionHandoffWatchForTests();
    vi.setSystemTime(8000);
    initSessionHandoffWatch();
    await vi.advanceTimersByTimeAsync(1);
    expect(receipt()).toContain('结果待核验');
    resetSessionHandoffWatchForTests();
    initSessionHandoffWatch();
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.mockOrcaSendToSession).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  function gate() {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { wait, release };
  }

  function startClock() {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    initSessionHandoffWatch();
  }

  function changeOwner(id: string) {
    harness.invalidationListeners.forEach(fn => fn());
    harness.ownerId = id;
    harness.stableListeners.forEach(fn => fn());
  }

  function restart() {
    resetSessionHandoffWatchForTests();
    initSessionHandoffWatch();
  }

  function answer() {
    addMessage('qA', 'user', 1050);
    addMessage('answer-A', 'assistant', 1100);
  }

  function holdQueue() {
    const block = gate();
    const query = dbClient!.query.bind(dbClient!);
    vi.spyOn(dbClient!, 'query').mockImplementationOnce(async (sql, params) => {
      await block.wait;
      return query(sql, params);
    });
    return block;
  }

  it.each(['control', 'unrelated', 'reload', 'clear', 'replace', 'no-yield'])(
    'A protects the accepted ID across expiry and %s', async action => {
      startClock();
      const expires = 1000 + 86_400_000;
      registerHandoffWatch({
        targetSessionId: 'target', dispatcherSessionId: 'S', dispatchSummary: 'job-A',
        provisioningInputClientId: 'qA',
      });
      answer();
      vi.setSystemTime(expires - 1);
      const block = holdQueue();
      const running = settle(expires - 1);
      if (action !== 'no-yield') await vi.advanceTimersByTimeAsync(0);
      vi.setSystemTime(expires + 1);
      if (action === 'clear') clearHandoffWatchesForTarget('target');
      if (action === 'replace') provision('qB', 'S', expires + 1);
      if (action === 'unrelated' || action === 'reload' || action === 'no-yield') {
        registerHandoffWatch({ targetSessionId: 'elsewhere', dispatcherSessionId: 'X', dispatchSummary: 'X' });
      }
      if (action === 'reload' || action === 'no-yield') restart();
      block.release();
      await running;
      await vi.advanceTimersByTimeAsync(2);
      if (action === 'clear' || action === 'replace') {
        expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();
        expect(listHandoffWatches().map(w => w.provisioningInputClientId)).toEqual(action === 'clear' ? [] : ['qB']);
      } else {
        expect(receipt()).toContain('结果待核验');
        expect(receipt()).not.toContain('answer-A');
        expect(listHandoffWatches().map(w => w.dispatcherSessionId)).toEqual(action === 'control' ? [] : ['X']);
        expect(vi.getTimerCount()).toBe(0);
      }
    },
  );

  it('A resumes an interrupted read without widening the end or requiring a new event', async () => {
    startClock();
    provision();
    answer();
    vi.setSystemTime(1500);
    const block = holdQueue();
    const old = settle(1500);
    await vi.advanceTimersByTimeAsync(0);
    addMessage('unrelated', 'error', 1600);
    vi.setSystemTime(1700);
    restart();
    await vi.advanceTimersByTimeAsync(1);
    block.release();
    await old;
    expect(receipt()).toContain('answer-A');
    expect(receipt()).toContain(new Date(1500).toISOString());
    expect(receipt()).not.toContain('unrelated');
  });

  describe.each(['normal', 'expiry'])('B %s', phase => {
    it.each(['control', 'owner', 'switch-back', 'clear', 'replace', 'offline-expiry', 'path', 'rejected', 'throw'])(
      'checks each remaining watch after %s', async action => {
        startClock();
        provision('qA', 'S1');
        provision('qA', 'S2');
        answer();
        const block = gate();
        const attempts: string[] = [];
        harness.mockOrcaSendToSession.mockImplementation(async ({ targetSessionId }) => {
          attempts.push(harness.ownerId + '/' + targetSessionId);
          if (targetSessionId === 'S1') {
            await block.wait;
            if (action === 'throw') throw new Error('private-detail');
            if (action === 'rejected') return { ok: false };
          }
          return { ok: true };
        });
        vi.setSystemTime(1500);
        const normal = phase === 'normal';
        const running = settle(1500, normal ? undefined : 'missing');
        await vi.advanceTimersByTimeAsync(normal ? 0 : 4500);
        expect(attempts).toEqual(['owner-handoff-1/S1']);
        if (action === 'owner' || action === 'switch-back') changeOwner('owner-other');
        if (action === 'switch-back') changeOwner('owner-handoff-1');
        if (action === 'clear') clearHandoffWatchesForTarget('target');
        if (action === 'replace') provision('qB', 'S2', Date.now());
        if (action === 'path') harness.ownerId = 'owner-other';
        if (action === 'offline-expiry') {
          resetSessionHandoffWatchForTests();
          vi.setSystemTime(7000);
          initSessionHandoffWatch();
        }
        block.release();
        await running;
        await vi.advanceTimersByTimeAsync(1);
        if (action === 'owner' || action === 'path') {
          expect(attempts).toEqual(['owner-handoff-1/S1']);
          changeOwner('owner-handoff-1');
          await vi.advanceTimersByTimeAsync(1);
        }
        if (action === 'clear' || action === 'replace') {
          expect(attempts).toEqual(['owner-handoff-1/S1']);
          expect(listHandoffWatches().map(w => w.provisioningInputClientId)).toEqual(action === 'clear' ? [] : ['qB']);
          return;
        }
        expect(attempts).toEqual(['owner-handoff-1/S1', 'owner-handoff-1/S2']);
        const message = receipt('S2');
        expect(message).toContain(normal && action !== 'offline-expiry' ? 'answer-A' : '结果待核验');
        expect(message).toContain(new Date(1500).toISOString());
        restart();
        await vi.advanceTimersByTimeAsync(86_400_000);
        expect(attempts).toHaveLength(2);
        expect(listHandoffWatches()).toHaveLength(0);
        expect(JSON.stringify(harness.warn.mock.calls)).not.toContain('private-detail');
      },
    );
  });

  const itemB = {
    clientId: 'qB', text: 'private-queue', persistedContent: 'private-queue',
    chatMessage: { role: 'user', content: 'private-queue' }, createOpts: { agentKind: 'codex' },
  };
  const stopMarker = { type: 'orca-report-stop', version: 1 };
  const pauseMarker = { type: 'queue-user-paused', version: 1 };

  async function snapshot(entries: unknown[]) {
    await dbClient!.exec('INSERT OR REPLACE INTO agent_input_queue_snapshots VALUES (?, ?, ?)',
      ['target', JSON.stringify(entries), Date.now()]);
  }

  describe.each(['recover', 'expire'])('C %s', action => {
    it.each([
      ['null', [null]],
      ['missing content', [{ ...itemB, persistedContent: undefined }]],
      ['mixed marker', [stopMarker, null]],
      ['mixed message', [itemB, null]],
      ['bad wrapper', [{ type: 'unsent-input', generation: '', item: itemB }]],
      ['unknown metadata', [{ ...stopMarker, version: 2 }]],
      ['orphan replay', [{ type: 'accepted-history-replay', clientId: 'qB' }]],
      ['invalid edit', [itemB, { type: 'queue-edit-pending', version: 1, clientId: 'qB', confirmation: null }]],
    ] as Array<[string, unknown[]]>)('holds a damaged snapshot with %s', async (_, payload) => {
      startClock();
      provision();
      answer();
      await snapshot(payload);
      vi.setSystemTime(1500);
      expect(await settle(1500)).toBe(0);
      expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();
      expect(listHandoffWatches()).toHaveLength(1);
      expect(harness.warn).toHaveBeenCalledExactlyOnceWith('handoff watch', { code: 'QUEUE_READ' });
      expect(JSON.stringify(harness.warn.mock.calls)).not.toMatch(/private-queue|qB/);
      if (action === 'recover') {
        await snapshot([]);
        addMessage('qB', 'user', 2000);
        addMessage('error-B', 'error', 2100);
        vi.setSystemTime(2200);
        expect(await settle(2200)).toBe(1);
        expect(receipt()).toContain('answer-A');
        expect(receipt()).not.toContain('error-B');
      }
      await vi.advanceTimersByTimeAsync(6000);
      expect(receipt()).toContain(action === 'expire' ? '结果待核验' : 'answer-A');
      expect(listHandoffWatches()).toHaveLength(0);
    });
  });

  it.each([
    ['empty', [], false],
    ['stop', [stopMarker], false],
    ['valid', [itemB], true],
    ['paused', [itemB, stopMarker, pauseMarker], true],
    ['replay', [itemB, { type: 'accepted-history-replay', clientId: 'qB' }], true],
    ['unsent', [{ type: 'unsent-input', generation: 'g', item: itemB }, pauseMarker], true],
    ['receipts', [itemB, { type: 'queue-attachment-receipts', clientId: 'qB',
      receipts: [{ kind: 'cache', url: 'xdt-image://cache/a' }] }], true],
  ] as Array<[string, unknown[], boolean]>)('C recognizes %s from the snapshot codec', async (_, payload, pending) => {
    startClock();
    provision();
    answer();
    await snapshot(payload);
    vi.setSystemTime(1500);
    expect(await settle(1500)).toBe(pending ? 0 : 1);
    expect(harness.warn).not.toHaveBeenCalled();
    if (pending) {
      await vi.advanceTimersByTimeAsync(4500);
      expect(receipt()).toContain('结果待核验');
    } else expect(receipt()).toContain('answer-A');
  });

  it('D never promotes ordinary progress when the terminal response was rewound', async () => {
    watch('S', 1000);
    addMessage('progress-only', 'assistant', 1100);
    addMessage('withdrawn', 'assistant', 1200, 1300);
    expect(await settle(1500)).toBe(1);
    expect(receipt()).toContain('结果待核验');
    expect(receipt()).not.toMatch(/progress-only|withdrawn/);
  });

  it.each(['expiry', 'drain', 'reload-drain'])('D keeps ordinary pending semantics through %s', async action => {
    startClock();
    registerHandoffWatch({ targetSessionId: 'target', dispatcherSessionId: 'S', dispatchSummary: 'job', ttlMs: 5000 });
    await snapshot([itemB]);
    addMessage('progress-only', 'assistant', 1100);
    vi.setSystemTime(1500);
    expect(await settle(1500)).toBe(0);
    if (action === 'reload-drain') restart();
    if (action !== 'expiry') {
      await snapshot([]);
      addMessage('after-drain', 'assistant', 2100);
      vi.setSystemTime(2200);
      expect(await settle(2200)).toBe(1);
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(receipt()).toContain(action === 'expiry' ? '结果待核验' : 'after-drain');
    expect(receipt()).not.toContain('progress-only');
  });

  it.each(['query', 'normal send', 'expiry send'])('D bounds a stalled %s without replay', async action => {
    startClock();
    provision('qA', 'S1');
    provision('qA', 'S2');
    answer();
    vi.setSystemTime(1500);
    const blockedQuery = action === 'query';
    const block = blockedQuery ? holdQueue() : gate();
    if (!blockedQuery) harness.mockOrcaSendToSession.mockImplementationOnce(async () => {
      await block.wait;
      return { ok: true };
    });
    const running = settle(1500, action === 'expiry send' ? 'missing' : undefined);
    await vi.advanceTimersByTimeAsync(40_000);
    const attempts = harness.mockOrcaSendToSession.mock.calls.length;
    block.release();
    await running;
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    expect(receipt('S2')).toContain('结果待核验');
    expect(harness.mockOrcaSendToSession).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('fallback watchdog (reply-aware suppression)', () => {
    it('auto-silences on clean completion when downstream replied in-turn via send_to_session and keeps watch until turn end', async () => {
      rawDb!.exec(`
        INSERT INTO sessions (id, title, created_at, updated_at) VALUES
          ('target', 'Worker A', 100, 100);
      `);
      watch('sender', 10_000);
      expect(hasActiveHandoffWatch({ targetSessionId: 'target', dispatcherSessionId: 'sender' }, { now: () => 11_000 })).toBe(true);

      // Recording an in-turn reply MUST NOT delete the watch yet.
      expect(
        recordHandoffReply(
          { fromSessionId: 'target', toSessionId: 'sender', repliedAt: 12_000, message: 'Finished task cleanly' },
          { now: () => 12_000 },
        ),
      ).toBe(1);
      expect(listHandoffWatches({ now: () => 12_500 })).toHaveLength(1);
      expect(listHandoffWatches({ now: () => 12_500 })[0]?.repliedAtMs).toBe(12_000);

      // Reply fulfillment survives watch-store reload before settlement.
      resetSessionHandoffWatchForTests();
      expect(listHandoffWatches({ now: () => 13_000 })[0]?.repliedAtMs).toBe(12_000);

      addMessage('Done and reported back', 'assistant', 15_000);
      expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(0);
      expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();
      expect(listHandoffWatches({ now: () => 20_001 })).toHaveLength(0);
      expect(harness.info).toHaveBeenCalledWith(
        'handoff watch auto-silenced after in-turn reply',
        expect.objectContaining({
          targetSessionId: 'target',
          dispatcherSessionId: 'sender',
          repliedAtMs: 12_000,
          toolOnlyFinalTurn: false,
        }),
      );
    });

    it.each(['ordinary', 'provisioning'] as const)(
      'still fires fallback error callback after an interim reply when %s turn ends in error',
      async (kind) => {
        if (kind === 'provisioning') {
          registerHandoffWatch({
            targetSessionId: 'target',
            dispatcherSessionId: 'sender',
            dispatchSummary: 'job-A',
            provisioningInputClientId: 'qA',
            nowMs: 10_000,
            ttlMs: 60_000,
          }, { now: () => 10_000 });
          addMessage('qA', 'user', 10_500);
        } else {
          watch('sender', 10_000);
        }

        expect(
          recordHandoffReply(
            { fromSessionId: 'target', toSessionId: 'sender', repliedAt: 12_000, message: 'Halfway done' },
            { now: () => 12_000 },
          ),
        ).toBe(1);
        expect(listHandoffWatches({ now: () => 12_500 })).toHaveLength(1);

        addMessage('Fatal build crash', 'error', 15_000);
        expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(1);
        const message = receipt('sender');
        expect(message).toContain(HOST_HANDOFF_CALLBACK_MARKER);
        expect(message).toContain('状态: 执行异常 (endedAt: ');
        expect(message).toContain('触发原因: 下游执行异常/中断（兜底提醒；本轮曾收到阶段性回信）');
        expect(message).toContain('Fatal build crash');
        expect(listHandoffWatches({ now: () => 20_001 })).toHaveLength(0);
      },
    );

    it('emits standard error trigger reason without interim-reply note when error occurs with no prior reply', async () => {
      watch('sender', 10_000);
      addMessage('Unhandled crash', 'error', 15_000);
      expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(1);
      const message = receipt('sender');
      expect(message).toContain('状态: 执行异常 (endedAt: ');
      expect(message).toContain('触发原因: 下游执行异常/中断（兜底提醒）');
      expect(message).not.toContain('阶段性回信');
    });

    it('emits exact status and trigger-reason lines right after status on clean completion without reply', async () => {
      watch('sender', 10_000);
      addMessage('Quiet completion output', 'assistant', 15_000);
      expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(1);
      const message = receipt('sender');
      const lines = message.split('\n');
      expect(lines[0]).toBe(HOST_HANDOFF_CALLBACK_MARKER);
      expect(lines[2]).toMatch(/^状态: 已完成 \(endedAt: .+\)$/);
      expect(lines[3]).toBe('触发原因: 下游已结束但本轮未向派单方回信（兜底提醒）');
    });

    it.each(['no-assistant-row', 'empty-assistant-text', 'tool-use-only-json', 'provisioning-tool-only'] as const)(
      'auto-silences tool-only final turn (%s) when a valid in-turn reply was recorded',
      async (scenario) => {
        if (scenario === 'provisioning-tool-only') {
          registerHandoffWatch({
            targetSessionId: 'target',
            dispatcherSessionId: 'sender',
            dispatchSummary: 'job-A',
            provisioningInputClientId: 'qA',
            nowMs: 10_000,
            ttlMs: 60_000,
          }, { now: () => 10_000 });
          addMessage('qA', 'user', 10_500);
        } else {
          watch('sender', 10_000);
        }
        if (scenario === 'empty-assistant-text') addMessage('{"text":"   "}', 'assistant', 14_000);
        if (scenario === 'tool-use-only-json') {
          addMessage('[{"type":"tool_use","name":"send_to_session"}]', 'assistant', 14_000);
        }

        expect(
          recordHandoffReply(
            { fromSessionId: 'target', toSessionId: 'sender', repliedAt: 13_000, message: 'Formal tool reply' },
            { now: () => 13_000 },
          ),
        ).toBe(1);

        expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(0);
        expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();
        expect(listHandoffWatches({ now: () => 20_001 })).toHaveLength(0);
        expect(harness.info).toHaveBeenCalledWith(
          'handoff watch auto-silenced after in-turn reply',
          expect.objectContaining({ toolOnlyFinalTurn: true }),
        );
      },
    );

    it('emits unverified fallback trigger reason when tool-only turn finishes without any reply', async () => {
      watch('sender', 10_000);
      expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(1);
      const message = receipt('sender');
      expect(message).toContain('状态: 结果待核验 (endedAt: ');
      expect(message).toContain('触发原因: 下游结束但结果待核验且未向派单方回信（兜底提醒）');
    });

    it('isolates queued overlapping turns: reply from prior turn while queue pending does NOT silence the queued watch', async () => {
      watch('sender', 10_000);
      await snapshot([itemB]);
      // Prior turn sends reply at 12_000 before the queued dispatch even runs.
      expect(
        recordHandoffReply(
          { fromSessionId: 'target', toSessionId: 'sender', repliedAt: 12_000, message: 'Reply from previous turn' },
          { now: () => 12_000 },
        ),
      ).toBe(1);

      // Prior turn ends at 15_000 while queue is still pending -> deferred, boundary advances to 15_000.
      expect(await handleHandoffTargetTurnSettled('target', 15_000, { now: () => 15_000 })).toBe(0);
      expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();

      // Queue drains and the new queued turn finishes cleanly at 20_000 WITHOUT replying.
      await snapshot([]);
      addMessage('Queued turn output without reply', 'assistant', 19_000);
      expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(1);
      const message = receipt('sender');
      expect(message).toContain('状态: 已完成');
      expect(message).toContain('触发原因: 下游已结束但本轮未向派单方回信（兜底提醒）');
      expect(message).toContain('Queued turn output without reply');
    });

    it('isolates overlapping turns via stale prior turn end (< 300ms delay) and active_turn_started_at', async () => {
      // Case 1: prior turn replies at 10_100 and finishes at 10_200 (< registeredAtMs + 300).
      watch('sender-stale', 10_000);
      recordHandoffReply({ fromSessionId: 'target', toSessionId: 'sender-stale', repliedAt: 10_100 }, { now: () => 10_100 });
      expect(await handleHandoffTargetTurnSettled('target', 10_200, { now: () => 10_200 })).toBe(0);
      addMessage('New turn result', 'assistant', 18_000);
      expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(1);
      expect(receipt('sender-stale')).toContain('触发原因: 下游已结束但本轮未向派单方回信（兜底提醒）');

      // Case 2: active_turn_started_at advances to 35_000 without an observed prior turn-end event.
      harness.mockOrcaSendToSession.mockReset();
      harness.mockOrcaSendToSession.mockResolvedValue({ ok: true });
      rawDb!.exec(`
        INSERT OR REPLACE INTO sessions (id, title, active_turn_started_at, created_at, updated_at) VALUES
          ('target', 'Worker A', 35000, 100, 100);
      `);
      watch('sender-active-start', 30_000);
      recordHandoffReply({ fromSessionId: 'target', toSessionId: 'sender-active-start', repliedAt: 32_000 }, { now: () => 32_000 });
      addMessage('Second turn result', 'assistant', 38_000);
      expect(await handleHandoffTargetTurnSettled('target', 40_000, { now: () => 40_000 })).toBe(1);
      expect(receipt('sender-active-start')).toContain('Second turn result');

      // If the new turn itself replies strictly after active_turn_started_at (36_000 > 35_000), it DOES silence.
      harness.mockOrcaSendToSession.mockReset();
      harness.mockOrcaSendToSession.mockResolvedValue({ ok: true });
      watch('sender-active-replied', 30_000);
      recordHandoffReply({ fromSessionId: 'target', toSessionId: 'sender-active-replied', repliedAt: 36_000 }, { now: () => 36_000 });
      expect(await handleHandoffTargetTurnSettled('target', 40_000, { now: () => 40_000 })).toBe(0);
      expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();
    });

    it('isolates provisioning watch boundary against prior-turn replies before input_at and exact-boundary timestamps', async () => {
      registerHandoffWatch({
        targetSessionId: 'target',
        dispatcherSessionId: 'sender',
        dispatchSummary: 'job-A',
        provisioningInputClientId: 'qA',
        nowMs: 10_000,
        ttlMs: 60_000,
      }, { now: () => 10_000 });
      // Reply before qA enters messages (12_000 < input_at 15_000) and at exact boundary (15_000 === input_at) MUST NOT silence.
      recordHandoffReply({ fromSessionId: 'target', toSessionId: 'sender', repliedAt: 12_000 }, { now: () => 12_000 });
      recordHandoffReply({ fromSessionId: 'target', toSessionId: 'sender', repliedAt: 15_000 }, { now: () => 15_000 });
      addMessage('qA', 'user', 15_000);
      addMessage('Provisioned result', 'assistant', 18_000);
      expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(1);
      expect(receipt('sender')).toContain('Provisioned result');
      expect(receipt('sender')).toContain('触发原因: 下游已结束但本轮未向派单方回信（兜底提醒）');
    });

    it('re-checks late-race reply state right before emitting callback', async () => {
      watch('sender', 10_000);
      addMessage('Clean output', 'assistant', 15_000);
      const block = holdQueue();
      const settling = handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 });
      await Promise.resolve();
      // Outbound send_to_session finishes concurrently while DB check is in-flight!
      recordHandoffReply({ fromSessionId: 'target', toSessionId: 'sender', repliedAt: 20_005 }, { now: () => 20_005 });
      block.release();
      expect(await settling).toBe(0);
      expect(harness.mockOrcaSendToSession).not.toHaveBeenCalled();
      expect(listHandoffWatches({ now: () => 20_010 })).toHaveLength(0);
    });

    it('isolates multiple dispatchers and ignores self-sends and callback marker echoes', async () => {
      watch('sender-1', 10_000);
      watch('sender-2', 10_000);
      // Self-send and callback echo must be ignored.
      expect(recordHandoffReply({ fromSessionId: 'target', toSessionId: 'target', repliedAt: 11_000 }, { now: () => 11_000 })).toBe(0);
      expect(
        recordHandoffReply(
          {
            fromSessionId: 'target',
            toSessionId: 'sender-2',
            repliedAt: 11_500,
            message: `${HOST_HANDOFF_CALLBACK_MARKER}\nnot a real reply`,
          },
          { now: () => 11_500 },
        ),
      ).toBe(0);
      // Reply using local:: prefix normalizes cleanly and silences only sender-1.
      expect(
        recordHandoffReply(
          { fromSessionId: 'local::target', toSessionId: 'local::sender-1', repliedAt: 12_000, message: 'Reply to 1' },
          { now: () => 12_000 },
        ),
      ).toBe(1);

      addMessage('Turn output', 'assistant', 15_000);
      expect(await handleHandoffTargetTurnSettled('target', 20_000, { now: () => 20_000 })).toBe(1);
      expect(harness.mockOrcaSendToSession).toHaveBeenCalledTimes(1);
      expect(harness.mockOrcaSendToSession.mock.calls[0]?.[0]?.targetSessionId).toBe('sender-2');
    });
  });
});
