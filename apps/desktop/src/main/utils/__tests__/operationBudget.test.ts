import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertGitDirectoryReady,
  clearQuarantinedGitDirectories,
  GIT_QUARANTINE_COOLDOWN_MS,
  quarantineGitDirectory,
} from '../operationBudget.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearQuarantinedGitDirectories();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Git directory quarantine recovery', () => {
  it('stays quarantined during cooldown even when process is dead and no index.lock exists', () => {
    const repo = makeTempDir('op-budget-cooldown-');
    fs.mkdirSync(path.join(repo, '.git'));
    const start = 1_000_000;
    quarantineGitDirectory(repo, { pid: 999_999, now: start });

    expect(() =>
      assertGitDirectoryReady(repo, {
        now: start + GIT_QUARANTINE_COOLDOWN_MS - 1,
        isPidAlive: () => false,
      }),
    ).toThrow('cleanup unconfirmed');
  });

  it('stays quarantined after cooldown while tracked git process is alive', () => {
    const repo = makeTempDir('op-budget-pid-');
    fs.mkdirSync(path.join(repo, '.git'));
    const start = 1_000_000;
    quarantineGitDirectory(repo, { pid: 4242, now: start });

    expect(() =>
      assertGitDirectoryReady(repo, {
        now: start + GIT_QUARANTINE_COOLDOWN_MS,
        isPidAlive: () => true,
      }),
    ).toThrow('cleanup unconfirmed');
  });

  it('stays quarantined after cooldown while .git/index.lock exists, then recovers once removed', () => {
    const repo = makeTempDir('op-budget-lock-');
    const gitDir = path.join(repo, '.git');
    const lockPath = path.join(gitDir, 'index.lock');
    fs.mkdirSync(gitDir);
    fs.writeFileSync(lockPath, '');
    const start = 1_000_000;
    quarantineGitDirectory(repo, { pid: 4242, now: start });

    expect(() =>
      assertGitDirectoryReady(repo, {
        now: start + GIT_QUARANTINE_COOLDOWN_MS,
        isPidAlive: () => false,
      }),
    ).toThrow('cleanup unconfirmed');

    fs.rmSync(lockPath);
    expect(() =>
      assertGitDirectoryReady(repo, {
        now: start + GIT_QUARANTINE_COOLDOWN_MS,
        isPidAlive: () => false,
      }),
    ).not.toThrow();

    // Remains recovered on subsequent checks even without deps overrides.
    expect(() => assertGitDirectoryReady(repo)).not.toThrow();
  });

  it('checks linked worktree gitdir index.lock via .git file before recovering', () => {
    const root = makeTempDir('op-budget-wt-');
    const actualGitDir = path.join(root, 'main-repo', '.git', 'worktrees', 'wt1');
    const worktreeDir = path.join(root, 'wt1');
    fs.mkdirSync(actualGitDir, { recursive: true });
    fs.mkdirSync(worktreeDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeDir, '.git'), `gitdir: ${actualGitDir}\n`);
    const lockPath = path.join(actualGitDir, 'index.lock');
    fs.writeFileSync(lockPath, '');

    const start = 1_000_000;
    quarantineGitDirectory(worktreeDir, { now: start });

    expect(() =>
      assertGitDirectoryReady(worktreeDir, { now: start + GIT_QUARANTINE_COOLDOWN_MS }),
    ).toThrow('cleanup unconfirmed');

    fs.rmSync(lockPath);
    expect(() =>
      assertGitDirectoryReady(worktreeDir, { now: start + GIT_QUARANTINE_COOLDOWN_MS }),
    ).not.toThrow();
  });
});
