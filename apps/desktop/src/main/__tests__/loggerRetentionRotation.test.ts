import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '0.0.0-test', getPath: () => '' },
}));

import { LOG_RETENTION_DAYS } from '../../shared/logRetention.js';
import { RECORD_FORMAT_SENTINEL_MSG } from '../../shared/mainLogRecordFormat.js';
import { cleanupOldDailyLogs, createLogger, initLogger } from '../logger.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('logger retention and size rotation', () => {
  it('enforces 7-day retention across daily logs and .1 rotated backups', async () => {
    expect(LOG_RETENTION_DAYS).toBe(7);
    const dir = makeTempDir('cindy-log-retention-');
    const staleNames = [
      'main-2026-11-20.log',
      'main-2026-11-20.log.1',
      'agent-2026-11-22.ndjson',
      'agent-2026-11-22.ndjson.1',
    ];
    const freshNames = [
      'main-2026-11-24.log',
      'main-2026-11-24.log.1',
      'main-2026-11-30.log',
      'agent-2026-11-29.ndjson',
    ];
    for (const name of [...staleNames, ...freshNames]) {
      fs.writeFileSync(path.join(dir, name), 'line\n', 'utf8');
    }

    const nowMs = Date.parse('2026-11-30T12:00:00Z');
    await cleanupOldDailyLogs(dir, 'main-', '.log', nowMs);
    await cleanupOldDailyLogs(dir, 'agent-', '.ndjson', nowMs);

    const remaining = fs.readdirSync(dir).sort();
    expect(remaining).toEqual(freshNames.slice().sort());
  });

  it('rotates main daily log to .1 when exceeding maxDailyFileBytes and writes format sentinel on fresh file', async () => {
    const dir = makeTempDir('cindy-log-size-rotate-');
    initLogger({ isDev: false, level: 'info', logDir: dir, maxDailyFileBytes: 400 });
    const log = createLogger('rotation-test');
    const payload = 'x'.repeat(220);
    log.info(`first-${payload}`);
    log.info(`second-${payload}`);
    // Allow async rotation stream close/reopen to complete before writing third line.
    await vi.waitFor(() => {
      const files = fs.readdirSync(dir);
      expect(files.some((f) => f.endsWith('.log.1'))).toBe(true);
    }, { timeout: 3_000 });

    log.info('after-rotation-marker');
    await vi.waitFor(() => {
      const activeFile = fs.readdirSync(dir).find((f) => f.startsWith('main-') && f.endsWith('.log'))!;
      const content = fs.readFileSync(path.join(dir, activeFile), 'utf8');
      expect(content).toContain('after-rotation-marker');
      expect(content.split('\n')[0]).toContain(RECORD_FORMAT_SENTINEL_MSG);
    }, { timeout: 3_000 });
  });
});
