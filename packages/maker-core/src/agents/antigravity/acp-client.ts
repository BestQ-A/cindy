/**
 * AntigravityAcpClient — JSON-RPC 2.0 over stdio client for `agy acp`.
 *
 * Key invariants:
 * - Zero Electron dependencies (pure Node child_process / fs / os).
 * - LF-only JSONL framing (NEVER Node `readline`, which splits on U+2028/U+2029);
 *   16 MiB max frame length to prevent unbounded memory growth.
 * - Filters non-JSON stdout auth prompts ("Open the following link to authenticate...")
 *   into a typed `AntigravityAuthRequiredError` instead of crashing JSON parsing.
 * - Captures a bounded, redacted stderr tail (<= 2000 chars) for error diagnostics.
 * - Isolates each spawned process with a dedicated `TEMP`/`TMP` (or `TMPDIR`) dir
 *   for PyInstaller extraction and cleans it up best-effort on close.
 * - Sends honest `clientInfo: { name: 'cindy', title: 'Cindy', version }` on `initialize`.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import type { Logger } from '../../interfaces/logger.js';
import {
  ANTIGRAVITY_ACP_PROTOCOL_VERSION,
  CINDY_ACP_CLIENT_INFO,
  isRecord,
  type AcpAuthenticateParams,
  type AcpAuthenticateResult,
  type AcpClientInfo,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpJsonRpcErrorObject,
  type AcpJsonRpcId,
  type AcpSessionNewParams,
  type AcpSessionPromptParams,
  type AcpSessionPromptResult,
  type AcpSessionResponse,
  type AcpSessionResumeParams,
  type AcpSetConfigOptionParams,
  type AcpSetConfigOptionResult,
  type AcpSetModeParams,
  type AcpSetModelParams,
} from './protocol.js';

export const MAX_ACP_JSONL_CHARS = 16 * 1024 * 1024;
export const MAX_STDERR_TAIL_CHARS = 2_000;
export const DEFAULT_ACP_INITIALIZE_TIMEOUT_MS = 90_000;
export const DEFAULT_ACP_REQUEST_TIMEOUT_MS = 60_000;
export const EXIT_STDOUT_DRAIN_FALLBACK_MS = 1_500;
const PARTIAL_AUTH_LINE_IDLE_MS = 75;

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX = 'Open the following link to authenticate';
const NATIVE_CLI_NO_BROWSER_PREFIX = 'No browser is available here';

const REMOVED_INHERITED_ENV_KEYS = new Set([
  'ELECTRON_RUN_AS_NODE',
  'CHROME_CRASHPAD_PIPE_NAME',
  'TEMP',
  'TMP',
  'TMPDIR',
]);

export class AntigravityAcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  readonly method?: string;
  readonly stderrTail?: string;

  constructor(
    message: string,
    opts: { code: number; data?: unknown; method?: string; stderrTail?: string },
  ) {
    super(message);
    this.name = 'AntigravityAcpRpcError';
    this.code = opts.code;
    this.data = opts.data;
    this.method = opts.method;
    this.stderrTail = opts.stderrTail;
  }
}

export class AntigravityAuthRequiredError extends Error {
  readonly authorizationUrl?: string;
  readonly code?: number;
  readonly stderrTail?: string;

  constructor(
    message: string,
    opts?: { authorizationUrl?: string; code?: number; stderrTail?: string },
  ) {
    super(message);
    this.name = 'AntigravityAuthRequiredError';
    this.authorizationUrl = opts?.authorizationUrl;
    this.code = opts?.code;
    this.stderrTail = opts?.stderrTail;
  }
}

export interface AntigravityAcpArgOptions {
  extraDirs?: readonly string[];
  geminiDir?: string;
  appDataDir?: string;
  processPerSession?: boolean;
  platform?: NodeJS.Platform;
}

function normalizeAntigravityExtraDir(dir: string, platform: NodeJS.Platform): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  let normalized = pathImpl.normalize(dir);
  const root = pathImpl.parse(normalized).root;
  while (
    normalized.length > root.length &&
    (normalized.endsWith('/') || normalized.endsWith('\\'))
  ) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function buildAntigravityAcpArgs(opts: AntigravityAcpArgOptions = {}): string[] {
  const args = ['acp', '--disable-telemetry'];
  const platform = opts.platform ?? process.platform;
  const seenDirs = new Set<string>();
  for (const dir of opts.extraDirs ?? []) {
    if (typeof dir !== 'string') continue;
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const normalized = normalizeAntigravityExtraDir(trimmed, platform);
    if (!normalized) continue;
    const dedupeKey = platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seenDirs.has(dedupeKey)) continue;
    seenDirs.add(dedupeKey);
    args.push('--add-dir', normalized);
  }
  const geminiDir = typeof opts.geminiDir === 'string' ? opts.geminiDir.trim() : '';
  if (geminiDir) {
    args.push('--gemini-dir', geminiDir);
  }
  const appDataDir = typeof opts.appDataDir === 'string' ? opts.appDataDir.trim() : '';
  if (appDataDir) {
    args.push('--app-data-dir', appDataDir);
  }
  if (opts.processPerSession) {
    args.push('--process-per-session');
  }
  return args;
}

export interface AntigravityAcpClientOptions {
  binaryPath: string;
  /** Optional argv entries prepended before `acp ...` (e.g. Node mock server script path in tests). */
  binaryPrefixArgs?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  extraDirs?: readonly string[];
  geminiDir?: string;
  appDataDir?: string;
  processPerSession?: boolean;
  /** Base directory where per-process isolated temp dirs are created. Defaults to `os.tmpdir()`. */
  tempBaseDir?: string;
  /** Timeout for `initialize` RPC (PyInstaller unpack can be slow on cold start). Default 90_000 ms. */
  initializeTimeoutMs?: number;
  /** Default timeout for control RPCs (`authenticate`, `session/new`, etc.). Default 60_000 ms. */
  requestTimeoutMs?: number;
  /** Honest client version string (always sent with `name: 'cindy'`, `title: 'Cindy'`). */
  clientVersion?: string;
  logger: Logger;
  onProcessSpawned?: (pid: number) => void | (() => void);
}

export type AcpNotificationHandler = (method: string, params: unknown) => void;
export type AcpRequestHandler = (method: string, params: unknown, id: AcpJsonRpcId) => Promise<unknown>;
export type AcpCloseHandler = (info: { code: number | null; signal: NodeJS.Signals | null; reason: string }) => void;
export type AcpAuthRequiredHandler = (error: AntigravityAuthRequiredError) => void;

interface PendingRpc {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

function isAuthErrorCode(code: number, message: string): boolean {
  if (code === -32000) return true;
  if (code === -32603 && message.startsWith(NATIVE_CLI_NO_BROWSER_PREFIX)) return true;
  return false;
}

function extractAuthUrlFromLine(line: string): string | undefined {
  const match = /https:\/\/[^\s"'<>]+/i.exec(line);
  return match?.[0];
}

function isAuthPromptLine(line: string): boolean {
  return line.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX);
}

interface LfJsonlReaderControls {
  flushPendingAuthLine: () => void;
  dispose: () => void;
}

/**
 * LF-only JSONL reader. Never uses Node `readline` because U+2028 / U+2029 are
 * legal inside JSON strings and must not split frames.
 */
function attachLfJsonlReader(
  stream: NodeJS.ReadableStream,
  maxLineChars: number,
  onLine: (line: string) => void,
  onOversized: () => void,
  opts?: {
    onUnterminatedAuthLine?: (line: string) => void;
    onChunk?: () => void;
  },
): LfJsonlReaderControls {
  let decoder = new StringDecoder('utf8');
  let buffer = '';
  let skippingOversized = false;
  let partialAuthTimer: ReturnType<typeof setTimeout> | null = null;
  let emittedPartialAuthLine = false;

  const clearPartialAuthTimer = (): void => {
    if (partialAuthTimer) {
      clearTimeout(partialAuthTimer);
      partialAuthTimer = null;
    }
  };

  const resetDecoder = (): void => {
    decoder = new StringDecoder('utf8');
  };

  const dropToNewline = (): boolean => {
    const nl = buffer.indexOf('\n');
    if (nl === -1) {
      buffer = '';
      resetDecoder();
      return false;
    }
    buffer = buffer.slice(nl + 1);
    skippingOversized = false;
    emittedPartialAuthLine = false;
    clearPartialAuthTimer();
    return true;
  };

  const drainLines = (): void => {
    while (true) {
      if (skippingOversized) {
        if (!dropToNewline()) return;
        continue;
      }
      const nl = buffer.indexOf('\n');
      if (nl === -1) {
        if (buffer.length > maxLineChars) {
          skippingOversized = true;
          emittedPartialAuthLine = false;
          clearPartialAuthTimer();
          onOversized();
          dropToNewline();
        }
        return;
      }
      if (nl > maxLineChars) {
        onOversized();
        buffer = buffer.slice(nl + 1);
        emittedPartialAuthLine = false;
        clearPartialAuthTimer();
        continue;
      }
      let line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      const alreadyEmittedAuth = emittedPartialAuthLine;
      emittedPartialAuthLine = false;
      clearPartialAuthTimer();
      if (alreadyEmittedAuth && isAuthPromptLine(line.trim())) {
        continue;
      }
      onLine(line);
    }
  };

  const schedulePartialAuthCheck = (): void => {
    const onAuth = opts?.onUnterminatedAuthLine;
    if (!onAuth || skippingOversized || emittedPartialAuthLine) return;
    if (buffer.length === 0 || buffer.length > maxLineChars) return;
    const candidate = buffer.trim();
    if (!isAuthPromptLine(candidate)) return;

    clearPartialAuthTimer();
    partialAuthTimer = setTimeout(() => {
      partialAuthTimer = null;
      if (skippingOversized || emittedPartialAuthLine) return;
      const current = buffer.trim();
      if (isAuthPromptLine(current)) {
        emittedPartialAuthLine = true;
        onAuth(current);
      }
    }, PARTIAL_AUTH_LINE_IDLE_MS);
    partialAuthTimer.unref?.();
  };

  const flushPendingAuthLine = (): void => {
    clearPartialAuthTimer();
    const onAuth = opts?.onUnterminatedAuthLine;
    if (!onAuth || skippingOversized || emittedPartialAuthLine) return;
    if (buffer.length === 0 || buffer.length > maxLineChars) return;
    const current = buffer.trim();
    if (isAuthPromptLine(current)) {
      emittedPartialAuthLine = true;
      onAuth(current);
    }
  };

  stream.on('data', (chunk: Buffer | string) => {
    opts?.onChunk?.();
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    drainLines();
    schedulePartialAuthCheck();
  });

  stream.on('end', () => {
    clearPartialAuthTimer();
    buffer += decoder.end();
    drainLines();
    if (!skippingOversized && buffer.length > 0 && buffer.length <= maxLineChars) {
      const trailing = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      buffer = '';
      if (!(emittedPartialAuthLine && isAuthPromptLine(trailing.trim()))) {
        emittedPartialAuthLine = false;
        onLine(trailing);
      }
    }
  });

  stream.on('error', () => {
    clearPartialAuthTimer();
    // Process-level error/close listeners handle lifecycle failures.
  });

  return {
    flushPendingAuthLine,
    dispose: clearPartialAuthTimer,
  };
}

function buildSpawnEnv(
  baseEnv: NodeJS.ProcessEnv | undefined,
  tempDir: string,
): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (REMOVED_INHERITED_ENV_KEYS.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  env.PYTHONUNBUFFERED = '1';
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  if (process.platform === 'win32') {
    env.TEMP = tempDir;
    env.TMP = tempDir;
  } else {
    env.TMPDIR = tempDir;
  }
  return env;
}

async function removeTempDirBestEffort(dir: string, logger: Logger): Promise<void> {
  const delays = [0, 50, 200];
  let lastError: unknown;
  for (const delayMs of delays) {
    if (delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      lastError = err;
    }
  }
  logger.debug('antigravity temp dir cleanup failed (best-effort)', {
    dir,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  });
}

async function forceKillWindowsTree(pid: number): Promise<boolean> {
  if (process.platform !== 'win32' || pid <= 0) return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 3_000);
    timer.unref?.();
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('exit', (code) => {
        clearTimeout(timer);
        done(code === 0);
      });
      killer.once('error', () => {
        clearTimeout(timer);
        done(false);
      });
    } catch {
      clearTimeout(timer);
      done(false);
    }
  });
}

export interface TerminateAcpChildProcessOptions {
  platform?: NodeJS.Platform;
  killWindowsTree?: (pid: number) => Promise<boolean>;
  waitForExit: (timeoutMs: number) => Promise<boolean>;
  eofGraceMs?: number;
  termGraceMs?: number;
  killGraceMs?: number;
}

/**
 * Cooperatively ends stdin, then tears down the child process tree cleanly.
 * On Windows, runs `taskkill /PID <pid> /T /F` FIRST (before any direct kill)
 * so PyInstaller child workers are never orphaned; falls back to `SIGKILL` only
 * if `taskkill` fails or the process remains alive.
 */
export async function terminateAcpChildProcess(
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'kill' | 'exitCode' | 'signalCode'> & {
    stdin?: { end: () => unknown };
  },
  opts: TerminateAcpChildProcessOptions,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;

  try {
    child.stdin?.end();
  } catch {
    // Ignore
  }

  let didExit = await opts.waitForExit(opts.eofGraceMs ?? 300);
  if (didExit) return;

  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') {
    const killTree = opts.killWindowsTree ?? forceKillWindowsTree;
    let treeKilled = false;
    if (child.pid && child.pid > 0) {
      treeKilled = await killTree(child.pid).catch(() => false);
      didExit = await opts.waitForExit(opts.termGraceMs ?? 1_500);
    }
    if (!didExit || (!treeKilled && child.exitCode === null && child.signalCode === null)) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process may have already exited.
      }
      await opts.waitForExit(opts.killGraceMs ?? 1_000);
    }
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // Process may have already exited.
  }
  didExit = await opts.waitForExit(opts.termGraceMs ?? 1_500);
  if (!didExit) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Ignore
    }
    await opts.waitForExit(opts.killGraceMs ?? 1_000);
  }
}

export class AntigravityAcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly logger: Logger;
  private readonly tempDir: string;
  private readonly initializeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly clientInfo: AcpClientInfo;

  private nextId = 1;
  private readonly pending = new Map<AcpJsonRpcId, PendingRpc>();
  private readonly notificationHandlers = new Set<AcpNotificationHandler>();
  private readonly closeHandlers = new Set<AcpCloseHandler>();
  private readonly authRequiredHandlers = new Set<AcpAuthRequiredHandler>();
  private requestHandler: AcpRequestHandler | null = null;

  private stderrTail = '';
  private authRequiredError: AntigravityAuthRequiredError | null = null;
  private closed = false;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private exited = false;
  private stdoutEnded = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private exitDrainFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private deferredCloseHandle: ReturnType<typeof setImmediate> | null = null;
  private stdoutReaderControls: LfJsonlReaderControls | null = null;
  private stderrReaderControls: LfJsonlReaderControls | null = null;
  private tempCleanupPromise: Promise<void> | null = null;
  private disposeProcessRegistration: (() => void) | undefined;

  constructor(opts: AntigravityAcpClientOptions) {
    this.logger = opts.logger;
    this.initializeTimeoutMs = opts.initializeTimeoutMs ?? DEFAULT_ACP_INITIALIZE_TIMEOUT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_ACP_REQUEST_TIMEOUT_MS;
    this.clientInfo = {
      name: CINDY_ACP_CLIENT_INFO.name,
      title: CINDY_ACP_CLIENT_INFO.title,
      version: opts.clientVersion?.trim() || CINDY_ACP_CLIENT_INFO.version,
    };

    const tempBase = opts.tempBaseDir?.trim() || os.tmpdir();
    fs.mkdirSync(tempBase, { recursive: true });
    this.tempDir = fs.mkdtempSync(path.join(tempBase, 'cindy-agy-'));

    const acpArgs = buildAntigravityAcpArgs({
      extraDirs: opts.extraDirs,
      geminiDir: opts.geminiDir,
      appDataDir: opts.appDataDir,
      processPerSession: opts.processPerSession,
    });
    const fullArgs = [...(opts.binaryPrefixArgs ?? []), ...acpArgs];
    const spawnEnv = buildSpawnEnv(opts.env, this.tempDir);

    try {
      this.child = spawn(opts.binaryPath, fullArgs, {
        cwd: opts.cwd,
        env: spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      try {
        fs.rmSync(this.tempDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup if spawn throws synchronously.
      }
      throw err;
    }

    if (this.child.pid != null && this.child.pid > 0) {
      try {
        const disposer = opts.onProcessSpawned?.(this.child.pid);
        if (typeof disposer === 'function') {
          this.disposeProcessRegistration = disposer;
        }
      } catch {
        // Process observation failures must not break ACP startup.
      }
    }

    this.attachStreams();
  }

  get pid(): number | undefined {
    return this.child.pid ?? undefined;
  }

  get isolatedTempDir(): string {
    return this.tempDir;
  }

  isClosed(): boolean {
    return this.closed || this.closing;
  }

  getStderrTail(): string {
    return this.stderrTail;
  }

  getAuthRequiredError(): AntigravityAuthRequiredError | null {
    return this.authRequiredError;
  }

  onNotification(handler: AcpNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  setRequestHandler(handler: AcpRequestHandler | null): void {
    this.requestHandler = handler;
  }

  onClose(handler: AcpCloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  onAuthRequired(handler: AcpAuthRequiredHandler): () => void {
    this.authRequiredHandlers.add(handler);
    return () => {
      this.authRequiredHandlers.delete(handler);
    };
  }

  // ── High-level ACP Methods ──────────────────────────────────────────────

  async initialize(): Promise<AcpInitializeResult> {
    const params: AcpInitializeParams = {
      protocolVersion: ANTIGRAVITY_ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: this.clientInfo,
    };
    const result = await this.sendRequest('initialize', params, this.initializeTimeoutMs);
    return (isRecord(result) ? result : {}) as AcpInitializeResult;
  }

  async authenticate(methodId = 'oauth-personal'): Promise<AcpAuthenticateResult> {
    const params: AcpAuthenticateParams = { methodId };
    try {
      const result = await this.sendRequest('authenticate', params, this.requestTimeoutMs);
      return (isRecord(result) ? result : {}) as AcpAuthenticateResult;
    } catch (err) {
      if (err instanceof AntigravityAuthRequiredError) {
        throw this.latchAuthRequired(err);
      }
      if (err instanceof AntigravityAcpRpcError && isAuthErrorCode(err.code, err.message)) {
        throw this.latchAuthRequired(
          new AntigravityAuthRequiredError(
            err.message || 'Antigravity authentication required',
            { code: err.code, stderrTail: this.stderrTail || undefined },
          ),
        );
      }
      throw err;
    }
  }

  async newSession(params: AcpSessionNewParams): Promise<AcpSessionResponse> {
    const result = await this.sendRequest('session/new', params, this.requestTimeoutMs);
    if (!isRecord(result) || typeof result.sessionId !== 'string' || !result.sessionId.trim()) {
      throw new Error('Antigravity ACP session/new returned invalid response without sessionId');
    }
    return result as unknown as AcpSessionResponse;
  }

  async resumeSession(params: AcpSessionResumeParams): Promise<AcpSessionResponse> {
    const result = await this.sendRequest('session/resume', params, this.requestTimeoutMs);
    if (!isRecord(result) || typeof result.sessionId !== 'string' || !result.sessionId.trim()) {
      throw new Error('Antigravity ACP session/resume returned invalid response without sessionId');
    }
    return result as unknown as AcpSessionResponse;
  }

  async prompt(params: AcpSessionPromptParams): Promise<AcpSessionPromptResult> {
    // Turns can legitimately run for many minutes while executing tools; no short RPC timeout.
    const { response } = await this.dispatchPrompt(params);
    return response;
  }

  /**
   * Writes `session/prompt` to stdin and resolves as soon as the request frame is
   * dispatched, returning a separate promise for turn completion.
   */
  async dispatchPrompt(
    params: AcpSessionPromptParams,
  ): Promise<{ response: Promise<AcpSessionPromptResult> }> {
    const { response } = await this.dispatchRequest('session/prompt', params, 0);
    return {
      response: response.then((result) => {
        if (isRecord(result) && typeof result.stopReason === 'string') {
          return result as unknown as AcpSessionPromptResult;
        }
        return { stopReason: 'end_turn' };
      }),
    };
  }

  async setConfigOption(params: AcpSetConfigOptionParams): Promise<AcpSetConfigOptionResult> {
    const result = await this.sendRequest('session/set_config_option', params, this.requestTimeoutMs);
    return (isRecord(result) ? result : {}) as AcpSetConfigOptionResult;
  }

  async setModel(params: AcpSetModelParams): Promise<void> {
    await this.sendRequest('session/set_model', params, this.requestTimeoutMs);
  }

  async setMode(params: AcpSetModeParams): Promise<void> {
    await this.sendRequest('session/set_mode', params, this.requestTimeoutMs);
  }

  async cancel(sessionId: string): Promise<void> {
    await this.sendNotification('session/cancel', { sessionId });
  }

  async closeSession(sessionId: string, timeoutMs = 2_000): Promise<void> {
    if (this.closed || this.closing || this.authRequiredError) return;
    await this.sendRequest('session/close', { sessionId }, timeoutMs);
  }

  // ── Low-level JSON-RPC 2.0 ──────────────────────────────────────────────

  async dispatchRequest(
    method: string,
    params?: unknown,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<{ response: Promise<unknown> }> {
    if (this.authRequiredError) {
      throw this.authRequiredError;
    }
    if (this.closed || this.closing) {
      throw new Error(`Antigravity ACP client is closed (cannot send ${method})`);
    }
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    const response = new Promise<unknown>((resolve, reject) => {
      const entry: PendingRpc = { method, resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          const tail = this.stderrTail ? ` (stderr: ${this.stderrTail.slice(-300)})` : '';
          reject(new Error(`Antigravity ACP request '${method}' timed out after ${timeoutMs}ms${tail}`));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
    });

    try {
      await this.writeLine(payload);
    } catch (err) {
      const pending = this.pending.get(id);
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer);
        this.pending.delete(id);
      }
      // Prevent unhandled rejection on the discarded response promise.
      void response.catch(() => undefined);
      throw this.authRequiredError ?? err;
    }

    return { response };
  }

  async sendRequest(
    method: string,
    params?: unknown,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<unknown> {
    const { response } = await this.dispatchRequest(method, params, timeoutMs);
    return response;
  }

  async sendNotification(method: string, params?: unknown): Promise<void> {
    if (this.closed || this.closing) {
      throw new Error(`Antigravity ACP client is closed (cannot send notification ${method})`);
    }
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
    await this.writeLine(payload);
  }

  async close(reason = 'client close()'): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = this.performClose(reason);
    return this.closePromise;
  }

  // ── Internal Transport Mechanics ────────────────────────────────────────

  private writeLine(line: string): Promise<void> {
    if (this.closed || this.child.stdin.destroyed) {
      return Promise.reject(new Error('Antigravity ACP stdin is closed'));
    }
    return new Promise<void>((resolve, reject) => {
      this.child.stdin.write(`${line}\n`, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  private appendStderrTail(redactedLine: string): void {
    const next = this.stderrTail ? `${this.stderrTail}\n${redactedLine}` : redactedLine;
    this.stderrTail =
      next.length > MAX_STDERR_TAIL_CHARS ? next.slice(-MAX_STDERR_TAIL_CHARS) : next;
  }

  private clearExitDrainFallbackTimer(): void {
    if (this.exitDrainFallbackTimer) {
      clearTimeout(this.exitDrainFallbackTimer);
      this.exitDrainFallbackTimer = null;
    }
  }

  private clearDeferredClose(): void {
    if (this.deferredCloseHandle) {
      clearImmediate(this.deferredCloseHandle);
      this.deferredCloseHandle = null;
    }
  }

  private scheduleTransportClosed(info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    reason: string;
  }): void {
    if (this.closed || this.deferredCloseHandle) return;
    // Defer via setImmediate so all promise microtasks from any trailing JSON-RPC
    // response parsed on stdout's final chunk settle BEFORE onClose fires.
    this.deferredCloseHandle = setImmediate(() => {
      this.deferredCloseHandle = null;
      if (!this.closed) {
        this.handleTransportClosed(info);
      }
    });
    this.deferredCloseHandle.unref?.();
  }

  private armExitDrainFallbackTimer(code: number | null, signal: NodeJS.Signals | null): void {
    this.clearExitDrainFallbackTimer();
    this.exitDrainFallbackTimer = setTimeout(() => {
      this.exitDrainFallbackTimer = null;
      if (!this.closed) {
        this.handleTransportClosed({
          code,
          signal,
          reason: `antigravity process exited (code=${code}, signal=${signal})`,
        });
      }
    }, EXIT_STDOUT_DRAIN_FALLBACK_MS);
    this.exitDrainFallbackTimer.unref?.();
  }

  private cleanupTempDir(): Promise<void> {
    if (!this.tempCleanupPromise) {
      this.tempCleanupPromise = removeTempDirBestEffort(this.tempDir, this.logger);
    }
    return this.tempCleanupPromise;
  }

  private latchAuthRequired(error: AntigravityAuthRequiredError): AntigravityAuthRequiredError {
    const firstTrigger = this.authRequiredError === null;
    if (firstTrigger) {
      this.authRequiredError = error;
    }
    const latched = this.authRequiredError!;

    // Reject ALL pending RPCs (initialize, authenticate, session/new, session/resume,
    // session/prompt, etc.) immediately so callers never hang waiting for browser login.
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(latched);
    }

    if (firstTrigger) {
      for (const handler of this.authRequiredHandlers) {
        try {
          handler(latched);
        } catch {
          // Listener errors must not break transport.
        }
      }
    }
    return latched;
  }

  private emitAuthRequired(line: string): void {
    const url = extractAuthUrlFromLine(line);
    const error = new AntigravityAuthRequiredError(
      'Antigravity sign-in is required before using ACP.',
      {
        authorizationUrl: url,
        code: -32000,
        stderrTail: this.stderrTail || undefined,
      },
    );
    this.latchAuthRequired(error);
  }

  private attachStreams(): void {
    this.child.stdin.on('error', (err) => {
      if (!this.closing && !this.closed) {
        this.logger.warn('antigravity acp stdin error', { message: err.message });
      }
    });

    this.stdoutReaderControls = attachLfJsonlReader(
      this.child.stdout,
      MAX_ACP_JSONL_CHARS,
      (line) => {
        if (this.closed) return;
        this.handleStdoutLine(line);
      },
      () => {
        if (this.closed) return;
        this.logger.warn('antigravity acp oversized stdout frame dropped', {
          maxChars: MAX_ACP_JSONL_CHARS,
        });
      },
      {
        onUnterminatedAuthLine: (line) => {
          if (this.closed) return;
          this.emitAuthRequired(line);
        },
        onChunk: () => {
          // If the child already exited and stdout is still actively draining,
          // keep extending the safety fallback timer until stdout finishes.
          if (this.exited && !this.closed && !this.closing && this.exitInfo) {
            this.armExitDrainFallbackTimer(this.exitInfo.code, this.exitInfo.signal);
          }
        },
      },
    );

    const onStdoutFinished = () => {
      if (this.stdoutEnded) return;
      this.stdoutEnded = true;
      if (this.exited && !this.closing && !this.closed) {
        this.clearExitDrainFallbackTimer();
        const code = this.exitInfo?.code ?? this.child.exitCode;
        const signal = this.exitInfo?.signal ?? this.child.signalCode;
        this.scheduleTransportClosed({
          code,
          signal,
          reason: `antigravity process exited (code=${code}, signal=${signal})`,
        });
      }
    };
    this.child.stdout.once('end', onStdoutFinished);
    this.child.stdout.once('close', onStdoutFinished);

    this.stderrReaderControls = attachLfJsonlReader(
      this.child.stderr,
      MAX_ACP_JSONL_CHARS,
      (line) => {
        if (this.closed) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        const redacted = redactSensitiveText(trimmed);
        this.appendStderrTail(redacted);
        if (isAuthPromptLine(trimmed)) {
          this.emitAuthRequired(trimmed);
          return;
        }
        this.logger.warn('antigravity acp stderr', { line: redacted.slice(0, 500) });
      },
      () => {
        if (this.closed) return;
        this.logger.warn('antigravity acp oversized stderr line dropped');
      },
      {
        onUnterminatedAuthLine: (line) => {
          if (this.closed) return;
          this.appendStderrTail(redactSensitiveText(line));
          this.emitAuthRequired(line);
        },
      },
    );

    this.child.on('error', (err) => {
      this.logger.error('antigravity acp process error', { message: err.message });
      if (this.closing) return;
      this.exited = true;
      this.handleTransportClosed({
        code: null,
        signal: null,
        reason: `antigravity process error: ${err.message}`,
      });
    });

    this.child.on('exit', (code, signal) => {
      this.exited = true;
      this.exitInfo = { code, signal };
      if (!this.closing && !this.closed) {
        if (this.stdoutEnded || this.child.stdout.readableEnded || this.child.stdout.destroyed) {
          this.clearExitDrainFallbackTimer();
          this.scheduleTransportClosed({
            code,
            signal,
            reason: `antigravity process exited (code=${code}, signal=${signal})`,
          });
        } else {
          // Wait for stdout 'end'/'close' to finish draining buffered frames;
          // only fall back to closing after a generous timeout in case a
          // Windows grandchild keeps the stdout pipe handle inherited.
          this.armExitDrainFallbackTimer(code, signal);
        }
      }
    });

    this.child.on('close', (code, signal) => {
      this.exited = true;
      this.clearExitDrainFallbackTimer();
      if (!this.closing && !this.closed) {
        this.scheduleTransportClosed({
          code,
          signal,
          reason: `antigravity process closed (code=${code}, signal=${signal})`,
        });
      }
    });
  }

  private handleStdoutLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    if (isAuthPromptLine(trimmed)) {
      this.emitAuthRequired(trimmed);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const redacted = redactSensitiveText(trimmed).slice(0, 400);
      this.logger.warn('antigravity acp non-JSON stdout line ignored', { line: redacted });
      return;
    }

    if (!isRecord(parsed)) {
      return;
    }

    const hasId = parsed.id !== undefined && parsed.id !== null;
    const hasMethod = typeof parsed.method === 'string';

    // 1. Response to a client request
    if (hasId && !hasMethod) {
      const id = parsed.id as AcpJsonRpcId;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);

      if (isRecord(parsed.error)) {
        const rpcErr = parsed.error as unknown as AcpJsonRpcErrorObject;
        const code = typeof rpcErr.code === 'number' ? rpcErr.code : -32000;
        const rawMessage =
          typeof rpcErr.message === 'string' && rpcErr.message.trim()
            ? rpcErr.message.trim()
            : `ACP error ${code}`;
        const message = redactSensitiveText(rawMessage);
        if (isAuthErrorCode(code, message)) {
          const authErr = new AntigravityAuthRequiredError(message, {
            code,
            stderrTail: this.stderrTail || undefined,
          });
          const latched = this.latchAuthRequired(authErr);
          entry.reject(latched);
          return;
        }
        entry.reject(
          new AntigravityAcpRpcError(message, {
            code,
            data: rpcErr.data,
            method: entry.method,
            stderrTail: this.stderrTail || undefined,
          }),
        );
        return;
      }

      entry.resolve(parsed.result);
      return;
    }

    // 2. Incoming server->client request (e.g. session/request_permission)
    if (hasId && hasMethod) {
      const id = parsed.id as AcpJsonRpcId;
      const method = parsed.method as string;
      const params = parsed.params;
      void this.dispatchIncomingRequest(id, method, params);
      return;
    }

    // 3. Incoming notification (e.g. session/update)
    if (hasMethod) {
      const method = parsed.method as string;
      const params = parsed.params;
      for (const handler of this.notificationHandlers) {
        try {
          handler(method, params);
        } catch (err) {
          this.logger.warn('antigravity acp notification handler threw', {
            method,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  private async dispatchIncomingRequest(
    id: AcpJsonRpcId,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (!this.requestHandler) {
      await this.sendRpcError(id, -32601, `Method not found: ${method}`);
      return;
    }
    try {
      const result = await this.requestHandler(method, params, id);
      if (this.closed || this.closing) return;
      await this.writeLine(JSON.stringify({ jsonrpc: '2.0', id, result }));
    } catch (err) {
      if (this.closed || this.closing) return;
      const message = redactSensitiveText(err instanceof Error ? err.message : String(err));
      await this.sendRpcError(id, -32603, message);
    }
  }

  private async sendRpcError(id: AcpJsonRpcId, code: number, message: string): Promise<void> {
    if (this.closed || this.closing) return;
    try {
      await this.writeLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code, message },
        }),
      );
    } catch {
      // Best-effort error reply; pipe may already be closed.
    }
  }

  private rejectAllPending(reason: string): void {
    const tail = this.stderrTail ? ` (stderr: ${this.stderrTail.slice(-300)})` : '';
    const err =
      this.authRequiredError ??
      new Error(`Antigravity ACP connection closed: ${reason}${tail}`);
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private handleTransportClosed(info: {
    code: number | null;
    signal: NodeJS.Signals | null;
    reason: string;
  }): void {
    if (this.closed) return;

    this.clearExitDrainFallbackTimer();
    this.clearDeferredClose();
    // Flush any unterminated auth URL buffered on stdout/stderr before rejecting pending RPCs.
    this.stdoutReaderControls?.flushPendingAuthLine();
    this.stderrReaderControls?.flushPendingAuthLine();
    this.stdoutReaderControls?.dispose();
    this.stderrReaderControls?.dispose();

    this.closed = true;

    const dispose = this.disposeProcessRegistration;
    this.disposeProcessRegistration = undefined;
    try {
      dispose?.();
    } catch {
      // Best-effort cleanup
    }

    this.rejectAllPending(info.reason);

    for (const handler of this.closeHandlers) {
      try {
        handler(info);
      } catch {
        // Close listener should not throw
      }
    }

    void this.cleanupTempDir();
  }

  private async performClose(reason: string): Promise<void> {
    this.clearExitDrainFallbackTimer();
    this.clearDeferredClose();
    this.rejectAllPending(reason);

    if (!this.exited && this.child.exitCode === null && this.child.signalCode === null) {
      const waitForExit = (timeoutMs: number): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          if (this.exited || this.child.exitCode !== null || this.child.signalCode !== null) {
            resolve(true);
            return;
          }
          let done = false;
          const finish = (didExit: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            this.child.removeListener('exit', onExit);
            this.child.removeListener('close', onExit);
            resolve(didExit);
          };
          const onExit = () => finish(true);
          const timer = setTimeout(() => finish(false), timeoutMs);
          timer.unref?.();
          this.child.once('exit', onExit);
          this.child.once('close', onExit);
        });

      await terminateAcpChildProcess(this.child, { waitForExit });
    }

    try {
      this.child.stdin.destroy();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    } catch {
      // Ignore
    }

    this.handleTransportClosed({
      code: this.child.exitCode,
      signal: this.child.signalCode,
      reason,
    });

    await this.cleanupTempDir();
  }
}
