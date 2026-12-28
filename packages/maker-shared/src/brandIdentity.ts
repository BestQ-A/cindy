/**
 * OS, storage and protocol identity for the independent Cindy Privacy fork.
 * Forge, desktop runtime and script mirrors must use these same values.
 * Official Cindy profiles and URL registrations are intentionally separate.
 * The region remains a build-time choice with Global as its default.
 */

/**
 * 构建期区域维度(与 mobile 的 EXPO_PUBLIC_CINDY_AUTH_REGION 同语义)。
 * 2026-07-20 新增第三目标 `dev`:独立系统身份(CindyDev,可与 cn/global 同机
 * 三装),连接独立的 dev 服务器(config/endpoint.dev.json,服务端就绪前为
 * 约定占位域名)。行为语义上 dev 归 cn 系(登录线/文案等运行时按区域分支处
 * 与 cn 同待遇),差异只在端点与身份。注意与「开发模式(未注入区域的本地
 * dev 构建)」区分:那仍默认 global 身份。
 */
export type CindyRegion = 'cn' | 'global' | 'dev';

export const DEFAULT_CINDY_REGION: CindyRegion = 'global';

export function resolveCindyRegion(raw?: string | null): CindyRegion {
  const v = raw?.trim().toLowerCase();
  if (!v) return DEFAULT_CINDY_REGION;
  if (v === 'cn' || v === 'global' || v === 'dev') return v;
  throw new Error(`Invalid Cindy region: ${raw}; expected cn, global or dev`);
}

export interface BrandIdentity {
  readonly displayName: string;
  readonly executableName: string;
  readonly executableNameByRegion: Readonly<Record<CindyRegion, string>>;
  readonly appIdByRegion: Readonly<Record<CindyRegion, string>>;
  readonly primaryScheme: string;
  readonly legacySchemes: readonly string[];
  readonly userDataDirName: string;
  readonly userDataDirNameByRegion: Readonly<Record<CindyRegion, string>>;
  readonly legacyUserDataDirNames: readonly string[];
  readonly legacyUserDataDirNamesByRegion: Readonly<
    Record<CindyRegion, readonly string[]>
  >;
  readonly legacyDialogueUserDataDirNamesByRegion: Readonly<
    Record<CindyRegion, readonly string[]>
  >;
  readonly cdnPrefix: string;
  readonly updaterName: string;
  readonly dbFilePrefix: string;
  readonly legacyDbFilePrefixes: readonly string[];
}

/** Privacy installations use independent paths, app IDs and protocol registration. */
export const BRAND_IDENTITY: BrandIdentity = Object.freeze({
  displayName: 'Cindy Privacy',
  executableName: 'CindyPrivacyCN',
  executableNameByRegion: Object.freeze({
    cn: 'CindyPrivacyCN',
    global: 'CindyPrivacy',
    dev: 'CindyPrivacyDev',
  }),
  appIdByRegion: Object.freeze({
    cn: 'com.bestqa.cindyprivacycn',
    global: 'com.bestqa.cindyprivacy',
    dev: 'com.bestqa.cindyprivacydev',
  }),
  primaryScheme: 'cindy-privacy',
  legacySchemes: Object.freeze([]),
  userDataDirName: 'CindyPrivacyCN',
  userDataDirNameByRegion: Object.freeze({
    cn: 'CindyPrivacyCN',
    global: 'CindyPrivacy',
    dev: 'CindyPrivacyDev',
  }),
  legacyUserDataDirNames: Object.freeze([]),
  legacyUserDataDirNamesByRegion: Object.freeze({
    cn: Object.freeze([]),
    global: Object.freeze([]),
    dev: Object.freeze([]),
  }),
  legacyDialogueUserDataDirNamesByRegion: Object.freeze({
    cn: Object.freeze([]),
    global: Object.freeze([]),
    dev: Object.freeze([]),
  }),
  cdnPrefix: 'cindy-privacy',
  updaterName: 'cindy-privacy-updater',
  dbFilePrefix: 'cindy',
  legacyDbFilePrefixes: Object.freeze(['xdt-maker']),
});

export function brandAppId(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): string {
  return identity.appIdByRegion[region];
}

export function brandBundleIdPrefix(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): string {
  return identity.appIdByRegion[region];
}

export function brandExecutableName(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): string {
  return identity.executableNameByRegion[region];
}

export function brandUserDataDirName(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): string {
  return identity.userDataDirNameByRegion[region];
}

export function allDeepLinkSchemes(identity: BrandIdentity = BRAND_IDENTITY): readonly string[] {
  return [identity.primaryScheme, ...identity.legacySchemes];
}

export function buildTaskDeepLink(sessionId: string, deviceId?: string | null): string {
  const part = (value: string) => encodeURIComponent(value).replace(/[.!'()*]/g,
    char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${BRAND_IDENTITY.primaryScheme}://session/${part(sessionId)}${deviceId ? `?device=${part(deviceId)}` : ''}`;
}

export function allUserDataDirNames(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): readonly string[] {
  return [
    identity.userDataDirNameByRegion[region],
    ...identity.legacyUserDataDirNamesByRegion[region],
  ];
}

export function legacyDialogueUserDataDirNames(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): readonly string[] {
  return identity.legacyDialogueUserDataDirNamesByRegion[region];
}

export function legacyBrandUserDataDirNames(
  identity: BrandIdentity = BRAND_IDENTITY,
): readonly string[] {
  return identity.legacyUserDataDirNames;
}
