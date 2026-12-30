import fs from 'node:fs';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  root: '',
  ownerId: 'owner-outbound-1',
}));

vi.mock('electron', () => ({
  app: { getPath: () => harness.root },
}));

vi.mock('../../appSessionState.js', () => ({
  onAppSessionStable: () => () => {},
  onAppSessionInvalidated: () => () => {},
  ownerScopedUserDataPath: (...parts: string[]) =>
    path.join(harness.root, 'owners', harness.ownerId, ...parts),
}));

vi.mock('../../maker-ipc/register.js', () => ({
  tryGetOrcaCollabService: () => null,
}));

import {
  HOST_HANDOFF_CALLBACK_MARKER,
  hasActiveHandoffWatch,
  listHandoffWatches,
  recordHandoffReply,
  registerHandoffWatch,
  resetSessionHandoffWatchForTests,
} from '../../maker-ipc/sessionHandoffWatch.js';
import { withRemotePluginTaskCreation } from '../../maker-ipc/remotePluginTaskReturn.js';

const source = readFileSync(new URL('../mcp-providers.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const sendToSessionStart = source.indexOf('      sendToSession: guardSharedTaskDispatch(');
const sendToSessionChunk = source.slice(sendToSessionStart, source.indexOf('      botMessaging:', sendToSessionStart));
const wiredSendToSession = ts.transpileModule(`return {${sendToSessionChunk}}.sendToSession;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const remoteStart = source.indexOf('            sendToRemoteSession: guardSharedTaskDispatch(');
const remoteEnd = source.indexOf('          }\n        : {}),', remoteStart);
const sendToRemoteChunk = source.slice(remoteStart, remoteEnd);
const wiredSendToRemote = ts.transpileModule(`return {${sendToRemoteChunk}}.sendToRemoteSession;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

interface OutboundFixtureOptions {
  movedRejection?: (targetSessionId: string) => unknown;
  deliverToMovedTask?: (movedTo: unknown, req: unknown) => Promise<Record<string, unknown>>;
  remoteSessionHandoff?: (target: unknown, req: unknown) => Promise<Record<string, unknown>>;
  readTaskActionDispatchReceipt?: (targetSessionId: string | undefined, senderSessionId: string | undefined) => { status?: string } | undefined;
  localDeviceId?: string;
}

function createOutboundFixture(opts: OutboundFixtureOptions = {}) {
  const localDeviceId = opts.localDeviceId ?? 'local-dev';
  const send = vi.fn(async (params: { targetSessionId?: string }) => ({
    ok: true,
    wakeKind: 'queued',
    targetSessionId: params.targetSessionId ?? 'new-task',
    targetTitle: 'Target Title' as string | null,
    targetLastUserSendAt: null,
    agentKind: 'codex',
  }));
  const deliverToMovedTask = vi.fn(
    opts.deliverToMovedTask ?? (async (movedTo: { deviceId: string; sessionId: string }) => ({
      ok: true,
      wakeKind: 'queued',
      agentKind: 'codex',
      targetTitle: 'Moved Target',
      targetLastUserSendAt: null,
      movedTo,
    })),
  );
  const remoteSessionHandoff = vi.fn(
    opts.remoteSessionHandoff ?? (async () => ({
      ok: true,
      wakeKind: 'queued',
      agentKind: 'codex',
      targetTitle: 'Remote Target',
      targetLastUserSendAt: null,
    })),
  );
  const movedReceipt = (movedTo: { deviceId: string; sessionId: string; deviceName?: string }) => ({
    targetSessionId: movedTo.deviceId === localDeviceId ? movedTo.sessionId : `${movedTo.deviceId}::${movedTo.sessionId}`,
    ...(movedTo.deviceName ? { deviceName: movedTo.deviceName } : {}),
  });

  const deps = {
    HOST_HANDOFF_CALLBACK_MARKER,
    registerHandoffWatch,
    recordHandoffReply,
    hasActiveHandoffWatch,
    readTaskActionDispatchReceipt: opts.readTaskActionDispatchReceipt ?? (() => undefined),
    isTaskActionAdmittedByReceiptRoute: () => false,
    guardSharedTaskDispatch: (_dispatcherOf: unknown, fn: unknown) => fn,
    tryGetOrcaCollabService: () => ({ sendToSession: send }),
    captureBotCreatedTaskResponsibility: vi.fn(async () => null),
    beginTeammateTaskCreation: vi.fn(() => vi.fn()),
    reportGroupTaskCreated: vi.fn(),
    reportGroupTaskResumed: vi.fn(async () => {}),
    normalizeAutoTitle,
    getDeviceId: () => localDeviceId,
    checkWorktreeBaseRefArg: () => ({ ok: true }),
    randomUUID: () => 'child-uuid',
    captureRemotePluginTaskOpener: vi.fn(() => null),
    withRemotePluginTaskCreation,
    remoteSessionHandoff,
    remoteHandoffSender: vi.fn(async (id?: string) => ({ sessionId: id ?? 'unknown' })),
    movedTaskRejection: vi.fn(opts.movedRejection ?? (() => null)),
    deliverToMovedTask,
    movedReceipt,
    withReplyAccessPrompt: <T>(result: T) => result,
    replyAccessReceipt: () => ({}),
  };

  const sendToSession = new Function(...Object.keys(deps), wiredSendToSession)(...Object.values(deps)) as (params: {
    targetSessionId?: string;
    dispatcherSessionId?: string;
    message: string;
    notifyOnComplete?: boolean;
    receiptStatus?: 'done' | 'failed' | 'blocked';
    silent?: boolean;
  }) => Promise<Record<string, unknown>>;

  const sendToRemoteSession = new Function(...Object.keys(deps), wiredSendToRemote)(...Object.values(deps)) as (params: {
    deviceId: string;
    sessionId: string;
    message: string;
    dispatcherSessionId?: string;
    silent?: boolean;
  }) => Promise<Record<string, unknown>>;

  return { sendToSession, sendToRemoteSession, send, deliverToMovedTask, remoteSessionHandoff };
}

describe('send_to_session outbound handoff watchdog hooks & anti-ping-pong', () => {
  beforeEach(() => {
    harness.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-handoff-outbound-'));
    resetSessionHandoffWatchForTests();
  });

  afterEach(() => {
    resetSessionHandoffWatchForTests();
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it('intercepts plain local direct reply without receipt_status, records reply, and blocks reverse ping-pong watch', async () => {
    const f = createOutboundFixture();

    // Step 1: dispatcher -> worker registers forward watch.
    const dispatchRes = await f.sendToSession({
      dispatcherSessionId: 'dispatcher-1',
      targetSessionId: 'worker-1',
      message: 'Please analyze issue #42',
    });
    expect(dispatchRes.ok).toBe(true);
    expect(listHandoffWatches()).toHaveLength(1);
    expect(hasActiveHandoffWatch({ targetSessionId: 'worker-1', dispatcherSessionId: 'dispatcher-1' })).toBe(true);

    // Step 2: worker -> dispatcher sends plain reply (NO receipt_status, NO notify_on_complete).
    const replyRes = await f.sendToSession({
      dispatcherSessionId: 'worker-1',
      targetSessionId: 'dispatcher-1',
      message: 'Issue #42 root cause found and fixed',
    });
    expect(replyRes.ok).toBe(true);

    // Forward watch MUST still exist (not deleted before turn settlement) with repliedAtMs recorded!
    const watches = listHandoffWatches();
    expect(watches).toHaveLength(1);
    expect(watches[0]?.targetSessionId).toBe('worker-1');
    expect(watches[0]?.dispatcherSessionId).toBe('dispatcher-1');
    expect(typeof watches[0]?.repliedAtMs).toBe('number');
    // Anti-ping-pong: NO reverse watch registered back on dispatcher-1!
    expect(hasActiveHandoffWatch({ targetSessionId: 'dispatcher-1', dispatcherSessionId: 'worker-1' })).toBe(false);
  });

  it('anti-ping-pong suppresses reverse watch when receipt_status is provided (via arg or ALS), unless notifyOnComplete: true', async () => {
    const f = createOutboundFixture();

    // No active watch exists, but receiptStatus is provided -> must NOT register reverse watch.
    await f.sendToSession({
      dispatcherSessionId: 'worker-1',
      targetSessionId: 'dispatcher-1',
      message: 'Done',
      receiptStatus: 'done',
    });
    expect(listHandoffWatches()).toHaveLength(0);

    // ALS dispatchReceipt with status also suppresses reverse watch even if receiptStatus param is omitted.
    const fAls = createOutboundFixture({
      readTaskActionDispatchReceipt: (target, sender) =>
        target === 'dispatcher-1' && sender === 'worker-1' ? { status: 'done' } : undefined,
    });
    await fAls.sendToSession({
      dispatcherSessionId: 'worker-1',
      targetSessionId: 'dispatcher-1',
      message: 'Done via ALS',
    });
    expect(listHandoffWatches()).toHaveLength(0);

    // Explicit notifyOnComplete: true overrides anti-ping-pong on both receiptStatus and reverse-watch replies.
    registerHandoffWatch({
      targetSessionId: 'worker-1',
      dispatcherSessionId: 'dispatcher-1',
      dispatchSummary: 'original',
    });
    await f.sendToSession({
      dispatcherSessionId: 'worker-1',
      targetSessionId: 'dispatcher-1',
      message: 'Reply expecting follow-up callback',
      receiptStatus: 'blocked',
      notifyOnComplete: true,
    });
    expect(hasActiveHandoffWatch({ targetSessionId: 'dispatcher-1', dispatcherSessionId: 'worker-1' })).toBe(true);
    expect(listHandoffWatches().find(w => w.targetSessionId === 'worker-1')?.repliedAtMs).toBeTypeOf('number');
  });

  it('ignores self-sends, callback marker echoes, and failed deliveries', async () => {
    const f = createOutboundFixture();
    registerHandoffWatch({
      targetSessionId: 'worker-1',
      dispatcherSessionId: 'dispatcher-1',
      dispatchSummary: 'task',
    });

    // Self-send
    await f.sendToSession({
      dispatcherSessionId: 'worker-1',
      targetSessionId: 'worker-1',
      message: 'note to self',
    });
    // Callback marker echo
    await f.sendToSession({
      dispatcherSessionId: 'worker-1',
      targetSessionId: 'dispatcher-1',
      message: `${HOST_HANDOFF_CALLBACK_MARKER}\necho`,
    });
    // Failed delivery
    f.send.mockResolvedValueOnce({
      ok: false,
      wakeKind: 'queued',
      targetSessionId: 'dispatcher-1',
      targetTitle: null,
      targetLastUserSendAt: null,
      agentKind: 'codex',
    });
    await f.sendToSession({
      dispatcherSessionId: 'worker-1',
      targetSessionId: 'dispatcher-1',
      message: 'delivery failed',
    });

    const watches = listHandoffWatches();
    expect(watches).toHaveLength(1);
    expect(watches[0]?.repliedAtMs).toBeUndefined();
    expect(hasActiveHandoffWatch({ targetSessionId: 'dispatcher-1', dispatcherSessionId: 'worker-1' })).toBe(false);
  });

  it('intercepts task-relocated local delivery, records reply on original dispatcher watch, and prevents ping-pong', async () => {
    registerHandoffWatch({
      targetSessionId: 'worker-1',
      dispatcherSessionId: 'dispatcher-old',
      dispatchSummary: 'relocated dispatcher test',
    });

    const f = createOutboundFixture({
      localDeviceId: 'local-dev',
      movedRejection: (target) =>
        target === 'dispatcher-old'
          ? { ok: false, errorCode: 'TASK_MOVED', message: 'moved', movedTo: { deviceId: 'local-dev', sessionId: 'dispatcher-new' } }
          : null,
    });

    const res = await f.sendToSession({
      dispatcherSessionId: 'worker-1',
      targetSessionId: 'dispatcher-old',
      message: 'Result sent after dispatcher moved locally',
    });
    expect(res.ok).toBe(true);
    expect(res.targetSessionId).toBe('dispatcher-new');

    const watches = listHandoffWatches();
    expect(watches).toHaveLength(1);
    expect(watches[0]?.dispatcherSessionId).toBe('dispatcher-old');
    expect(watches[0]?.repliedAtMs).toBeTypeOf('number');
    // Anti-ping-pong: must NOT register reverse watch on dispatcher-new!
    expect(hasActiveHandoffWatch({ targetSessionId: 'dispatcher-new', dispatcherSessionId: 'worker-1' })).toBe(false);
  });

  it('registers fallback watch on forward task-relocated local delivery when not a reply', async () => {
    const f = createOutboundFixture({
      localDeviceId: 'local-dev',
      movedRejection: (target) =>
        target === 'worker-old'
          ? { ok: false, errorCode: 'TASK_MOVED', message: 'moved', movedTo: { deviceId: 'local-dev', sessionId: 'worker-new' } }
          : null,
    });

    const res = await f.sendToSession({
      dispatcherSessionId: 'dispatcher-1',
      targetSessionId: 'worker-old',
      message: 'Forward work to relocated local worker',
    });
    expect(res.ok).toBe(true);
    expect(hasActiveHandoffWatch({ targetSessionId: 'worker-new', dispatcherSessionId: 'dispatcher-1' })).toBe(true);
  });

  it('intercepts cross-device remote delivery (and remote TASK_MOVED back to local) and records handoff reply', async () => {
    registerHandoffWatch({
      targetSessionId: 'worker-local',
      dispatcherSessionId: 'peer-1::disp-remote',
      dispatchSummary: 'remote dispatch',
    });

    const f = createOutboundFixture();
    const res = await f.sendToRemoteSession({
      deviceId: 'peer-1',
      sessionId: 'disp-remote',
      dispatcherSessionId: 'worker-local',
      message: 'Remote reply delivered',
    });
    expect(res.ok).toBe(true);
    expect(listHandoffWatches().find(w => w.dispatcherSessionId === 'peer-1::disp-remote')?.repliedAtMs).toBeTypeOf('number');

    // Also cover remote TASK_MOVED back onto local device.
    registerHandoffWatch({
      targetSessionId: 'worker-local',
      dispatcherSessionId: 'disp-moved-home',
      dispatchSummary: 'moved home dispatch',
    });
    const fMoved = createOutboundFixture({
      localDeviceId: 'local-dev',
      remoteSessionHandoff: async () => ({
        ok: false,
        errorCode: 'TASK_MOVED',
        message: 'moved home',
        movedTo: { deviceId: 'local-dev', sessionId: 'disp-moved-home' },
      }),
    });
    const movedRes = await fMoved.sendToRemoteSession({
      deviceId: 'peer-2',
      sessionId: 'disp-stale',
      dispatcherSessionId: 'worker-local',
      message: 'Reply following task moved home',
    });
    expect(movedRes.ok).toBe(true);
    expect(listHandoffWatches().find(w => w.dispatcherSessionId === 'disp-moved-home')?.repliedAtMs).toBeTypeOf('number');

    // Callback marker echo over remote path must NOT record reply.
    registerHandoffWatch({
      targetSessionId: 'worker-local',
      dispatcherSessionId: 'peer-3::disp-echo',
      dispatchSummary: 'echo guard',
    });
    await f.sendToRemoteSession({
      deviceId: 'peer-3',
      sessionId: 'disp-echo',
      dispatcherSessionId: 'worker-local',
      message: `${HOST_HANDOFF_CALLBACK_MARKER}\necho`,
    });
    expect(listHandoffWatches().find(w => w.dispatcherSessionId === 'peer-3::disp-echo')?.repliedAtMs).toBeUndefined();
  });
});
