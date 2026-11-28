/**
 * Pure Electron-free core for the Google Antigravity (`agy acp`) host integration.
 *
 * Responsibilities:
 *   1. Synchronous binary discovery (`resolveAntigravityBinaryPath`) via `fs.existsSync` only
 *      (NEVER spawns `agy`).
 *   2. Mapping ACP-discovered models into `@cindy/model-providers` `CatalogModel` entries.
 *   3. Owner-scoped disk cache (`antigravity-models-cache.json`) + single-flight discovery
 *      controller + non-blocking connection check for `provider-service.ts`.
 *
 * Strictly zero Electron imports so unit tests and Node Host share this exact implementation.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  AntigravityAcpDiscoveryResult,
  AntigravityAcpModelInfo,
  AntigravityDiscoverOptions,
  Effort,
} from '@cindy/maker-core';
import type { CatalogModel } from '@cindy/model-providers';

export interface ResolveAntigravityBinaryOptions {
  platform?: NodeJS.Platform;
  homedir?: string;
  existsSync?: (targetPath: string) => boolean;
}

const VALID_EFFORTS: ReadonlySet<string> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function readPathEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (typeof env.PATH === 'string' && env.PATH.trim()) return env.PATH;
  if (platform === 'win32') {
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === 'PATH' && typeof value === 'string' && value.trim()) {
        return value;
      }
    }
  }
  return undefined;
}

/**
 * Synchronously locate the `agy` binary on disk using `fs.existsSync` ONLY.
 * NEVER spawns `agy` or any subprocess.
 *
 * Resolution order:
 *   1. `env.CINDY_ANTIGRAVITY_BIN` (if set and exists)
 *   2. Platform standard install paths
 *   3. Directories in `PATH` (`agy.exe` on Windows, `agy` on POSIX)
 */
export function resolveAntigravityBinaryPath(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveAntigravityBinaryOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const existsSync = options.existsSync ?? fs.existsSync;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  const explicit = typeof env.CINDY_ANTIGRAVITY_BIN === 'string'
    ? stripWrappingQuotes(env.CINDY_ANTIGRAVITY_BIN)
    : '';
  if (explicit && existsSync(explicit)) {
    return explicit;
  }

  const homedir = options.homedir ?? os.homedir();
  const candidates: string[] = [];

  if (platform === 'win32') {
    const localAppData = (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
      ? env.LOCALAPPDATA.trim()
      : pathImpl.join(homedir, 'AppData', 'Local');
    candidates.push(
      pathImpl.join(localAppData, 'agy', 'bin', 'agy.exe'),
      pathImpl.join(homedir, '.gemini', 'bin', 'agy.exe'),
    );
  } else {
    candidates.push(
      pathImpl.join(homedir, '.local', 'bin', 'agy'),
      pathImpl.join(homedir, '.gemini', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy',
    );
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  const rawPath = readPathEnv(env, platform);
  if (rawPath) {
    const delimiter = platform === 'win32' ? ';' : ':';
    const exeName = platform === 'win32' ? 'agy.exe' : 'agy';
    const seen = new Set<string>();
    for (const rawDir of rawPath.split(delimiter)) {
      const dir = stripWrappingQuotes(rawDir);
      if (!dir) continue;
      const key = platform === 'win32' ? dir.toLowerCase() : dir;
      if (seen.has(key)) continue;
      seen.add(key);
      const candidate = pathImpl.join(dir, exeName);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

/** Map live ACP-discovered Antigravity models to Cindy `CatalogModel` entries. */
export function mapAntigravityDiscoveredModelsToCatalog(
  models: readonly AntigravityAcpModelInfo[],
): CatalogModel[] {
  const seen = new Set<string>();
  const out: CatalogModel[] = [];
  for (const model of models) {
    const id = typeof model.id === 'string' ? model.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const efforts = Array.isArray(model.efforts)
      ? model.efforts.filter((effort): effort is Effort => VALID_EFFORTS.has(effort))
      : [];
    const defaultEffort =
      model.defaultEffort !== null &&
      model.defaultEffort !== undefined &&
      efforts.includes(model.defaultEffort)
        ? model.defaultEffort
        : efforts.length > 0
          ? (efforts[0] ?? null)
          : null;
    const contextWindow =
      typeof model.contextWindow === 'number' &&
      Number.isFinite(model.contextWindow) &&
      model.contextWindow > 0
        ? Math.round(model.contextWindow)
        : 1_000_000;
    out.push({
      id,
      name: (typeof model.displayName === 'string' && model.displayName.trim()) || id,
      ...(typeof model.description === 'string' && model.description.trim()
        ? { description: model.description.trim() }
        : {}),
      group: 'google',
      sortOrder: out.length,
      contextWindow,
      ...(model.contextWindowVerified === true ? { contextWindowVerified: true } : {}),
      efforts,
      defaultEffort,
      supportsImageInput: true,
      status: 'active',
      defaultEnabled: true,
    });
  }
  return out;
}

export interface AntigravityModelsDiskCache {
  version: 1;
  authenticated: boolean;
  updatedAt: string;
  agentVersion?: string;
  tierName?: string;
  models: CatalogModel[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCachedCatalogModel(raw: unknown, index: number): CatalogModel | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!id || !name) return null;
  const contextWindow =
    typeof raw.contextWindow === 'number' &&
    Number.isFinite(raw.contextWindow) &&
    raw.contextWindow > 0
      ? Math.round(raw.contextWindow)
      : 1_000_000;
  const efforts = Array.isArray(raw.efforts)
    ? raw.efforts.filter((e): e is Effort => typeof e === 'string' && VALID_EFFORTS.has(e))
    : [];
  const defaultEffort =
    typeof raw.defaultEffort === 'string' && efforts.includes(raw.defaultEffort as Effort)
      ? (raw.defaultEffort as Effort)
      : efforts.length > 0
        ? (efforts[0] ?? null)
        : null;
  const sortOrder =
    typeof raw.sortOrder === 'number' && Number.isFinite(raw.sortOrder)
      ? raw.sortOrder
      : index;
  return {
    id,
    name,
    ...(typeof raw.description === 'string' && raw.description.trim()
      ? { description: raw.description.trim() }
      : {}),
    group: typeof raw.group === 'string' && raw.group.trim() ? raw.group.trim() : 'google',
    sortOrder,
    contextWindow,
    ...(raw.contextWindowVerified === true ? { contextWindowVerified: true } : {}),
    efforts,
    defaultEffort,
    supportsImageInput: raw.supportsImageInput !== false,
    status: raw.status === 'retired' || raw.status === 'deprecated' ? raw.status : 'active',
    defaultEnabled: raw.defaultEnabled !== false,
  };
}

/** Defensively parse `antigravity-models-cache.json`; returns `null` on invalid payloads. */
export function parseAntigravityModelsDiskCache(raw: unknown): AntigravityModelsDiskCache | null {
  if (!isRecord(raw) || typeof raw.authenticated !== 'boolean' || !Array.isArray(raw.models)) {
    return null;
  }
  const seen = new Set<string>();
  const models: CatalogModel[] = [];
  for (const item of raw.models) {
    const parsed = parseCachedCatalogModel(item, models.length);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    models.push(parsed);
  }
  return {
    version: 1,
    authenticated: raw.authenticated,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt
      : new Date(0).toISOString(),
    ...(typeof raw.agentVersion === 'string' && raw.agentVersion.trim()
      ? { agentVersion: raw.agentVersion.trim() }
      : {}),
    ...(typeof raw.tierName === 'string' && raw.tierName.trim()
      ? { tierName: raw.tierName.trim() }
      : {}),
    models,
  };
}

export interface AntigravityConnectionReadOptions {
  allowSideEffects: boolean;
  snapshotOnly?: boolean;
}

export interface AntigravityDiscoveryControllerDeps {
  cacheFilePath(): string;
  getScopeKey(): string | number;
  resolveBinaryPath(): string | null;
  discover(opts: AntigravityDiscoverOptions): Promise<AntigravityAcpDiscoveryResult>;
  applyModels(models: CatalogModel[]): void;
  clearModels(): void;
  onConnectionChanged?: () => void;
  log?: {
    info?(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
  now?: () => Date;
}

export interface AntigravityDiscoveryStateSnapshot {
  checked: boolean;
  authenticated: boolean;
  tierName?: string;
  agentVersion?: string;
}

export interface AntigravityDiscoveryController {
  loadFromDiskCache(): Promise<boolean>;
  refreshModels(): Promise<boolean>;
  hasConnection(opts: AntigravityConnectionReadOptions): boolean;
  getStateSnapshot(): AntigravityDiscoveryStateSnapshot;
  clearState(): void;
}

/**
 * Single-flight discovery + owner-scoped disk cache controller for Antigravity models.
 */
export function createAntigravityDiscoveryController(
  deps: AntigravityDiscoveryControllerDeps,
): AntigravityDiscoveryController {
  let lastScopeKey: string | number | null = null;
  let checked = false;
  let authenticated = false;
  let tierName: string | undefined;
  let agentVersion: string | undefined;
  let refreshInflight: { scopeKey: string | number; promise: Promise<boolean> } | null = null;
  let backgroundTriggeredForScope: string | number | null = null;
  let cacheMutationQueue: Promise<void> = Promise.resolve();
  let cacheTempSequence = 0;

  const syncScope = (): string | number => {
    const scopeKey = deps.getScopeKey();
    if (lastScopeKey !== null && lastScopeKey !== scopeKey) {
      checked = false;
      authenticated = false;
      tierName = undefined;
      agentVersion = undefined;
      backgroundTriggeredForScope = null;
    }
    lastScopeKey = scopeKey;
    return scopeKey;
  };

  const enqueueCacheWrite = (scopeKey: string | number, payload: string): Promise<void> => {
    cacheMutationQueue = cacheMutationQueue
      .then(async () => {
        if (deps.getScopeKey() !== scopeKey) return;
        const file = deps.cacheFilePath();
        const temp = `${file}.${process.pid}.${(cacheTempSequence += 1)}.tmp`;
        try {
          await fsp.mkdir(path.dirname(file), { recursive: true });
          await fsp.writeFile(temp, payload, 'utf-8');
          if (deps.getScopeKey() !== scopeKey) return;
          await fsp.rename(temp, file);
        } finally {
          await fsp.rm(temp, { force: true }).catch(() => undefined);
        }
      })
      .catch((error: unknown) => {
        deps.log?.warn('antigravity models cache write failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return cacheMutationQueue;
  };

  const loadFromDiskCache = async (): Promise<boolean> => {
    const scopeKey = syncScope();
    const file = deps.cacheFilePath();
    let raw: string;
    try {
      raw = await fsp.readFile(file, 'utf-8');
    } catch {
      return false;
    }
    let parsed: AntigravityModelsDiskCache | null = null;
    try {
      parsed = parseAntigravityModelsDiskCache(JSON.parse(raw));
    } catch {
      return false;
    }
    if (!parsed || deps.getScopeKey() !== scopeKey) return false;
    const prevAuthenticated = authenticated;
    checked = true;
    authenticated = parsed.authenticated;
    tierName = parsed.tierName;
    agentVersion = parsed.agentVersion;
    deps.applyModels(parsed.authenticated ? parsed.models : []);
    if (prevAuthenticated !== authenticated) {
      deps.onConnectionChanged?.();
    }
    return true;
  };

  const refreshModels = (): Promise<boolean> => {
    const scopeKey = syncScope();
    if (refreshInflight && refreshInflight.scopeKey === scopeKey) {
      return refreshInflight.promise;
    }
    const flight = (async (): Promise<boolean> => {
      const binaryPath = deps.resolveBinaryPath();
      if (!binaryPath) {
        if (deps.getScopeKey() !== scopeKey) return false;
        const prevAuthenticated = authenticated;
        checked = true;
        authenticated = false;
        tierName = undefined;
        agentVersion = undefined;
        deps.applyModels([]);
        if (prevAuthenticated) deps.onConnectionChanged?.();
        return false;
      }

      let result: AntigravityAcpDiscoveryResult;
      try {
        result = await deps.discover({ binaryPath });
      } catch (error) {
        deps.log?.warn('antigravity ACP model discovery threw', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (deps.getScopeKey() === scopeKey) {
          checked = true;
        }
        return false;
      }

      if (deps.getScopeKey() !== scopeKey) return false;

      const prevAuthenticated = authenticated;
      const nextAuthenticated = result.authenticated === true;
      const catalogModels = nextAuthenticated
        ? mapAntigravityDiscoveredModelsToCatalog(result.models)
        : [];
      checked = true;
      authenticated = nextAuthenticated;
      tierName = result.tierName;
      agentVersion = result.version;

      const snapshot: AntigravityModelsDiskCache = {
        version: 1,
        authenticated: nextAuthenticated,
        updatedAt: (deps.now?.() ?? new Date()).toISOString(),
        ...(result.version ? { agentVersion: result.version } : {}),
        ...(result.tierName ? { tierName: result.tierName } : {}),
        models: catalogModels,
      };
      await enqueueCacheWrite(scopeKey, JSON.stringify(snapshot, null, 2));
      if (deps.getScopeKey() !== scopeKey) return false;

      deps.applyModels(catalogModels);
      if (prevAuthenticated !== nextAuthenticated) {
        deps.onConnectionChanged?.();
      }
      deps.log?.info?.('antigravity ACP model discovery completed', {
        authenticated: nextAuthenticated,
        modelCount: catalogModels.length,
        ...(result.version ? { version: result.version } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      return nextAuthenticated;
    })();

    const entry = { scopeKey, promise: flight };
    refreshInflight = entry;
    void flight.finally(() => {
      if (refreshInflight === entry) {
        refreshInflight = null;
      }
    });
    return flight;
  };

  const hasConnection = (opts: AntigravityConnectionReadOptions): boolean => {
    const scopeKey = syncScope();
    if (!deps.resolveBinaryPath()) {
      return false;
    }
    if (authenticated) {
      return true;
    }
    if (
      !checked &&
      opts.snapshotOnly !== true &&
      opts.allowSideEffects === true &&
      backgroundTriggeredForScope !== scopeKey
    ) {
      backgroundTriggeredForScope = scopeKey;
      void refreshModels().catch((error: unknown) => {
        deps.log?.warn('background antigravity model discovery failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return false;
  };

  const getStateSnapshot = (): AntigravityDiscoveryStateSnapshot => {
    syncScope();
    return {
      checked,
      authenticated,
      ...(tierName ? { tierName } : {}),
      ...(agentVersion ? { agentVersion } : {}),
    };
  };

  const clearState = (): void => {
    checked = false;
    authenticated = false;
    tierName = undefined;
    agentVersion = undefined;
    backgroundTriggeredForScope = null;
    deps.clearModels();
  };

  return {
    loadFromDiskCache,
    refreshModels,
    hasConnection,
    getStateSnapshot,
    clearState,
  };
}
