import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { onAppSessionInvalidated, ownerScopedUserDataPath } from '../appSessionState.js';
import { isRestorableQueuedMessage } from '../localDb/agentInputQueueSnapshots.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { addOnSessionTurnEndedListener } from '../localDb/sessionActiveTurn.js';
import { createLogger } from '../logger.js';
import { tryGetOrcaCollabService } from './register.js';

const log = createLogger('maker-ipc:handoff-watch');

export const HOST_HANDOFF_CALLBACK_MARKER = '[HOST_HANDOFF_CALLBACK]';
const HANDOFF_WATCH_FILE_NAME = 'handoff-watches.v1.json';
const DEFAULT_WATCH_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_TURN_END_SETTLE_DELAY_MS = 300;
const MAX_SUMMARY_CHARS = 240;
const MAX_SNIPPET_CHARS = 600;

export interface HandoffWatchEntry {
  id: string;
  targetSessionId: string;
  dispatcherSessionId: string;
  targetTitle?: string;
  dispatchSummary: string;
  registeredAtMs: number;
  expiresAtMs: number;
}

export interface RegisterHandoffWatchInput {
  targetSessionId: string;
  dispatcherSessionId: string;
  targetTitle?: string | null;
  dispatchSummary: string;
  ttlMs?: number;
  nowMs?: number;
}

export interface HandoffWatchDbClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface HandoffWatchDeps {
  getDbClient: () => HandoffWatchDbClient | null;
  sendToSession: (params: {
    targetSessionId: string;
    message: string;
  }) => Promise<{ ok: boolean; errorCode?: string; message?: string }>;
  now: () => number;
  resolveStoreFilePath: () => string;
}

interface PersistedHandoffWatchStoreV1 {
  version: 1;
  watches: HandoffWatchEntry[];
}

let cachedWatches: HandoffWatchEntry[] | null = null;
let cachedFilePath: string | null = null;
let sessionInvalidationUnsub: (() => void) | null = null;
let turnEndedUnsub: (() => void) | null = null;
let settleChain: Promise<unknown> = Promise.resolve();

function defaultDeps(): HandoffWatchDeps {
  return {
    getDbClient: () => tryGetDbClient(),
    sendToSession: async ({ targetSessionId, message }) => {
      const svc = tryGetOrcaCollabService();
      if (!svc) {
        return { ok: false, errorCode: 'HOST_NOT_READY', message: 'orca collab service not initialized' };
      }
      return svc.sendToSession({ targetSessionId, message });
    },
    now: () => Date.now(),
    resolveStoreFilePath: () => ownerScopedUserDataPath(HANDOFF_WATCH_FILE_NAME),
  };
}

function resolveDeps(overrides?: Partial<HandoffWatchDeps>): HandoffWatchDeps {
  const base = defaultDeps();
  return overrides ? { ...base, ...overrides } : base;
}

function ensureSessionInvalidationHook(): void {
  if (sessionInvalidationUnsub) return;
  try {
    sessionInvalidationUnsub = onAppSessionInvalidated(() => {
      cachedWatches = null;
      cachedFilePath = null;
    });
  } catch {
    // App session state may not be initialized in isolated unit tests.
  }
}

function truncateText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function normalizeWatchEntry(raw: unknown): HandoffWatchEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== 'string'
    || typeof r.targetSessionId !== 'string'
    || typeof r.dispatcherSessionId !== 'string'
    || typeof r.dispatchSummary !== 'string'
    || typeof r.registeredAtMs !== 'number'
    || typeof r.expiresAtMs !== 'number'
  ) {
    return null;
  }
  if (!r.id || !r.targetSessionId || !r.dispatcherSessionId) return null;
  return {
    id: r.id,
    targetSessionId: r.targetSessionId,
    dispatcherSessionId: r.dispatcherSessionId,
    ...(typeof r.targetTitle === 'string' && r.targetTitle.trim() ? { targetTitle: r.targetTitle.trim() } : {}),
    dispatchSummary: truncateText(r.dispatchSummary, MAX_SUMMARY_CHARS),
    registeredAtMs: r.registeredAtMs,
    expiresAtMs: r.expiresAtMs,
  };
}

function loadWatches(deps: HandoffWatchDeps): HandoffWatchEntry[] {
  ensureSessionInvalidationHook();
  const filePath = deps.resolveStoreFilePath();
  if (cachedWatches && cachedFilePath === filePath) {
    return cachedWatches;
  }
  cachedFilePath = filePath;
  try {
    if (!fs.existsSync(filePath)) {
      cachedWatches = [];
      return cachedWatches;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedHandoffWatchStoreV1>;
    const list = Array.isArray(parsed?.watches)
      ? parsed.watches.map(normalizeWatchEntry).filter((w): w is HandoffWatchEntry => w !== null)
      : [];
    cachedWatches = list;
  } catch (err) {
    log.warn('failed to read handoff watch store; starting empty', {
      filePath,
      error: err instanceof Error ? err.message : String(err),
    });
    cachedWatches = [];
  }
  return cachedWatches;
}

function persistWatches(watches: HandoffWatchEntry[], deps: HandoffWatchDeps): void {
  const filePath = deps.resolveStoreFilePath();
  cachedWatches = watches;
  cachedFilePath = filePath;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload: PersistedHandoffWatchStoreV1 = {
    version: 1,
    watches,
  };
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function pruneExpired(watches: HandoffWatchEntry[], nowMs: number): { active: HandoffWatchEntry[]; changed: boolean } {
  const active = watches.filter((w) => w.expiresAtMs > nowMs);
  return { active, changed: active.length !== watches.length };
}

export function listHandoffWatches(depsOverrides?: Partial<HandoffWatchDeps>): HandoffWatchEntry[] {
  const deps = resolveDeps(depsOverrides);
  const { active } = pruneExpired(loadWatches(deps), deps.now());
  return active.map((w) => ({ ...w }));
}

export function registerHandoffWatch(
  input: RegisterHandoffWatchInput,
  depsOverrides?: Partial<HandoffWatchDeps>,
): HandoffWatchEntry | null {
  const targetSessionId = input.targetSessionId?.trim();
  const dispatcherSessionId = input.dispatcherSessionId?.trim();
  if (!targetSessionId || !dispatcherSessionId) return null;
  if (targetSessionId === dispatcherSessionId) return null;
  if (!input.dispatchSummary || input.dispatchSummary.includes(HOST_HANDOFF_CALLBACK_MARKER)) {
    return null;
  }

  const deps = resolveDeps(depsOverrides);
  const nowMs = input.nowMs ?? deps.now();
  const ttlMs = input.ttlMs && input.ttlMs > 0 ? input.ttlMs : DEFAULT_WATCH_TTL_MS;
  const entry: HandoffWatchEntry = {
    id: randomUUID(),
    targetSessionId,
    dispatcherSessionId,
    ...(input.targetTitle?.trim() ? { targetTitle: input.targetTitle.trim() } : {}),
    dispatchSummary: truncateText(input.dispatchSummary, MAX_SUMMARY_CHARS),
    registeredAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };

  const { active } = pruneExpired(loadWatches(deps), nowMs);
  const next = active.filter(
    (w) => !(w.targetSessionId === targetSessionId && w.dispatcherSessionId === dispatcherSessionId),
  );
  next.push(entry);
  persistWatches(next, deps);
  return { ...entry };
}

export function clearHandoffWatchesForTarget(
  targetSessionId: string,
  depsOverrides?: Partial<HandoffWatchDeps>,
): void {
  const deps = resolveDeps(depsOverrides);
  const existing = loadWatches(deps);
  const next = existing.filter((w) => w.targetSessionId !== targetSessionId);
  if (next.length !== existing.length) {
    persistWatches(next, deps);
  }
}

async function hasPendingQueuedInputs(db: HandoffWatchDbClient, sessionId: string): Promise<boolean> {
  try {
    const rows = await db.query<{ payload?: unknown }>(
      'SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ? LIMIT 1',
      [sessionId],
    );
    const payload = rows[0]?.payload;
    if (typeof payload !== 'string' || !payload.trim()) return false;
    const parsed: unknown = JSON.parse(payload);
    if (!Array.isArray(parsed)) return false;
    return parsed.some((item) => isRestorableQueuedMessage(item));
  } catch {
    return false;
  }
}

export function extractHandoffMessageSnippet(raw: string): string {
  let value: unknown = raw;
  try {
    value = JSON.parse(raw);
  } catch {
    // Plain text fallback.
  }

  let extracted = '';
  if (typeof value === 'string') {
    extracted = value;
  } else if (Array.isArray(value)) {
    extracted = value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        const rec = part as Record<string, unknown>;
        if (typeof rec.text === 'string') return rec.text;
        if (typeof rec.message === 'string') return rec.message;
        if (typeof rec.error === 'string') return rec.error;
        if (typeof rec.summary === 'string') return rec.summary;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  } else if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec.text === 'string') extracted = rec.text;
    else if (typeof rec.message === 'string') extracted = rec.message;
    else if (typeof rec.error === 'string') extracted = rec.error;
    else if (typeof rec.summary === 'string') extracted = rec.summary;
    else if (Array.isArray(rec.content)) {
      extracted = extractHandoffMessageSnippet(JSON.stringify(rec.content));
    }
  }

  return truncateText(extracted || '(无文本输出摘要)', MAX_SNIPPET_CHARS);
}

async function readTargetOutcomeSummary(
  db: HandoffWatchDbClient | null,
  targetSessionId: string,
  fallbackTitle?: string,
): Promise<{ targetTitle: string; isError: boolean; snippet: string }> {
  let targetTitle = fallbackTitle?.trim() || targetSessionId;
  let isError = false;
  let snippet = '(目标会话已结束本轮执行，请读取目标会话最新输出或交付物核验。)';

  if (!db) {
    return { targetTitle, isError, snippet };
  }

  try {
    const sessionRows = await db.query<{ title?: unknown }>(
      'SELECT title FROM sessions WHERE id = ? LIMIT 1',
      [targetSessionId],
    );
    const dbTitle = sessionRows[0]?.title;
    if (typeof dbTitle === 'string' && dbTitle.trim()) {
      targetTitle = dbTitle.trim();
    }
  } catch {
    // Keep fallback title.
  }

  try {
    const msgRows = await db.query<{ role?: unknown; content?: unknown }>(
      "SELECT role, content FROM messages WHERE session_id = ? AND rewind_at IS NULL AND role IN ('error', 'assistant') ORDER BY created_at DESC, rowid DESC LIMIT 1",
      [targetSessionId],
    );
    const row = msgRows[0];
    if (row) {
      isError = row.role === 'error';
      if (typeof row.content === 'string') {
        snippet = extractHandoffMessageSnippet(row.content);
      }
    }
  } catch {
    // Keep fallback snippet.
  }

  return { targetTitle, isError, snippet };
}

function buildHandoffCallbackMessage(params: {
  targetTitle: string;
  targetSessionId: string;
  isError: boolean;
  endedAtMs: number;
  dispatchSummary: string;
  snippet: string;
}): string {
  const statusLabel = params.isError ? '执行异常' : '已完成';
  const endedIso = new Date(params.endedAtMs).toISOString();
  return [
    HOST_HANDOFF_CALLBACK_MARKER,
    `目标会话: ${params.targetTitle} (${params.targetSessionId})`,
    `状态: ${statusLabel} (endedAt: ${endedIso})`,
    `原派单摘要: ${params.dispatchSummary}`,
    '目标最新结果摘要:',
    params.snippet,
    '',
    '请立即核验目标交付产物，并决定继续下一步、通知下游或直接向用户交付最终结果。',
  ].join('\n');
}

function withSettleLock<T>(task: () => Promise<T>): Promise<T> {
  const run = settleChain.then(task, task);
  settleChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function handleHandoffTargetTurnSettled(
  targetSessionId: string,
  endedAtMs: number,
  depsOverrides?: Partial<HandoffWatchDeps>,
): Promise<number> {
  return withSettleLock(async () => {
    const deps = resolveDeps(depsOverrides);
    const nowMs = deps.now();
    const loaded = loadWatches(deps);
    const { active, changed } = pruneExpired(loaded, nowMs);

    const matched: HandoffWatchEntry[] = [];
    const remaining: HandoffWatchEntry[] = [];
    for (const watch of active) {
      if (
        watch.targetSessionId === targetSessionId
        && endedAtMs >= watch.registeredAtMs + MIN_TURN_END_SETTLE_DELAY_MS
      ) {
        matched.push(watch);
      } else {
        remaining.push(watch);
      }
    }

    if (matched.length === 0) {
      if (changed) {
        persistWatches(active, deps);
      }
      return 0;
    }

    const db = deps.getDbClient();
    if (db && (await hasPendingQueuedInputs(db, targetSessionId))) {
      if (changed) {
        persistWatches(active, deps);
      }
      return 0;
    }

    // Consume matched watches atomically before dispatch for at-most-once delivery.
    persistWatches(remaining, deps);

    const outcome = await readTargetOutcomeSummary(db, targetSessionId, matched[0]?.targetTitle);
    let deliveredCount = 0;

    for (const watch of matched) {
      const callbackMessage = buildHandoffCallbackMessage({
        targetTitle: outcome.targetTitle,
        targetSessionId,
        isError: outcome.isError,
        endedAtMs,
        dispatchSummary: watch.dispatchSummary,
        snippet: outcome.snippet,
      });

      try {
        const res = await deps.sendToSession({
          targetSessionId: watch.dispatcherSessionId,
          message: callbackMessage,
        });
        if (res.ok) {
          deliveredCount += 1;
        } else {
          log.warn('handoff callback dispatch rejected', {
            targetSessionId,
            dispatcherSessionId: watch.dispatcherSessionId,
            errorCode: res.errorCode,
            message: res.message,
          });
        }
      } catch (err) {
        log.warn('handoff callback dispatch threw', {
          targetSessionId,
          dispatcherSessionId: watch.dispatcherSessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return deliveredCount;
  });
}

export function initSessionHandoffWatch(depsOverrides?: Partial<HandoffWatchDeps>): () => void {
  if (!turnEndedUnsub) {
    turnEndedUnsub = addOnSessionTurnEndedListener((sessionId, endedAt) => {
      void handleHandoffTargetTurnSettled(sessionId, endedAt, depsOverrides).catch((err) => {
        log.warn('handleHandoffTargetTurnSettled failed', {
          sessionId,
          endedAt,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });
  }
  return () => {
    turnEndedUnsub?.();
    turnEndedUnsub = null;
  };
}

export function resetSessionHandoffWatchForTests(): void {
  turnEndedUnsub?.();
  turnEndedUnsub = null;
  sessionInvalidationUnsub?.();
  sessionInvalidationUnsub = null;
  cachedWatches = null;
  cachedFilePath = null;
  settleChain = Promise.resolve();
}
