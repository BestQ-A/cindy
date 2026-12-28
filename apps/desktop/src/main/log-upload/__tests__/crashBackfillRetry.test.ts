import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  online: true,
  pending: 1,
  claimAll: vi.fn(),
  runUpload: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cindy-test-user-data', getVersion: () => '0.1.0', getLocale: () => 'en' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  net: { isOnline: () => mocks.online },
}));
vi.mock('../../authManager', () => ({ getAuthState: () => ({}), getDeviceId: () => 'test-device' }));
vi.mock('../../analytics-settings-store', () => ({
  isAnalyticsConsentRecordReadable: vi.fn(() => true),
  readAnalyticsConsentFromDisk: vi.fn(async () => true),
  readAnalyticsSettings: vi.fn(() => ({ privacyConsentAccepted: true })),
  refreshAnalyticsSettingsFromDisk: vi.fn(),
}));
vi.mock('../../lifecycle', () => ({ isFatalShutdownReason: vi.fn(), onFatalShutdown: vi.fn(), onQuit: vi.fn() }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  getLogDir: () => 'mock-logs',
}));
vi.mock('../../startup-diagnostics', () => ({ getPreviousRunReports: vi.fn(() => []) }));
vi.mock('../../maker-host/outbound-fetch.desktop', () => ({ outboundFetch: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../appSessionState', () => ({ activeOwnerScopeKey: vi.fn() }));
vi.mock('../../performance-trace/upload', () => ({ submitPerformanceReport: vi.fn() }));
vi.mock('../collectRuntime', () => ({ collectLogsFromDisk: vi.fn() }));
vi.mock('../logSink', () => ({ sendLogs: vi.fn() }));
vi.mock('../logUploadTarget', () => ({ resolveLogUploadTarget: vi.fn(() => ({})) }));
vi.mock('../uploadRunner', () => ({ runUpload: mocks.runUpload }));
vi.mock('../structuredDiagnosticsRuntime', () => ({
  getDesktopStructuredDiagnostics: vi.fn(() => null),
  initDesktopStructuredDiagnostics: vi.fn(),
  noteStructuredDiagnosticsAuthSettled: vi.fn(),
}));
vi.mock('../pendingMarkers', () => ({
  PendingMarkerStore: class {
    claimAll() {
      return mocks.claimAll();
    }
    countPending() {
      return mocks.pending;
    }
    clearAll() {
      return 0;
    }
    write() {
      return null;
    }
  },
}));

import {
  CRASH_BACKFILL_MAX_RETRIES,
  CRASH_BACKFILL_RETRY_DELAYS_MS,
  __testing,
  crashBackfillRetryDelayMs,
  notifyCrashBackfillNetworkOnline,
} from '../index';

const CLAIMED = [
  {
    marker: { v: 1, token: 't1', kind: 'crash', crashAtMs: 1_790_000_000_000, appVersion: '0.1.0', pid: 1, createdAt: '' },
    claimPath: '/tmp/a.claim',
    originalPath: '/tmp/a.json',
  },
];

beforeEach(() => {
  vi.useFakeTimers();
  __testing.resetForTests();
  mocks.online = true;
  mocks.pending = 1;
  mocks.claimAll.mockReset().mockReturnValue(CLAIMED);
  mocks.runUpload.mockReset().mockResolvedValue({ kind: 'uploaded', uploadCode: 'X', records: 1, batches: 1 });
});

afterEach(() => {
  __testing.resetForTests();
  vi.useRealTimers();
});

describe('crash backfill retry (privacy build hard-disabled)', () => {
  it('keeps the exported 15s / 60s / 300s backoff constants intact', () => {
    expect(CRASH_BACKFILL_RETRY_DELAYS_MS).toEqual([15_000, 60_000, 300_000]);
    expect([0, 1, 2, 3, 9].map(crashBackfillRetryDelayMs)).toEqual([15_000, 60_000, 300_000, 300_000, 300_000]);
  });

  it('short-circuits crash backfill and network-online retries with zero remote uploads even when markers exist', async () => {
    mocks.online = false;
    expect(await __testing.attemptCrashBackfill('startup')).toBe('none');
    expect(mocks.claimAll).not.toHaveBeenCalled();
    expect(mocks.runUpload).not.toHaveBeenCalled();
    expect(__testing.crashBackfillState()).toEqual({ retries: 0, awaitingRetry: false, timerArmed: false });

    mocks.online = true;
    expect(await __testing.attemptCrashBackfill('startup')).toBe('none');
    notifyCrashBackfillNetworkOnline();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(mocks.claimAll).not.toHaveBeenCalled();
    expect(mocks.runUpload).not.toHaveBeenCalled();
    expect(__testing.crashBackfillState()).toEqual({ retries: 0, awaitingRetry: false, timerArmed: false });
  });

  it('stays cleanly idle across shutdown and test reset', () => {
    __testing.shutdownLogUpload();
    __testing.resetForTests();
    expect(__testing.crashBackfillState()).toEqual({ retries: 0, awaitingRetry: false, timerArmed: false });
  });
});
