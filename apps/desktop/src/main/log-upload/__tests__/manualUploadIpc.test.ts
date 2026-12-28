import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { LEGAL_TERMS_VERSION } from '../../../shared/legalTermsVersion';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: object, consentVersion?: unknown) => unknown>(),
  trustedRenderer: vi.fn(),
  consentReadable: vi.fn(),
  readAnalyticsConsent: vi.fn(),
  readAnalytics: vi.fn(),
  collect: vi.fn(),
  send: vi.fn(),
  broadcast: vi.fn(),
  clearAllMarkers: vi.fn(),
  authUserId: '' as string,
  userData: '',
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => mocks.userData,
    getVersion: () => '0.1.0',
    getLocale: () => 'en',
  },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mocks.broadcast } }],
  },
  ipcMain: {
    handle: (channel: string, fn: (event: object, consentVersion?: unknown) => unknown) =>
      mocks.handlers.set(channel, fn),
  },
}));
vi.mock('../../authManager', () => ({
  getAuthState: () => (mocks.authUserId ? { user: { id: mocks.authUserId } } : {}),
  getDeviceId: () => 'test-device',
}));
vi.mock('../../analytics-settings-store', () => ({
  isAnalyticsConsentRecordReadable: mocks.consentReadable,
  readAnalyticsConsentFromDisk: mocks.readAnalyticsConsent,
  readAnalyticsSettings: mocks.readAnalytics,
  refreshAnalyticsSettingsFromDisk: vi.fn(),
}));
vi.mock('../../lifecycle', () => ({
  isFatalShutdownReason: vi.fn(),
  onFatalShutdown: vi.fn(),
  onQuit: vi.fn(),
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  getLogDir: () => 'mock-logs',
}));
vi.mock('../../startup-diagnostics', () => ({ getPreviousRunReports: vi.fn() }));
vi.mock('../../maker-host/outbound-fetch.desktop', () => ({ outboundFetch: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: mocks.trustedRenderer,
}));
vi.mock('../../appSessionState', () => ({ activeOwnerScopeKey: vi.fn() }));
vi.mock('../../performance-trace/upload', () => ({ submitPerformanceReport: vi.fn() }));
vi.mock('../collectRuntime', () => ({ collectLogsFromDisk: mocks.collect }));
vi.mock('../logSink', () => ({ sendLogs: mocks.send }));
vi.mock('../pendingMarkers', () => ({
  PendingMarkerStore: class { clearAll() { mocks.clearAllMarkers(); } },
}));

import { __testing as logUploadTesting, initLogUploadService } from '../index';
import { __testing as storeTesting } from '../logUploadSettingsStore';

const upload = (options?: unknown) =>
  mocks.handlers.get('log-upload:upload-now')!({}, options);
const previewManual = () =>
  mocks.handlers.get('log-upload:preview-manual')!({});
const accept = (version: unknown = LEGAL_TERMS_VERSION) =>
  mocks.handlers.get('log-upload:accept-manual-consent')!({}, version);
const settings = () => mocks.handlers.get('log-upload:settings-get')!({});
const setCrashAuto = (enabled: unknown) =>
  mocks.handlers.get('log-upload:set-crash-auto')!({}, enabled);
const resetCrashAuto = () =>
  mocks.handlers.get('log-upload:reset-crash-auto')!({});
const settingsFile = () => join(mocks.userData, 'log-upload-settings.json');
const consentFile = () => join(mocks.userData, 'manual-log-upload-consent.json');

beforeAll(initLogUploadService);
beforeEach(() => {
  mocks.userData = mkdtempSync(join(tmpdir(), 'manual-log-upload-'));
  mocks.authUserId = '';
  storeTesting.resetProbe();
  vi.clearAllMocks();
  mocks.consentReadable.mockReturnValue(true);
  mocks.readAnalyticsConsent.mockResolvedValue(false);
  mocks.readAnalytics.mockReturnValue({ privacyConsentAccepted: false });
  mocks.collect.mockResolvedValue({
    records: [
      {
        ts: '2026-12-01T12:00:00.000Z',
        level: 'INFO',
        src: 'main',
        scope: 'lifecycle',
        msg: 'sample diagnostic record',
      },
    ],
    coveredAnchors: [],
    stats: {
      filesRead: 1,
      kept: 1,
      lookbackDays: 2,
      bytesRead: 25,
      linesScanned: 10,
      droppedBySource: 4,
      droppedByCap: 0,
      filesSkippedLegacyFormat: 0,
      mainFilesStoppedAtViolation: 0,
    },
  });
  mocks.send.mockResolvedValue({ ok: true, records: 1, batches: 1 });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(mocks.userData, { recursive: true, force: true });
});

describe('manual log upload IPC (privacy build)', () => {
  it.each([false, true, null])(
    'reports remote upload disabled without probing disk consent when consent record is %s',
    async (consent) => {
      mocks.readAnalyticsConsent.mockResolvedValue(consent);
      await expect(settings()).resolves.toMatchObject({
        targetConfigured: false,
        manualUploadAvailable: false,
        manualUploadConsentRequired: false,
      });
      expect(mocks.consentReadable).not.toHaveBeenCalled();
      expect(mocks.readAnalyticsConsent).not.toHaveBeenCalled();
    },
  );

  it('rejects manual consent persistence and remote uploads without changing crash settings or sending logs', async () => {
    writeFileSync(settingsFile(), JSON.stringify({ crashAutoUploadEnabled: true }));
    await expect(upload(LEGAL_TERMS_VERSION)).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    await expect(accept()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.collect).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.consentReadable).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(existsSync(consentFile())).toBe(false);
    expect(JSON.parse(readFileSync(settingsFile(), 'utf8'))).toEqual({
      crashAutoUploadEnabled: true,
    });

    logUploadTesting.handleFatalShutdown('test-crash');
    expect(mocks.collect).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    await expect(upload()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('keeps remote upload unavailable even when another instance writes or removes a manual grant', async () => {
    writeFileSync(consentFile(), JSON.stringify('older-policy'));
    await expect(settings()).resolves.toMatchObject({
      targetConfigured: false, manualUploadAvailable: false, manualUploadConsentRequired: false,
    });
    await expect(upload()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');

    writeFileSync(consentFile(), JSON.stringify(LEGAL_TERMS_VERSION));
    await expect(settings()).resolves.toMatchObject({
      targetConfigured: false, manualUploadAvailable: false, manualUploadConsentRequired: false,
    });
    await expect(upload()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');

    rmSync(consentFile());
    await expect(settings()).resolves.toMatchObject({
      targetConfigured: false, manualUploadAvailable: false, manualUploadConsentRequired: false,
    });
    await expect(upload()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.collect).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('forces crash auto-upload off in the privacy build while preserving a grant file from another instance', async () => {
    writeFileSync(settingsFile(), JSON.stringify({ crashAutoUploadEnabled: true }));
    await expect(settings()).resolves.toMatchObject({
      targetConfigured: false, crashAutoUploadEnabled: true, manualUploadAvailable: false,
    });
    writeFileSync(consentFile(), JSON.stringify(LEGAL_TERMS_VERSION));

    // Even an explicit true is clamped to false because currentTarget() is always null.
    await expect(setCrashAuto(true)).resolves.toMatchObject({
      targetConfigured: false, manualUploadAvailable: false, crashAutoUploadEnabled: false, crashAutoUploadCustomized: true,
    });
    expect(mocks.clearAllMarkers).toHaveBeenCalledTimes(1);
    expect(mocks.broadcast).toHaveBeenCalledWith('log-upload:settings-change', expect.objectContaining({
      targetConfigured: false, crashAutoUploadEnabled: false, manualUploadAvailable: false,
    }));

    await expect(setCrashAuto(false)).resolves.toMatchObject({
      targetConfigured: false, manualUploadAvailable: false, crashAutoUploadEnabled: false, crashAutoUploadCustomized: true,
    });
    await expect(resetCrashAuto()).resolves.toMatchObject({
      targetConfigured: false, manualUploadAvailable: false, crashAutoUploadEnabled: false, crashAutoUploadCustomized: false,
    });
    expect(JSON.parse(readFileSync(consentFile(), 'utf8'))).toBe(LEGAL_TERMS_VERSION);
  });

  it('resets crash auto-upload safely to false in the privacy build even if channel settings are corrupt', async () => {
    writeFileSync(settingsFile(), JSON.stringify({ crashAutoUploadEnabled: true }));
    writeFileSync(join(mocks.userData, 'update-channel-settings.json'), '{corrupt');
    await expect(resetCrashAuto()).resolves.toMatchObject({
      targetConfigured: false,
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: false,
      autoDiagnosticsDefaultEnabled: false,
      autoDiagnosticsDefaultSource: 'stable',
    });
    expect(mocks.clearAllMarkers).toHaveBeenCalledTimes(1);
  });

  it('keeps remote upload unavailable even when analytics privacy consent is already saved', async () => {
    mocks.readAnalytics.mockReturnValue({ privacyConsentAccepted: true });
    mocks.readAnalyticsConsent.mockResolvedValue(true);
    await expect(settings()).resolves.toMatchObject({
      targetConfigured: false,
      privacyConsentAccepted: true,
      manualUploadAvailable: false,
      manualUploadConsentRequired: false,
    });
    expect(mocks.readAnalyticsConsent).not.toHaveBeenCalled();
    await expect(upload()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.collect).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each([true, 'stale-policy-version'])('rejects invalid consent %s before collection', async (value) => {
    await expect(accept(value)).rejects.toThrow('[PRIVACY_CONSENT_REQUIRED]');
    expect(mocks.collect).not.toHaveBeenCalled();
  });

  it('still blocks collection when the existing consent record is unreadable', async () => {
    mocks.readAnalyticsConsent.mockResolvedValue(null);
    await expect(accept()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    await expect(upload()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.collect).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('keeps a damaged manual grant unavailable and preserves its file', async () => {
    writeFileSync(consentFile(), '{corrupt');
    await expect(accept()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    await expect(upload()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(readFileSync(consentFile(), 'utf8')).toBe('{corrupt');
    await expect(settings()).resolves.toMatchObject({
      targetConfigured: false, manualUploadAvailable: false, manualUploadConsentRequired: false,
    });
  });

  it('preserves a prior manual grant file without writing temp files when accepting consent in the privacy build', async () => {
    writeFileSync(consentFile(), JSON.stringify('older-policy'));
    await expect(accept()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(JSON.parse(readFileSync(consentFile(), 'utf8'))).toBe('older-policy');
    expect(readdirSync(mocks.userData)).toEqual(['manual-log-upload-consent.json']);
    expect(mocks.broadcast).not.toHaveBeenCalled();
    await expect(upload()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.collect).not.toHaveBeenCalled();
  });

  it('still blocks collection when no upload target is configured', async () => {
    await expect(accept()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    await expect(upload()).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.collect).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('rejects an untrusted renderer before recording consent or handling upload', async () => {
    mocks.trustedRenderer.mockImplementationOnce(() => { throw new Error('untrusted renderer'); });
    await expect(accept()).rejects.toThrow('untrusted renderer');
    mocks.trustedRenderer.mockImplementationOnce(() => { throw new Error('untrusted renderer'); });
    await expect(upload()).rejects.toThrow('untrusted renderer');
    expect(mocks.readAnalyticsConsent).not.toHaveBeenCalled();
    expect(mocks.collect).not.toHaveBeenCalled();
  });

  it('previews redacted records locally without consent or target and rejects untrusted callers', async () => {
    mocks.readAnalyticsConsent.mockResolvedValue(false);
    mocks.authUserId = 'user-42';

    const preview = await previewManual() as {
      previewToken: string;
      meta: { userId: string; deviceId: string; appVersion: string };
      stats: { kept: number; droppedBySource: number; lookbackDays: number };
      records: Array<{ scope: string; msg: string }>;
    };
    expect(preview.previewToken).toBeTruthy();
    expect(preview.meta).toMatchObject({ userId: 'user-42', deviceId: 'test-device', appVersion: '0.1.0' });
    expect(preview.stats).toMatchObject({ kept: 1, droppedBySource: 4, lookbackDays: 2 });
    expect(preview.records).toEqual([
      expect.objectContaining({ scope: 'lifecycle', msg: 'sample diagnostic record' }),
    ]);
    expect(mocks.send).not.toHaveBeenCalled();

    mocks.trustedRenderer.mockImplementationOnce(() => { throw new Error('untrusted renderer'); });
    await expect(previewManual()).rejects.toThrow('untrusted renderer');
  });

  it('allows local preview snapshot generation while rejecting remote confirmation uploads as unavailable', async () => {
    mocks.authUserId = 'user-1';
    const preview = await previewManual() as { previewToken: string };
    expect(preview.previewToken).toBeTruthy();
    expect(mocks.collect).toHaveBeenCalledTimes(1);

    await expect(upload({ previewToken: preview.previewToken })).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.send).not.toHaveBeenCalled();

    // Even after analytics consent is granted, remote upload remains unavailable in the privacy build.
    mocks.readAnalyticsConsent.mockResolvedValue(true);
    mocks.readAnalytics.mockReturnValue({ privacyConsentAccepted: true });
    await expect(upload({ previewToken: preview.previewToken })).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.collect).toHaveBeenCalledTimes(1);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('preserves pending markers on unavailable remote preview confirmation regardless of consent state', async () => {
    mocks.readAnalyticsConsent.mockResolvedValue(true);
    mocks.readAnalytics.mockReturnValue({ privacyConsentAccepted: true });
    const preview = await previewManual() as { previewToken: string };

    // Explicit consent revocation -> privacy build has no target, so upload is unavailable and markers stay untouched.
    mocks.readAnalyticsConsent.mockResolvedValue(false);
    mocks.readAnalytics.mockReturnValue({ privacyConsentAccepted: false });
    await expect(upload({ previewToken: preview.previewToken })).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.clearAllMarkers).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();

    // Unreadable consent record -> also unavailable and preserves pending markers.
    mocks.consentReadable.mockReturnValue(false);
    mocks.readAnalyticsConsent.mockResolvedValue(null);
    await expect(upload({ previewToken: preview.previewToken })).rejects.toThrow('[LOG_UPLOAD_UNAVAILABLE]');
    expect(mocks.clearAllMarkers).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('actively evicts cached manual preview on TTL expiry and resets timer on refresh', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
      await previewManual();
      expect(logUploadTesting.hasCachedManualPreviewForTests()).toBe(true);

      vi.advanceTimersByTime(5 * 60 * 1000);
      await previewManual();
      expect(logUploadTesting.hasCachedManualPreviewForTests()).toBe(true);

      vi.advanceTimersByTime(6 * 60 * 1000);
      expect(logUploadTesting.hasCachedManualPreviewForTests()).toBe(true);

      vi.advanceTimersByTime(4 * 60 * 1000);
      expect(logUploadTesting.hasCachedManualPreviewForTests()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
