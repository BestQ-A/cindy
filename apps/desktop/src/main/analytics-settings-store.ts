import { validateAdditionalSettingsOverrides } from '../shared/settingsEditableCatalog.js';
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

import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

import { desktopMakerLogger } from './maker-host/logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from './maker-host/override-settings-file.js';

import { inspectSettingsFile } from './maker-host/settings-inspection.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

const log = desktopMakerLogger.child('analytics-settings-store');
const MAX_SETTINGS_BYTES = 64 * 1024;

/** 不初始化统计、不求值同意门禁，也不修改启动探针的历史证据。 */
export function inspectAnalyticsSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize, maxBytes: MAX_SETTINGS_BYTES,
    validate: (raw) => {
      if (classifyAnalyticsContent(JSON.stringify(raw)) !== 'valid') throw new Error('Invalid setting');
    },
  });
}

export interface AnalyticsSettings {
  /** 用户是否已明示同意《隐私政策》。false = 一律不得初始化 TapDB。 */
  privacyConsentAccepted: boolean;
  /** 本机「使用统计」开关。默认开启。 */
  analyticsEnabled: boolean;
  /**
   * 存量同意迁移的窗口是否已在本机**永久关闭**(持久标记,非用户偏好)。
   *
   * 存在的理由(2026-07-28 review P1):迁移的语义是「改版**之前**就已登录的账号视为
   * 已同意」,而它唯一的判据是「本机还没有 analytics-settings.json」。问题在于改版
   * **之后**新建的会话也可能一份记录都不写——「跳过登录」(本地模式)与企业 SSO 都被
   * 协议门刻意豁免。于是「跳过登录 → 从本地模式走登录入口 → 完成 SSO」这条链路走完,
   * 下一次冷启动会恢复出一个真实账号 + 零记录,和真正的存量账号长得一模一样,被静默
   * 写入 privacyConsentAccepted —— 未经同意打开采集(隐私红线)。纯 SSO 新装用户同理。
   *
   * 所以「本次冷启动确定没有存量登录态」这个结论必须**落盘**:一旦某次冷启动看到的是
   * 未登录 / 本地模式,本机就再也不是「存量账号」,窗口永久关闭。只有结论明确时才写
   * (冷启动结果异常 / 未决时不写,免得把真存量用户的窗口误关)。
   */
  legacyConsentMigrationClosed: boolean;
}

const DEFAULTS: AnalyticsSettings = {
  privacyConsentAccepted: false,
  analyticsEnabled: true,
  legacyConsentMigrationClosed: false,
};

function settingsFilePath(): string {
  return path.join(app.getPath('userData'), 'analytics-settings.json');
}

function normalize(raw: unknown): AnalyticsSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    privacyConsentAccepted:
      typeof r.privacyConsentAccepted === 'boolean'
        ? r.privacyConsentAccepted
        : DEFAULTS.privacyConsentAccepted,
    analyticsEnabled:
      typeof r.analyticsEnabled === 'boolean' ? r.analyticsEnabled : DEFAULTS.analyticsEnabled,
    legacyConsentMigrationClosed:
      typeof r.legacyConsentMigrationClosed === 'boolean'
        ? r.legacyConsentMigrationClosed
        : DEFAULTS.legacyConsentMigrationClosed,
  };
}

const store = createOverrideSettingsFile<AnalyticsSettings>({
  // A damaged opt-out must not look like a fresh installation on the next startup.
  preserveUnreadableFile: 'until-write',
  maxBytes: MAX_SETTINGS_BYTES,
  logReadErrorDetails: false,
  validateOverrides: raw => validateAdditionalSettingsOverrides('privacy', raw),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'analytics',
});

/**
 * 本机是否曾经有过记录 —— 存量迁移的唯一依据。
 *
 * renderer 的 `analytics:settings-get` 可能早于 `auth:initialize`。普通读取遇到损坏记录会
 * 返回默认值。迁移需记住首次读到的状态，避免把损坏的退出偏好当成全新安装。
 *
 * 所以在任何 store 读写之前先做一次只读探针,把结论钉在内存里:
 *   none    = 确实没有记录(新装)
 *   valid   = 有一份能解析的记录
 *   invalid = 有记录但内容非法(损坏 / 被改坏)——按 fail closed 处理,不可迁移
 */
type RecordProbe = 'none' | 'valid' | 'invalid';
let recordProbe: RecordProbe | null = null;

/** 本 store 会落盘的 boolean 字段。盘上若带这些键却不是 boolean,一定不是本 writer 写的。 */
const BOOLEAN_FIELDS = [
  'privacyConsentAccepted',
  'analyticsEnabled',
  'legacyConsentMigrationClosed',
] as const;

/**
 * 纯分类：给定盘上内容（`null` = 文件不存在）判 none / valid / invalid。抽出来是为了不碰 fs
 * 也能单测。
 *
 * 「能解析成 object」还不够（2026-08-04 review copilot）：`createOverrideSettingsFile` 的 writer
 * 在 override 清空时**删文件**、从不落 `{}`，写入时 `normalize` 保证已知字段都是 boolean。
 * 所以盘上出现空对象、或已知字段存在却非 boolean，都不可能来自本 writer —— 是外部手改或半截
 * 写入。当成 valid 会让 `isAnalyticsConsentRecordReadable()` 误判「可读但未同意」，闸走 denied
 * 清空待补传标记；判 invalid 让闸走 `unknown`（不传也不清）。
 *
 * 迁移不受影响：`migrateExistingLoginAsConsented` 只在 `=== 'none'` 时迁移，而 `{}` 无论算
 * valid 还是 invalid 都 `!== 'none'`，结论一致（都不迁移）。
 */
function parseAnalyticsRecord(fileContent: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileContent);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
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

/** Read the current consent without blocking main or mutating the consent store. */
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

/** 现读盘一次并分类（文件不存在 ⇒ none；读盘本身失败 ⇒ invalid，绝不当「没有记录」）。 */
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

/**
 * 一次成功写入之后刷新探针结论（2026-08-04 review P2）。
 *
 * 若首次分类是 `invalid`，`probeRecordOnce()` 会一直返回 `invalid`，于是本会话里
 * `isAnalyticsConsentRecordReadable()` 一直判「不可读」—— 用户即便重新同意、日志上报的授权闸
 * 也仍然把它当读取故障，手动上报走 consent-required、崩溃补传卡到重启。写入成功后盘上内容
 * 就是本 writer 刚写的(合法),或 override 清空后被删(= none),据此把陈旧的 `invalid` 结论作废。
 */
function refreshProbeAfterWrite(): void {
  recordProbe = store.readState().isCustomized ? 'valid' : 'none';
}

/**
 * 盘上的同意记录**现在是否可读**。
 *
 * 「文件不存在」算可读:那是「从未同意」这个合法状态,不是读取故障。只有「文件在、但内容
 * 解析不出来」才算不可读。
 *
 * 为什么需要它(2026-08-04 review P2):`createOverrideSettingsFile` 读到坏 JSON 会**吞掉
 * 异常并返回默认值**,于是 `privacyConsentAccepted` 变成 `false`——与「用户明确没同意」
 * 无法区分。日志上报的授权闸据此会判成「明确拒绝」并**清空待补传标记**,一次设置文件
 * 读取故障就永久丢掉一个崩溃现场。有了这个探针,闸才能把它判成 `unknown`(不传、也不清)。
 *
 * 同时检查首次读取时的状态与当前文件。损坏记录保留到用户主动修复；成功写入会刷新探针。
 */
export function isAnalyticsConsentRecordReadable(): boolean {
  if (probeRecordOnce() === 'invalid') return false;
  return probeSettingsFileNow() !== 'invalid';
}

export function readAnalyticsSettings(): AnalyticsSettings {
  probeRecordOnce();
  return store.read();
}

/**
 * 现读盘一次(mtime 守卫,文件没变时零开销)。
 *
 * 消费方是日志上报的授权闸:开发版与正式版共享同一份 userData,用户可能在另一个实例里
 * 刚刚撤回同意,而崩溃 / 启动这类自动路径在判定前必须看到最新值,不能用进程内的旧缓存
 * 继续上传(需求 §4.3)。
 *
 * 刻意做成**显式入口**而不是在 readAnalyticsSettings 里默认现读:既有的
 * `analytics:settings-get` 是 renderer 挂载即调的高频路径,给它加一次 stat 没有必要,
 * 而且会改变现有缓存语义。
 */
export function refreshAnalyticsSettingsFromDisk(): void {
  probeRecordOnce();
  store.invalidateIfChanged();
}

export function readAnalyticsSettingsState(): OverrideSettingsState<AnalyticsSettings> {
  probeRecordOnce();
  return store.readState();
}

/** Disable desktop and plugin analytics for this local build. */
export function isAnalyticsAllowed(): boolean {
  return false;
}

/** Disable company token usage reporting for this local privacy build. */
export function readCompanyTokenReportingPreference(): boolean | null {
  return false;
}

/**
 * 记录用户明示同意《隐私政策》。幂等。
 *
 * 调用点是登录页协议门放行的那一刻(手机号/邮箱/验证码/社交等个人**账号**登录),
 * 即用户已勾选或在弹窗里点了「同意」并继续使用。企业 SSO 入口与「跳过登录」
 * (本地模式,2026-07-27 拍板免协议门)都被协议门豁免,因此这两类用户不会到达这里,
 * 不会在这里授予个人产品统计许可。
 */
export function acceptPrivacyConsent(): AnalyticsSettings {
  refreshAnalyticsSettingsFromDisk();
  const current = store.read();
  if (current.privacyConsentAccepted) return current;
  // Repairing consent cannot establish that a damaged usage preference was on.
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
  // preserveDefaults:analyticsEnabled 的默认值就是 true,不保留的话「用户主动打开」
  // 会被当成「未自定义」而删除 override。这里要留痕,否则无法区分「没碰过」和
  // 「关掉后又打开」——后者在合规问询时是需要能自证的。
  store.writePatch({ analyticsEnabled }, { preserveDefaults: true });
  refreshProbeAfterWrite();
  log.info('analytics setting written', { analyticsEnabled });
  return store.read();
}

/**
 * 一次性迁移:本次改动之前就已登录的存量用户视为已同意。
 *
 * 判定依据是「本机还没有 analytics-settings.json」(isCustomized === false),
 * 而不是猜测旧值——新装用户同样没有文件,但未登录,不会命中。
 *
 * 产品拍板 2026-07-25:存量已登录用户不再二次打扰。他们此前经由登录页进入,
 * 登录链路一直带《用户协议》《隐私政策》的同意表述。
 */
export function migrateExistingLoginAsConsented(isSignedIn: boolean): boolean {
  if (!isSignedIn) return false;
  // The preference may have been saved between the initial probe and auth restoration.
  if (probeRecordOnce() !== 'none' || probeSettingsFileNow() !== 'none') return false;
  const state = store.readState();
  if (state.isCustomized) return false;
  // 本机曾经历过「无存量登录态」的冷启动 = 之后出现的账号都是改版后新建的,不可迁移
  // (见 legacyConsentMigrationClosed 注释;标记本身会让上面两道闸也命中,这里显式
  // 再判一次,免得将来有人改动探针/override 语义时静默失守)。
  if (state.value.legacyConsentMigrationClosed) return false;
  store.writePatch({ privacyConsentAccepted: true });
  refreshProbeAfterWrite();
  log.info('existing signed-in user migrated as consented');
  return true;
}

/**
 * 永久关闭本机的存量同意迁移窗口(幂等)。
 *
 * 由 `analyticsSettingsService` 在冷启动**明确**判定「没有存量登录态」(未登录 /
 * 本地模式)时调用。写的是一个内部持久标记,不是用户偏好:它不出现在
 * `analyticsSettingsPayload`、不影响 `analyticsEnabled` 的 customized 判定,
 * 也不会让 `isAnalyticsAllowed` 变 true —— 唯一作用是让后续冷启动不再迁移。
 */
export function closeLegacyConsentMigration(): boolean {
  if (!isAnalyticsConsentRecordReadable()) return false;
  store.invalidateIfChanged();
  const current = store.read();
  if (current.legacyConsentMigrationClosed) return false;
  // true ≠ 默认值 false,override 会被保留(无需 preserveDefaults)。
  store.writePatch({ legacyConsentMigrationClosed: true });
  refreshProbeAfterWrite();
  log.info('legacy consent migration window closed for this machine');
  return true;
}

/** enabled 是否被用户显式设置过(即盘上有这条 override)。 */
export function isAnalyticsEnabledCustomized(): boolean {
  probeRecordOnce();
  return store.readState().customizedKeys.includes('analyticsEnabled');
}

/**
 * 「恢复默认」:只删掉 enabled override,保留同意这个事实。
 *
 * 有了 override 语义之后这个入口是必须的 —— 用户把开关拨回当前默认值时写入的是
 * 一个显式 true,从此不再跟随未来的默认值变化(configuration-and-overrides §4)。
 * 传入默认值且不带 preserveDefaults,writePatch 会把这条 override 删除。
 */
export function clearAnalyticsEnabledOverride(): AnalyticsSettings {
  probeRecordOnce();
  store.writePatch({ analyticsEnabled: DEFAULTS.analyticsEnabled });
  // 这条可能把最后一个 override 删掉(文件随之删除)⇒ 结论应为 none 而非 valid;
  // refreshProbeAfterWrite 按 isCustomized 区分,不会误标 valid。
  refreshProbeAfterWrite();
  log.info('analytics enabled override cleared');
  return store.read();
}

/** 仅用于测试与显式的本机数据清理;会让用户回到「未同意」。 */
export function resetAnalyticsSettings(): AnalyticsSettings {
  const value = store.reset();
  recordProbe = 'none';
  return value;
}

export const __testing = {
  normalize,
  DEFAULTS,
  classifyAnalyticsContent,
  resetProbe(): void {
    recordProbe = null;
  },
  probe: () => recordProbe,
};

/** Internal Host settings adapter; no new IPC or persistence location. */
export function getAnalyticsSettingsStore() { return store; }
