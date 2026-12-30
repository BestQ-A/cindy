import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { onAppSessionInvalidated, onAppSessionStable, ownerScopedUserDataPath } from '../appSessionState.js';
import { classifyQueueSnapshot } from '../localDb/agentInputQueueSnapshots.js';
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
const MAX_REPLY_TIMESTAMPS = 32;
const NO_TEXT_SNIPPET = '(无文本输出摘要)';

export interface HandoffWatchEntry {
  id: string;
  targetSessionId: string;
  dispatcherSessionId: string;
  provisioningInputClientId?: string | null;
  firstEndMs?: number;
  lastEndMs?: number;
  acceptedEnds?: number[];
  queueEndMs?: number;
  lastQueuedEndMs?: number;
  repliedAtMs?: number;
  replyTimestampsMs?: number[];
  targetTitle?: string;
  dispatchSummary: string;
  registeredAtMs: number;
  expiresAtMs: number;
}

export interface RecordHandoffReplyInput {
  fromSessionId: string;
  toSessionId: string;
  repliedAt?: number;
  repliedAtMs?: number;
  message?: string;
}

export interface RegisterHandoffWatchInput {
  targetSessionId: string;
  dispatcherSessionId: string;
  provisioningInputClientId?: string | null;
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
    sessionInvalidationUnsub = onAppSessionInvalidated(invalidateStore);
  } catch {
    // App session state may not be initialized in isolated unit tests.
  }
}

function truncateText(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function normalizeWatchSessionId(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  return trimmed.startsWith('local::') ? trimmed.slice('local::'.length) : trimmed;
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
    ...(r.provisioningInputClientId !== undefined ? {
      provisioningInputClientId: typeof r.provisioningInputClientId === 'string' ? r.provisioningInputClientId : null,
    } : {}),
    ...(typeof r.targetTitle === 'string' && r.targetTitle.trim() ? { targetTitle: r.targetTitle.trim() } : {}),
    dispatchSummary: truncateText(r.dispatchSummary, MAX_SUMMARY_CHARS),
    ...(typeof r.firstEndMs === 'number' ? { firstEndMs: r.firstEndMs } : {}),
    ...(typeof r.lastEndMs === 'number' ? { lastEndMs: r.lastEndMs } : {}),
    ...(Array.isArray(r.acceptedEnds) ? {
      acceptedEnds: r.acceptedEnds.filter((value): value is number => typeof value === 'number' && Number.isFinite(value)),
    } : {}),
    ...(typeof r.queueEndMs === 'number' && Number.isFinite(r.queueEndMs) ? { queueEndMs: r.queueEndMs } : {}),
    ...(typeof r.lastQueuedEndMs === 'number' && Number.isFinite(r.lastQueuedEndMs) ? { lastQueuedEndMs: r.lastQueuedEndMs } : {}),
    ...(typeof r.repliedAtMs === 'number' && Number.isFinite(r.repliedAtMs) ? { repliedAtMs: r.repliedAtMs } : {}),
    ...(Array.isArray(r.replyTimestampsMs) ? {
      replyTimestampsMs: r.replyTimestampsMs
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        .slice(-MAX_REPLY_TIMESTAMPS),
    } : {}),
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
    armExpiry(list, deps);
  } catch {
    warnOnce('STORE_READ');
    cachedWatches = [];
  }
  return cachedWatches;
}

function persistWatches(watches: HandoffWatchEntry[], deps: HandoffWatchDeps): void {
  const filePath = deps.resolveStoreFilePath();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload: PersistedHandoffWatchStoreV1 = {
    version: 1,
    watches,
  };
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
  cachedWatches = watches;
  cachedFilePath = filePath;
  armExpiry(watches, deps);
}

export function listHandoffWatches(depsOverrides?: Partial<HandoffWatchDeps>): HandoffWatchEntry[] {
  const deps = resolveDeps(depsOverrides);
  const now = deps.now();
  return loadWatches(deps)
    .filter(w => w.expiresAtMs > now)
    .map(w => ({
      ...w,
      acceptedEnds: w.acceptedEnds?.slice(),
      ...(w.replyTimestampsMs ? { replyTimestampsMs: w.replyTimestampsMs.slice() } : {}),
    }));
}

export function registerHandoffWatch(
  input: RegisterHandoffWatchInput,
  depsOverrides?: Partial<HandoffWatchDeps>,
): HandoffWatchEntry | null {
  const targetSessionId = normalizeWatchSessionId(input.targetSessionId);
  const dispatcherSessionId = normalizeWatchSessionId(input.dispatcherSessionId);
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
    provisioningInputClientId: input.provisioningInputClientId,
    ...(input.targetTitle?.trim() ? { targetTitle: input.targetTitle.trim() } : {}),
    dispatchSummary: truncateText(input.dispatchSummary, MAX_SUMMARY_CHARS),
    registeredAtMs: nowMs,
    expiresAtMs: nowMs + ttlMs,
  };

  const active = loadWatches(deps).filter(w => w.expiresAtMs > nowMs || observedEnd(w) !== undefined);
  const next = active.filter(
    (w) => !(w.targetSessionId === targetSessionId && w.dispatcherSessionId === dispatcherSessionId),
  );
  next.push(entry);
  persistWatches(next, deps);
  return { ...entry };
}

export function recordHandoffReply(
  input: RecordHandoffReplyInput,
  depsOverrides?: Partial<HandoffWatchDeps>,
): number {
  const fromSessionId = normalizeWatchSessionId(input.fromSessionId);
  const toSessionId = normalizeWatchSessionId(input.toSessionId);
  if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return 0;
  if (input.message && input.message.includes(HOST_HANDOFF_CALLBACK_MARKER)) {
    return 0;
  }

  const deps = resolveDeps(depsOverrides);
  const nowMs = deps.now();
  const repliedAtMs = input.repliedAtMs ?? input.repliedAt ?? nowMs;
  if (typeof repliedAtMs !== 'number' || !Number.isFinite(repliedAtMs)) return 0;

  const watches = loadWatches(deps);
  let matched = 0;
  const next = watches.map((watch) => {
    if (
      watch.targetSessionId !== fromSessionId
      || watch.dispatcherSessionId !== toSessionId
      || (watch.expiresAtMs <= nowMs && observedEnd(watch) === undefined)
    ) {
      return watch;
    }
    matched += 1;
    const prevHistory = watch.replyTimestampsMs
      ?? (watch.repliedAtMs !== undefined ? [watch.repliedAtMs] : []);
    const nextHistory = prevHistory.includes(repliedAtMs)
      ? prevHistory
      : [...prevHistory, repliedAtMs].slice(-MAX_REPLY_TIMESTAMPS);
    return {
      ...watch,
      repliedAtMs: watch.repliedAtMs !== undefined ? Math.max(watch.repliedAtMs, repliedAtMs) : repliedAtMs,
      replyTimestampsMs: nextHistory,
    };
  });

  if (matched > 0) {
    persistWatches(next, deps);
  }
  return matched;
}

export function hasActiveHandoffWatch(
  params: { targetSessionId: string; dispatcherSessionId: string },
  depsOverrides?: Partial<HandoffWatchDeps>,
): boolean {
  const targetSessionId = normalizeWatchSessionId(params.targetSessionId);
  const dispatcherSessionId = normalizeWatchSessionId(params.dispatcherSessionId);
  if (!targetSessionId || !dispatcherSessionId || targetSessionId === dispatcherSessionId) {
    return false;
  }
  const deps = resolveDeps(depsOverrides);
  const nowMs = deps.now();
  return loadWatches(deps).some(
    (watch) =>
      watch.targetSessionId === targetSessionId
      && watch.dispatcherSessionId === dispatcherSessionId
      && watch.expiresAtMs > nowMs,
  );
}

export function clearHandoffWatchesForTarget(
  targetSessionId: string,
  depsOverrides?: Partial<HandoffWatchDeps>,
): void {
  const normalizedTarget = normalizeWatchSessionId(targetSessionId);
  const deps = resolveDeps(depsOverrides);
  const existing = loadWatches(deps);
  const next = existing.filter((w) => w.targetSessionId !== normalizedTarget);
  if (next.length !== existing.length) {
    persistWatches(next, deps);
  }
}

type ReadIssue = 'DB_UNAVAILABLE' | 'QUEUE_READ' | 'INPUT_READ' | 'STORE_READ' | 'SEND_FAILED' | 'SETTLE_FAILED'
  | 'READ_TIMEOUT' | 'SEND_TIMEOUT';
const lastWarning = new Map<ReadIssue, number>();

function warnOnce(code: ReadIssue): void {
  const now = Date.now();
  const previous = lastWarning.get(code);
  if (previous !== undefined && now >= previous && now - previous < 60_000) return;
  lastWarning.set(code, now);
  log.warn('handoff watch', { code });
}

async function readQueue(db: HandoffWatchDbClient, sessionId: string): Promise<'pending' | 'empty' | 'unknown'> {
  try {
    const [row] = await db.query<{ payload: string }>(
      'SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ? LIMIT 1',
      [sessionId],
    );
    if (!row) return 'empty';
    const parsed: unknown = JSON.parse(row.payload);
    const state = classifyQueueSnapshot(parsed);
    if (state !== 'unknown') return state;
  } catch {
    warnOnce('QUEUE_READ');
    return 'unknown';
  }
  warnOnce('QUEUE_READ');
  return 'unknown';
}

interface WatchOutcome {
  targetTitle: string;
  endedAtMs: number;
  result: HandoffResult | null;
  turnBoundaryAtMs?: number;
  nextTurnBoundaryAtMs?: number;
  canSilenceWithoutText?: boolean;
}

type ProvisioningRead =
  | { state: 'absent' | 'unavailable' }
  | { state: 'resolved'; outcome: WatchOutcome };

async function readProvisioningOutcome(
  db: HandoffWatchDbClient,
  watch: HandoffWatchEntry,
  endedAtMs: number,
): Promise<ProvisioningRead> {
  if (!watch.provisioningInputClientId) return { state: 'unavailable' };
  try {
    const [row] = await db.query<{
      input_at: number;
      withdrawn: number | null;
      cutoff: number;
      next_boundary_at: number | null;
      role: string | null;
      content: string | null;
      rewind_at: number | null;
      title: string | null;
    }>(
      `WITH anchor AS (
         SELECT rowid AS input_id, session_id, created_at AS input_at, rewind_at AS withdrawn,
                CASE WHEN created_at <= ? THEN MIN(?, ?) ELSE ? END AS cutoff
         FROM messages WHERE session_id = ? AND client_id = ? AND role = 'user' AND created_at <= ?
       )
       SELECT a.input_at, a.withdrawn, a.cutoff, boundary.created_at AS next_boundary_at, m.role, m.content, m.rewind_at, s.title
       FROM anchor a
       LEFT JOIN sessions s ON s.id = a.session_id
       LEFT JOIN messages boundary ON boundary.rowid = (
         SELECT MIN(b.rowid) FROM messages b WHERE b.session_id = a.session_id
           AND b.rowid > a.input_id AND b.role IN ('user', 'message_tombstone')
       )
       LEFT JOIN messages m ON m.rowid = (
         SELECT r.rowid FROM messages r
         WHERE r.session_id = a.session_id AND r.rowid > a.input_id
           AND r.created_at BETWEEN a.input_at AND a.cutoff AND r.role IN ('assistant', 'error')
           AND (boundary.rowid IS NULL OR (r.rowid < boundary.rowid AND r.created_at <= boundary.created_at))
         ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
       )`,
      [watch.firstEndMs ?? null, watch.firstEndMs ?? null, endedAtMs, endedAtMs,
        watch.targetSessionId, watch.provisioningInputClientId, endedAtMs],
    );
    if (!row) return { state: 'absent' };
    const ambiguous = watch.firstEndMs !== undefined && row.input_at > watch.firstEndMs
      && row.input_at <= (watch.lastEndMs ?? watch.firstEndMs);
    const verified = !ambiguous && row.withdrawn === null && row.rewind_at === null
      && row.input_at >= watch.registeredAtMs;
    const result = verified && row.role && row.content !== null ? extractResult(row.role, row.content) : null;
    return {
      state: 'resolved',
      outcome: {
        targetTitle: row.title?.trim() || watch.targetTitle || watch.targetSessionId,
        endedAtMs: row.cutoff,
        result,
        turnBoundaryAtMs: row.input_at,
        ...(row.next_boundary_at !== null ? { nextTurnBoundaryAtMs: row.next_boundary_at } : {}),
        canSilenceWithoutText: verified && row.role !== 'error',
      },
    };
  } catch {
    warnOnce('INPUT_READ');
    return { state: 'unavailable' };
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

  return truncateText(extracted, MAX_SNIPPET_CHARS) || NO_TEXT_SNIPPET;
}

interface HandoffResult {
  isError: boolean;
  snippet: string;
}

function extractResult(role: string, content: string): HandoffResult | null {
  const isError = role === 'error';
  const snippet = extractHandoffMessageSnippet(content);
  return isError || snippet !== NO_TEXT_SNIPPET ? { isError, snippet } : null;
}

async function readTargetOutcomeSummary(
  db: HandoffWatchDbClient | null,
  targetSessionId: string,
  windowStartMs: number,
  endedAtMs: number,
  fallbackTitle?: string,
): Promise<{
  targetTitle: string;
  result: HandoffResult | null;
  turnBoundaryAtMs?: number;
  nextTurnBoundaryAtMs?: number;
  canSilenceWithoutText: boolean;
}> {
  let targetTitle = fallbackTitle?.trim() || targetSessionId;
  let turnBoundaryAtMs: number | undefined;
  let nextTurnBoundaryAtMs: number | undefined;

  if (!db) {
    return { targetTitle, result: null, canSilenceWithoutText: false };
  }

  try {
    const sessionRows = await db.query<{ title?: unknown; active_turn_started_at?: unknown }>(
      'SELECT title, active_turn_started_at FROM sessions WHERE id = ? LIMIT 1',
      [targetSessionId],
    );
    const dbTitle = sessionRows[0]?.title;
    if (typeof dbTitle === 'string' && dbTitle.trim()) {
      targetTitle = dbTitle.trim();
    }
    const activeTurnStartedAt = sessionRows[0]?.active_turn_started_at;
    if (typeof activeTurnStartedAt === 'number' && Number.isFinite(activeTurnStartedAt)) {
      if (activeTurnStartedAt <= endedAtMs) {
        turnBoundaryAtMs = activeTurnStartedAt;
      } else {
        nextTurnBoundaryAtMs = activeTurnStartedAt;
      }
    }
  } catch {
    // Keep fallback title.
  }

  try {
    const effectiveWindowStartMs = turnBoundaryAtMs !== undefined
      ? Math.max(windowStartMs, turnBoundaryAtMs)
      : windowStartMs;
    const msgRows = await db.query<{ role: string; content: string; created_at: number; rewind_at: number | null }>(
      "SELECT role, content, created_at, rewind_at FROM messages WHERE session_id = ? AND created_at BETWEEN ? AND ? AND role IN ('error', 'assistant') ORDER BY created_at DESC, rowid DESC LIMIT 1",
      [targetSessionId, effectiveWindowStartMs, endedAtMs],
    );
    const row = msgRows[0];
    if (!row) {
      return {
        targetTitle,
        result: null,
        ...(turnBoundaryAtMs !== undefined ? { turnBoundaryAtMs } : {}),
        ...(nextTurnBoundaryAtMs !== undefined ? { nextTurnBoundaryAtMs } : {}),
        canSilenceWithoutText: true,
      };
    }
    if (row.rewind_at === null) {
      const result = extractResult(row.role, row.content);
      return {
        targetTitle,
        result,
        ...(turnBoundaryAtMs !== undefined ? { turnBoundaryAtMs } : {}),
        ...(nextTurnBoundaryAtMs !== undefined ? { nextTurnBoundaryAtMs } : {}),
        canSilenceWithoutText: !result?.isError,
      };
    }
    return {
      targetTitle,
      result: null,
      ...(turnBoundaryAtMs !== undefined ? { turnBoundaryAtMs } : {}),
      ...(nextTurnBoundaryAtMs !== undefined ? { nextTurnBoundaryAtMs } : {}),
      canSilenceWithoutText: false,
    };
  } catch {
    // Keep fallback snippet.
  }

  return {
    targetTitle,
    result: null,
    ...(turnBoundaryAtMs !== undefined ? { turnBoundaryAtMs } : {}),
    ...(nextTurnBoundaryAtMs !== undefined ? { nextTurnBoundaryAtMs } : {}),
    canSilenceWithoutText: false,
  };
}

function buildHandoffCallbackMessage(params: {
  targetTitle: string;
  targetSessionId: string;
  result: HandoffResult | null;
  endedAtMs: number;
  dispatchSummary: string;
  hadInterimReply?: boolean;
}): string {
  const statusLabel = !params.result ? '结果待核验' : params.result.isError ? '执行异常' : '已完成';
  const triggerReason = !params.result
    ? '下游结束但结果待核验且未向派单方回信（兜底提醒）'
    : params.result.isError
      ? params.hadInterimReply
        ? '下游执行异常/中断（兜底提醒；本轮曾收到阶段性回信）'
        : '下游执行异常/中断（兜底提醒）'
      : '下游已结束但本轮未向派单方回信（兜底提醒）';
  const endedIso = new Date(params.endedAtMs).toISOString();
  return [
    HOST_HANDOFF_CALLBACK_MARKER,
    `目标会话: ${params.targetTitle} (${params.targetSessionId})`,
    `状态: ${statusLabel} (endedAt: ${endedIso})`,
    `触发原因: ${triggerReason}`,
    `原派单摘要: ${params.dispatchSummary}`,
    '目标最新结果摘要:',
    params.result?.snippet ?? '未能确认本次派单的输出，请核验目标会话的运行记录或交付物。',
    '',
    '请立即核验目标交付产物，并决定继续下一步、通知下游或直接向用户交付最终结果。',
  ].join('\n');
}

const MAX_WAIT_MS = 30_000;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
let stableUnsub: (() => void) | null = null;
const targetWork = new Map<string, Promise<unknown>>();
const expiring = new Set<string>();

function invalidateStore(): void {
  generation += 1;
  clearTimeout(expiryTimer);
  expiryTimer = undefined;
  targetWork.clear();
  expiring.clear();
  cachedWatches = null;
  cachedFilePath = null;
}

function serialize<T>(target: string, task: () => Promise<T>): Promise<T> {
  const previous = targetWork.get(target) ?? Promise.resolve();
  const run = previous.then(task, task);
  targetWork.set(target, run);
  const release = () => {
    if (targetWork.get(target) === run) targetWork.delete(target);
  };
  void run.then(release, release);
  return run;
}

function ownerCheck(deps: HandoffWatchDeps): () => boolean {
  const owner = generation;
  const store = deps.resolveStoreFilePath();
  return () => owner === generation && cachedFilePath === store && deps.resolveStoreFilePath() === store;
}

async function bounded<T>(operation: Promise<T>, code: 'READ_TIMEOUT' | 'SEND_TIMEOUT'): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => {
        warnOnce(code);
        resolve(undefined);
      }, MAX_WAIT_MS);
      timer.unref?.();
    });
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function observedEnd(watch: HandoffWatchEntry): number | undefined {
  return watch.firstEndMs ?? watch.queueEndMs ?? watch.acceptedEnds?.[0];
}

function armExpiry(watches: HandoffWatchEntry[], deps: HandoffWatchDeps): void {
  clearTimeout(expiryTimer);
  expiryTimer = undefined;
  const deadline = watches.reduce((time, watch) =>
    observedEnd(watch) === undefined || expiring.has(watch.targetSessionId)
      ? time : Math.min(time, watch.expiresAtMs), Infinity);
  if (!Number.isFinite(deadline)) return;
  const current = ownerCheck(deps);
  expiryTimer = setTimeout(() => {
    if (!current() || !cachedWatches) return;
    const now = deps.now();
    const due = cachedWatches.filter(w => observedEnd(w) !== undefined && w.expiresAtMs <= now);
    for (const target of new Set(due.map(w => w.targetSessionId))) {
      if (expiring.has(target)) continue;
      expiring.add(target);
      void serialize(target, async () => {
        try {
          for (const entry of due) {
            if (!current()) return;
            if (entry.targetSessionId !== target) continue;
            const watch = loadWatches(deps).find(w => w.id === entry.id);
            if (!watch || watch.expiresAtMs > deps.now()) continue;
            const end = observedEnd(watch);
            if (end === undefined) continue;
            await consume(watch.id, {
              targetTitle: watch.targetTitle || target, result: null, endedAtMs: end,
            }, true, current, deps);
          }
        } finally {
          if (current() && cachedWatches) {
            expiring.delete(target);
            armExpiry(cachedWatches, deps);
          }
        }
      }).catch(() => warnOnce('SETTLE_FAILED'));
    }
    armExpiry(cachedWatches, deps);
  }, Math.min(2_147_483_647, Math.max(0, deadline - deps.now())));
  expiryTimer.unref?.();
}

function resolveWatchBoundaryAtMs(watch: HandoffWatchEntry, outcome: WatchOutcome): number {
  let boundary = watch.registeredAtMs;
  if (watch.lastQueuedEndMs !== undefined && watch.lastQueuedEndMs > boundary) {
    boundary = watch.lastQueuedEndMs;
  }
  if (outcome.turnBoundaryAtMs !== undefined && outcome.turnBoundaryAtMs > boundary) {
    boundary = outcome.turnBoundaryAtMs;
  }
  return boundary;
}

function hasValidTurnReply(
  watch: HandoffWatchEntry,
  boundaryStartMs: number,
  nextTurnBoundaryAtMs?: number,
): boolean {
  const timestamps = watch.replyTimestampsMs?.length
    ? watch.replyTimestampsMs
    : watch.repliedAtMs !== undefined
      ? [watch.repliedAtMs]
      : [];
  return timestamps.some(
    (ts) => ts > boundaryStartMs && (nextTurnBoundaryAtMs === undefined || ts < nextTurnBoundaryAtMs),
  );
}

async function consume(
  id: string,
  outcome: WatchOutcome,
  expired: boolean,
  current: () => boolean,
  deps: HandoffWatchDeps,
): Promise<boolean> {
  if (!current()) return false;
  // Late-race re-check: reload the latest persisted watch right before silencing or emitting.
  const watches = loadWatches(deps);
  const watch = watches.find(w => w.id === id);
  if (!watch || (watch.expiresAtMs <= deps.now()) !== expired) return false;
  if (expired ? observedEnd(watch) === undefined : !watch.acceptedEnds?.length) return false;

  const boundaryStartMs = resolveWatchBoundaryAtMs(watch, outcome);
  const hasReply = hasValidTurnReply(watch, boundaryStartMs, outcome.nextTurnBoundaryAtMs);
  const isError = outcome.result?.isError === true;
  const canSilence = !expired && !isError && (outcome.result !== null || outcome.canSilenceWithoutText === true);

  if (hasReply && canSilence) {
    persistWatches(watches.filter(w => w.id !== id), deps);
    log.info('handoff watch auto-silenced after in-turn reply', {
      watchId: watch.id,
      targetSessionId: watch.targetSessionId,
      dispatcherSessionId: watch.dispatcherSessionId,
      endedAtMs: outcome.endedAtMs,
      repliedAtMs: watch.repliedAtMs,
      boundaryStartMs,
      toolOnlyFinalTurn: outcome.result === null,
    });
    return false;
  }

  const message = buildHandoffCallbackMessage({
    ...outcome,
    targetSessionId: watch.targetSessionId,
    dispatchSummary: watch.dispatchSummary,
    hadInterimReply: isError && hasReply,
  });
  persistWatches(watches.filter(w => w.id !== id), deps);
  try {
    const response = await bounded(deps.sendToSession({ targetSessionId: watch.dispatcherSessionId, message }), 'SEND_TIMEOUT');
    if (!response) return false;
    if (response.ok) return true;
  } catch {
    warnOnce('SEND_FAILED');
    return false;
  }
  warnOnce('SEND_FAILED');
  return false;
}

function readClient(deps: HandoffWatchDeps): HandoffWatchDbClient | null {
  try {
    const client = deps.getDbClient();
    if (client) return client;
  } catch {
    warnOnce('DB_UNAVAILABLE');
    return null;
  }
  warnOnce('DB_UNAVAILABLE');
  return null;
}

type Decision = WatchOutcome | 'queued' | 'defer';

async function decide(
  watch: HandoffWatchEntry,
  end: number,
  deps: HandoffWatchDeps,
  current: () => boolean,
): Promise<Decision> {
  const db = readClient(deps);
  if (db) {
    const queue = await readQueue(db, watch.targetSessionId);
    if (!current() || queue === 'unknown') return 'defer';
    if (queue === 'pending') return 'queued';
  }
  if (watch.provisioningInputClientId !== undefined) {
    if (!db) return 'defer';
    const read = await readProvisioningOutcome(db, watch, end);
    return read.state === 'resolved' ? read.outcome : 'defer';
  }
  const cutoff = Math.min(watch.firstEndMs ?? end, end);
  const messageWindowStartMs = watch.lastQueuedEndMs !== undefined
    ? Math.max(watch.registeredAtMs, watch.lastQueuedEndMs + 1)
    : watch.registeredAtMs;
  const summary = await readTargetOutcomeSummary(
    db,
    watch.targetSessionId,
    messageWindowStartMs,
    cutoff,
    watch.targetTitle,
  );
  return { ...summary, endedAtMs: cutoff };
}

function settleAccepted(target: string, deps: HandoffWatchDeps): Promise<number> {
  const current = ownerCheck(deps);
  return serialize(target, async () => {
    if (!current()) return 0;
    const candidates = loadWatches(deps).filter(w => w.targetSessionId === target && w.acceptedEnds?.length);
    let sent = 0;
    for (const candidate of candidates) {
      for (const end of candidate.acceptedEnds ?? []) {
        if (!current()) return sent;
        const watch = loadWatches(deps).find(w => w.id === candidate.id);
        if (!watch?.acceptedEnds?.includes(end) || watch.expiresAtMs <= deps.now()) break;
        const result = await bounded(decide(watch, end, deps, current), 'READ_TIMEOUT') ?? 'defer';
        if (!current()) return sent;
        if (typeof result === 'object') {
          if (await consume(watch.id, result, false, current, deps)) sent += 1;
          break;
        }
        const watches = loadWatches(deps);
        const latest = watches.find(w => w.id === watch.id);
        if (!latest?.acceptedEnds?.includes(end)) break;
        const remaining = latest.acceptedEnds.filter(time => time !== end);
        const update: HandoffWatchEntry = { ...latest, acceptedEnds: remaining.length ? remaining : undefined };
        if (result === 'queued') {
          update.lastQueuedEndMs = Math.max(latest.lastQueuedEndMs ?? end, end);
        }
        if (result === 'queued' && latest.provisioningInputClientId === undefined) {
          update.queueEndMs = end;
        } else {
          update.firstEndMs = Math.min(latest.firstEndMs ?? end, end);
          update.lastEndMs = Math.max(latest.lastEndMs ?? end, end);
        }
        persistWatches(watches.map(w => w.id === latest.id ? update : w), deps);
      }
    }
    return sent;
  });
}

export async function handleHandoffTargetTurnSettled(
  targetSessionId: string,
  endedAtMs: number,
  depsOverrides?: Partial<HandoffWatchDeps>,
): Promise<number> {
  const normalizedTarget = normalizeWatchSessionId(targetSessionId);
  const deps = resolveDeps(depsOverrides);
  const now = deps.now();
  const watches = loadWatches(deps);
  let staleBoundaryChanged = false;
  let acceptedAny = false;
  const accepted = watches.map(watch => {
    const delay = watch.provisioningInputClientId === undefined ? MIN_TURN_END_SETTLE_DELAY_MS : 0;
    if (watch.targetSessionId !== normalizedTarget || watch.expiresAtMs <= now) return watch;
    if (endedAtMs < watch.registeredAtMs + delay) {
      if (endedAtMs >= watch.registeredAtMs && endedAtMs > (watch.lastQueuedEndMs ?? -Infinity)) {
        staleBoundaryChanged = true;
        return { ...watch, lastQueuedEndMs: endedAtMs };
      }
      return watch;
    }
    if (watch.acceptedEnds?.includes(endedAtMs)) return watch;
    acceptedAny = true;
    return { ...watch, acceptedEnds: [...watch.acceptedEnds ?? [], endedAtMs] };
  });
  if (!acceptedAny) {
    if (staleBoundaryChanged) persistWatches(accepted, deps);
    return 0;
  }
  persistWatches(accepted, deps);
  return settleAccepted(normalizedTarget, deps);
}

function resumeAccepted(deps: HandoffWatchDeps): void {
  const watches = loadWatches(deps);
  armExpiry(watches, deps);
  const interrupted = watches.filter(w => w.acceptedEnds?.length && w.expiresAtMs > deps.now());
  for (const target of new Set(interrupted.map(w => w.targetSessionId))) {
    void settleAccepted(target, deps).catch(() => warnOnce('SETTLE_FAILED'));
  }
}

export function initSessionHandoffWatch(depsOverrides?: Partial<HandoffWatchDeps>): () => void {
  if (!turnEndedUnsub) {
    const resume = () => resumeAccepted(resolveDeps(depsOverrides));
    stableUnsub = onAppSessionStable(resume);
    resume();
    turnEndedUnsub = addOnSessionTurnEndedListener((sessionId, endedAt) => {
      void handleHandoffTargetTurnSettled(sessionId, endedAt, depsOverrides).catch(() => warnOnce('SETTLE_FAILED'));
    });
  }
  return () => {
    turnEndedUnsub?.();
    turnEndedUnsub = null;
    stableUnsub?.();
    stableUnsub = null;
    invalidateStore();
  };
}

export function resetSessionHandoffWatchForTests(): void {
  turnEndedUnsub?.();
  turnEndedUnsub = null;
  stableUnsub?.();
  stableUnsub = null;
  sessionInvalidationUnsub?.();
  sessionInvalidationUnsub = null;
  invalidateStore();
  lastWarning.clear();
}
