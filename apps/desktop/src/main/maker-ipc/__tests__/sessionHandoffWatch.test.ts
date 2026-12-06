import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  root: '',
  ownerId: 'owner-handoff-1',
  invalidationListeners: new Set<() => void>(),
  mockOrcaSendToSession: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => harness.root },
}));

vi.mock('../../appSessionState.js', () => ({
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
  listHandoffWatches,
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
    harness.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-handoff-watch-'));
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
        ('m1', 'c1', 'sess-m01', 'assistant', '{"text":"Wave 2.8 finished, QR ready at m081-preview-qr.html"}', 5000, NULL);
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
});
