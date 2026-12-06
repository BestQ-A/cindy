import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import path from 'node:path';

export const GIT_QUARANTINE_COOLDOWN_MS = 30_000;

export interface GitDirectoryQuarantineOptions {
  pid?: number;
  now?: number;
}

export interface GitDirectoryReadinessDeps {
  now?: number;
  isPidAlive?: (pid: number) => boolean;
  hasIndexLock?: (dir: string) => boolean;
}

interface GitQuarantineEntry {
  quarantinedAt: number;
  pid?: number;
}

// An async-local scope keeps nested Git probes, ownership repair and bootstrap
// on the same budget. It never affects manual Git operations outside the scope.
const current = new AsyncLocalStorage<OperationBudget>();
const uncertainGitDirectories = new Map<string, GitQuarantineEntry>();
const directoryKey = (dir: string) =>
  process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function lockFilePresent(lockPath: string): boolean {
  try {
    fs.statSync(lockPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

function hasGitIndexLockSync(dir: string): boolean {
  const dotGit = path.join(dir, '.git');
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) {
      return lockFilePresent(path.join(dotGit, 'index.lock'));
    }
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      if (match?.[1]) {
        return lockFilePresent(path.resolve(dir, match[1].trim(), 'index.lock'));
      }
      return true;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return true;
  }
  return lockFilePresent(path.join(dir, 'index.lock'));
}

export function quarantineGitDirectory(dir: string, opts?: GitDirectoryQuarantineOptions): void {
  uncertainGitDirectories.set(directoryKey(dir), {
    quarantinedAt: opts?.now ?? Date.now(),
    pid: opts?.pid,
  });
}

export function clearQuarantinedGitDirectories(): void {
  uncertainGitDirectories.clear();
}

export function assertGitDirectoryReady(dir: string, deps?: GitDirectoryReadinessDeps): void {
  const key = directoryKey(dir);
  const entry = uncertainGitDirectories.get(key);
  if (!entry) return;

  const now = deps?.now ?? Date.now();
  const cooldownElapsed = now - entry.quarantinedAt >= GIT_QUARANTINE_COOLDOWN_MS;
  const pidAlive = entry.pid !== undefined && entry.pid > 0 && (deps?.isPidAlive ?? isProcessAlive)(entry.pid);
  const indexLocked = (deps?.hasIndexLock ?? hasGitIndexLockSync)(dir);
  if (cooldownElapsed && !pidAlive && !indexLocked) {
    uncertainGitDirectories.delete(key);
    return;
  }
  throw new Error('Git process cleanup unconfirmed; repository writes paused pending recovery');
}

/** Typed locally: error text from a provider must never authorize a retry. */
export class SnapshotOperationDeadlineError extends Error {
  constructor(message = 'Snapshot operation deadline exceeded', options?: ErrorOptions) {
    super(message, options);
    this.name = 'SnapshotOperationDeadlineError';
  }
}

/** The deadline expired before the host could confirm durable dispatch intent. */
export class SnapshotDispatchIntentDeadlineError extends SnapshotOperationDeadlineError {
  constructor(cause: SnapshotOperationDeadlineError) {
    super(
      '[SNAPSHOT_DISPATCH_INTENT_TIMEOUT] Snapshot operation deadline exceeded before confirming the send record. The message was not sent.',
      { cause },
    );
  }
}

export class OperationBudget {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly deadlineAtMs: number;
  private readonly children = new Set<Promise<unknown>>();

  constructor(readonly timeoutMs: number) {
    this.deadlineAtMs = performance.now() + timeoutMs;
  }

  cancel(reason: unknown = new Error('Snapshot cancelled')): void {
    this.controller.abort(reason);
  }

  check(): void {
    if (!this.signal.aborted && performance.now() >= this.deadlineAtMs) {
      this.cancel(new SnapshotOperationDeadlineError());
    }
    this.signal.throwIfAborted();
  }

  track<T>(promise: Promise<T>): Promise<T> {
    this.children.add(promise);
    void promise.finally(() => this.children.delete(promise)).catch(() => {});
    return promise;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.children]);
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const abort = () => this.cancel(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(
      () => this.cancel(new SnapshotOperationDeadlineError()),
      this.timeoutMs,
    );
    try {
      return await current.run(this, async () => {
        this.check();
        try {
          return await operationWait(Promise.resolve().then(task));
        } finally {
          // Git owns termination and its bounded cleanup. Returning from a
          // cancelled scope must not merely abandon still-running children.
          await this.drain();
        }
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
}

export function currentOperationBudget(): OperationBudget | undefined {
  return current.getStore();
}

export function operationCheckpoint(): void {
  current.getStore()?.check();
}

/** Only for interruptible waits/reads; writes must retain their cleanup owner. */
export async function operationWait<T>(promise: T | PromiseLike<T>): Promise<T> {
  const scope = current.getStore();
  if (!scope) return promise;
  // Attach handlers even when already aborted: the caller may have started IO.
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(scope.signal.reason);
    scope.signal.addEventListener('abort', abort, { once: true });
    if (scope.signal.aborted) abort();
  });
  try {
    const value = await Promise.race([promise, cancelled]);
    scope.check();
    return value;
  } finally {
    scope.signal.removeEventListener('abort', abort);
  }
}

/** Give Stop/deadline timers a turn during long cached filesystem scans. */
export async function operationYield(index: number): Promise<void> {
  operationCheckpoint();
  if (current.getStore() && index % 256 === 0) {
    await setImmediate();
    operationCheckpoint();
  }
}
