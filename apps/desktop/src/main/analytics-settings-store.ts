/**
 * analytics-settings-store —— 使用统计(TapDB)的同意状态与开关。
 *
 * File: <userData>/analytics-settings.json
 *
 * 两个字段是两件事,不要合并:
 *  - privacyConsentAccepted：用户是否**明示同意过《隐私政策》**。这是采集的前置
 *    条件,不是偏好设置。TapTap 官方合规要求「用户同意隐私协议后再初始化 SDK」,
 *    国内《APP违法违规收集使用个人信息行为认定方法》也把「未经同意收集」列为违规。
 *  - analyticsEnabled：本机「使用统计」偏好，默认开启，用户可随时关闭。
 *
 * 此本机构建始终禁用统计上报。持久设置仍用于读取已有的隐私同意记录。
 *
 * 关于「恢复默认」:consent 是事实记录而非配置,不提供 UI 级 reset。resetAnalyticsSettings
 * 只用于测试与显式的账号数据清理,调用后用户会重新落回「未同意」。
 */
import {
  applyAnalyticsSetting, createAnalyticsPreferenceStore, DEFAULTS,
  MAX_SETTINGS_BYTES, normalize, type AnalyticsSettings,
} from './analyticsPreferenceStoreCore.js';
export type { AnalyticsSettings } from './analyticsPreferenceStoreCore.js';

import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { resolveAttachedServiceProfile } from './attachedClientDataCore.js';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';

import { inspectSettingsFile } from './maker-host/settings-inspection.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

const log = desktopMakerLogger.child('analytics-settings-store');

export function inspectAnalyticsSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize, maxBytes: MAX_SETTINGS_BYTES,
    validate: (raw) => {
      if (classifyAnalyticsContent(JSON.stringify(raw)) !== 'valid') throw new Error('Invalid setting');
    },
  });
}

function settingsFilePath(): string {
  return path.join(resolveAttachedServiceProfile(app.getPath('userData')), 'analytics-settings.json');
}

const store = createAnalyticsPreferenceStore(settingsFilePath, log);

type RecordProbe = 'none' | 'valid' | 'invalid';
let recordProbe: RecordProbe | null = null;
let lastRefreshInvalid = false;

const BOOLEAN_FIELDS = [
  'privacyConsentAccepted',
  'analyticsEnabled',
  'legacyConsentMigrationClosed',
] as const;

function parseAnalyticsRecord(fileContent: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileContent);
  } catch {
    return null;
  }
  return analyticsRecord(parsed);
}

function analyticsRecord(raw: unknown): Readonly<Record<string, unknown>> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return null;
  for (const field of BOOLEAN_FIELDS) {
    if (field in obj && typeof obj[field] !== 'boolean') return null;
  }
  return obj;
}

function classifyAnalyticsContent(fileContent: string | null): RecordProbe {
  if (fileContent === null) return 'none';
  return parseAnalyticsRecord(fileContent) ? 'valid' : 'invalid';
}

export async function readAnalyticsConsentFromDisk(): Promise<boolean | null> {
  try {
    const content = await fs.promises.readFile(settingsFilePath(), 'utf-8');
    if (recordProbe === 'invalid') return null;
    const record = parseAnalyticsRecord(content);
    return record ? record.privacyConsentAccepted === true : null;
  } catch (error) {
    if (recordProbe === 'invalid') return null;
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : null;
  }
}

function probeSettingsFileNow(): RecordProbe {
  try {
    const bytes = readBoundedFileNoFollowSync(settingsFilePath(), MAX_SETTINGS_BYTES);
    return bytes === null ? 'invalid' : classifyAnalyticsContent(bytes.toString('utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'invalid';
  }
}

function probeRecordOnce(): RecordProbe {
  if (recordProbe !== null) return recordProbe;
  const probed = probeSettingsFileNow();
  recordProbe = probed;
  if (probed !== 'none') {
    log.info('analytics settings record probed', { probe: probed });
  }
  return probed;
}

function refreshProbeAfterWrite(): void {
  recordProbe = store.readState().isCustomized ? 'valid' : 'none';
  lastRefreshInvalid = false;
}

export function isAnalyticsConsentRecordReadable(): boolean {
  if (probeRecordOnce() === 'invalid') return false;
  return probeSettingsFileNow() !== 'invalid';
}

export function readAnalyticsSettings(): AnalyticsSettings {
  probeRecordOnce();
  return store.read();
}

export function refreshAnalyticsSettingsFromDisk(): void {
  probeRecordOnce();
  lastRefreshInvalid = probeSettingsFileNow() === 'invalid';
  store.invalidateIfChanged();
}

export function acknowledgeConsent(): void {
  store.invalidateIfChanged();
  recordProbe = probeSettingsFileNow();
  lastRefreshInvalid = recordProbe === 'invalid';
  if (recordProbe !== 'valid' || !store.read().privacyConsentAccepted) throw new Error('Consent receipt unavailable');
}

export function readAnalyticsSettingsState(): OverrideSettingsState<AnalyticsSettings> {
  probeRecordOnce();
  return store.readState();
}

/** Disable desktop and plugin analytics reporting build gate for this local build. */
export function isReportingBuild(): boolean {
  return false;
}

/** Disable desktop and plugin analytics for this local build. */
export function isAnalyticsAllowed(): boolean {
  return false;
}

/** Disable in-memory analytics fast path for this local build. */
export function isAnalyticsAllowedInMemory(): boolean {
  return false;
}

/** Disable company token usage reporting for this local privacy build. */
export function readCompanyTokenReportingPreference(): boolean | null {
  return false;
}

export function acceptPrivacyConsent(): AnalyticsSettings {
  refreshAnalyticsSettingsFromDisk();
  const current = store.read();
  if (current.privacyConsentAccepted) return current;
  const patch = isAnalyticsConsentRecordReadable()
    ? { privacyConsentAccepted: true }
    : { privacyConsentAccepted: true, analyticsEnabled: false };
  store.writePatch(patch);
  refreshProbeAfterWrite();
  log.info('privacy consent accepted');
  return store.read();
}

export function setAnalyticsEnabled(analyticsEnabled: boolean): AnalyticsSettings {
  probeRecordOnce();
  store.writePatch({ analyticsEnabled }, { preserveDefaults: true });
  refreshProbeAfterWrite();
  log.info('analytics setting written', { analyticsEnabled });
  return store.read();
}

export function migrateExistingLoginAsConsented(isSignedIn: boolean): boolean {
  if (!isSignedIn) return false;
  if (probeRecordOnce() !== 'none' || probeSettingsFileNow() !== 'none') return false;
  const state = store.readState();
  if (state.isCustomized) return false;
  if (state.value.legacyConsentMigrationClosed) return false;
  store.writePatch({ privacyConsentAccepted: true });
  refreshProbeAfterWrite();
  log.info('existing signed-in user migrated as consented');
  return true;
}

export function closeLegacyConsentMigration(): boolean {
  if (!isAnalyticsConsentRecordReadable()) return false;
  store.invalidateIfChanged();
  const current = store.read();
  if (current.legacyConsentMigrationClosed) return false;
  store.writePatch({ legacyConsentMigrationClosed: true });
  refreshProbeAfterWrite();
  log.info('legacy consent migration window closed for this machine');
  return true;
}

export function isAnalyticsEnabledCustomized(): boolean {
  probeRecordOnce();
  return store.readState().customizedKeys.includes('analyticsEnabled');
}

export function clearAnalyticsEnabledOverride(): AnalyticsSettings {
  probeRecordOnce();
  store.writePatch({ analyticsEnabled: DEFAULTS.analyticsEnabled });
  refreshProbeAfterWrite();
  log.info('analytics enabled override cleared');
  return store.read();
}

export function resetAnalyticsSettings(): AnalyticsSettings {
  const value = store.reset();
  recordProbe = 'none';
  lastRefreshInvalid = false;
  return value;
}

export const __testing = {
  normalize,
  DEFAULTS,
  classifyAnalyticsContent,
  resetProbe(): void {
    recordProbe = null;
    lastRefreshInvalid = false;
  },
  probe: () => recordProbe,
};

export function getAnalyticsSettingsStore() { return store; }

export async function applyHandedOffSetting(action: 'accept' | 'reset' | 'enable' | 'disable', check: () => void) {
  await applyAnalyticsSetting(store, isAnalyticsConsentRecordReadable, action, check);
  refreshProbeAfterWrite();
}
