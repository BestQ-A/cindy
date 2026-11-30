/**
 * Google Antigravity (`agy acp`) desktop host integration.
 *
 * Wraps the Electron-free core in `antigravityHostCore.ts` with Desktop owner-scoped
 * disk caching, `active-catalog.ts` publication, honest `AuthAdapter`, and
 * `buildAntigravityAgent()` factory for `maker-host/index.ts`.
 */

import { app } from 'electron';

import {
  AntigravityAgent,
  discoverAntigravityAcpModels,
  type AgentDeps,
  type AgentRuntimeConfig,
  type AuthAdapter,
  type AuthState,
} from '@cindy/maker-core';

import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { inputHandoffTaskShellEnv } from '../input-handoff/askpass/index.js';
import { createLogger } from '../logger.js';
import { getPiExtraSpawnConfig } from '../mcp-integrations/piEnvironment.desktop.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { getDesktopMcpToolApprovalPolicy } from './mcp-tool-approval-policy.js';
import {
  clearAntigravityDiscoveredModels,
  getActiveCatalog,
  setDiscoveredAntigravityModels,
} from './active-catalog.js';
import {
  createAntigravityDiscoveryController,
  resolveAntigravityBinaryPath,
  type AntigravityConnectionReadOptions,
} from './antigravityHostCore.js';
import { resolveModelContextProviderId } from './catalog-to-descriptors.js';
import { createAntigravityModelResolvers } from './engineModelResolvers.js';
import { readMemorySettings } from './memory-settings-store.js';
import { toolchainThreadCapEnv } from './toolchain-thread-cap.js';

export {
  createAntigravityDiscoveryController,
  mapAntigravityDiscoveredModelsToCatalog,
  parseAntigravityModelsDiskCache,
  resolveAntigravityBinaryPath,
  type AntigravityConnectionReadOptions,
  type AntigravityDiscoveryController,
  type AntigravityDiscoveryControllerDeps,
  type AntigravityDiscoveryStateSnapshot,
  type AntigravityModelsDiskCache,
  type ResolveAntigravityBinaryOptions,
} from './antigravityHostCore.js';

const log = createLogger('antigravity-host');

let connectionChangedListener: (() => void) | null = null;

export function setAntigravityConnectionChangedListener(listener: (() => void) | null): void {
  connectionChangedListener = listener;
}

const discoveryController = createAntigravityDiscoveryController({
  cacheFilePath: () => ownerScopedUserDataPath('antigravity-models-cache.json'),
  getScopeKey: activeOwnerScopeKey,
  resolveBinaryPath: () => resolveAntigravityBinaryPath(),
  discover: ({ binaryPath }) =>
    discoverAntigravityAcpModels({
      binaryPath,
      clientVersion: app.getVersion(),
      logger: desktopMakerLogger.child('antigravity-host'),
    }),
  applyModels: setDiscoveredAntigravityModels,
  clearModels: clearAntigravityDiscoveredModels,
  onConnectionChanged: () => {
    try {
      connectionChangedListener?.();
    } catch (error) {
      log.warn('antigravity connection change listener failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
  log,
});

/** Load cached Antigravity models & authentication status from the current owner's disk cache. */
export function loadAntigravityModelsFromDiskCache(): Promise<boolean> {
  return discoveryController.loadFromDiskCache();
}

/** Single-flight ACP discovery of Antigravity models; persists to disk cache and updates catalog. */
export function refreshAntigravityModels(): Promise<boolean> {
  return discoveryController.refreshModels();
}

/**
 * Non-blocking connection state reader for `provider-service.ts`.
 * Returns true when `agy` is installed AND cached state indicates authenticated.
 * Triggers at most ONE background refresh per owner when `allowSideEffects === true`
 * and state has not yet been checked.
 */
export function hasAntigravityConnection(opts: AntigravityConnectionReadOptions): boolean {
  return discoveryController.hasConnection(opts);
}

/** Clear in-memory Antigravity auth/model state (called on owner/secrets clear). */
export function clearAntigravityHostState(): void {
  discoveryController.clearState();
}

/**
 * Honest Antigravity AuthAdapter — never extracts or modifies external OAuth tokens.
 * `agy acp` uses its own native Google Antigravity sign-in.
 */
export const desktopAntigravityAuthAdapter: AuthAdapter = {
  async getState(): Promise<AuthState> {
    const binaryPath = resolveAntigravityBinaryPath();
    if (!binaryPath) {
      return { authenticated: false, authSource: 'oauth', errorReason: 'binary_missing' };
    }
    let snapshot = discoveryController.getStateSnapshot();
    if (!snapshot.checked) {
      await discoveryController.refreshModels();
      snapshot = discoveryController.getStateSnapshot();
    }
    return {
      authenticated: snapshot.authenticated,
      authSource: 'oauth',
      ...(snapshot.tierName ? { identity: snapshot.tierName } : {}),
      ...(!snapshot.authenticated ? { errorReason: 'not_logged_in' } : {}),
    };
  },

  async triggerLogin(): Promise<AuthState> {
    const binaryPath = resolveAntigravityBinaryPath();
    if (!binaryPath) {
      return { authenticated: false, authSource: 'oauth', errorReason: 'binary_missing' };
    }
    const authenticated = await discoveryController.refreshModels();
    const snapshot = discoveryController.getStateSnapshot();
    return {
      authenticated,
      authSource: 'oauth',
      ...(snapshot.tierName ? { identity: snapshot.tierName } : {}),
      ...(!authenticated ? { errorReason: 'not_logged_in' } : {}),
    };
  },

  async logout(): Promise<void> {
    clearAntigravityHostState();
  },

  async getAuthEnv(): Promise<Record<string, string>> {
    return {};
  },
};

export interface BuildAntigravityAgentOptions {
  logger: AgentDeps['logger'];
  capabilityAdditions?: AgentDeps['capabilityAdditions'];
  mcpProviders?: AgentDeps['mcpProviders'];
  makerMemory?: AgentDeps['makerMemory'];
  getGhostRosterPrompt?: AgentDeps['getGhostRosterPrompt'];
  turnChangeCapture?: AgentDeps['turnChangeCapture'];
  registerLocalAgentProcess?: AgentDeps['registerLocalAgentProcess'];
  reviewAutoPermissionAction?: AgentDeps['reviewAutoPermissionAction'];
}

/**
 * Construct an `AntigravityAgent` if `agy` is installed on disk; returns `null` otherwise.
 * Never spawns `agy` during construction.
 */
export function buildAntigravityAgent(opts: BuildAntigravityAgentOptions): AntigravityAgent | null {
  const initialBinaryPath = resolveAntigravityBinaryPath();
  if (!initialBinaryPath) {
    return null;
  }

  const runtimeConfig: AgentRuntimeConfig = {
    behaviorFlags: (ctx) => (ctx.spawnMode === 'remote' ? {} : toolchainThreadCapEnv()),
    taskShellEnv: inputHandoffTaskShellEnv,
    userDataPath: app.getPath('userData'),
    get makerMemoryEnabled() {
      return readMemorySettings().maker;
    },
  };

  const modelResolvers = createAntigravityModelResolvers({
    getCatalog: getActiveCatalog,
    resolveContextProviderId: resolveModelContextProviderId,
  });

  const deps: AgentDeps = {
    auth: desktopAntigravityAuthAdapter,
    runtimeConfig,
    get binaryPath(): string {
      return resolveAntigravityBinaryPath() ?? initialBinaryPath;
    },
    logger: opts.logger,
    ...modelResolvers,
    preparePiExtraSpawnConfig: (providers, ctx) => getPiExtraSpawnConfig(providers, opts.logger, ctx),
    getMcpToolApprovalPolicy: getDesktopMcpToolApprovalPolicy,
    ...(opts.capabilityAdditions ? { capabilityAdditions: opts.capabilityAdditions } : {}),
    ...(opts.mcpProviders ? { mcpProviders: opts.mcpProviders } : {}),
    ...(opts.makerMemory ? { makerMemory: opts.makerMemory } : {}),
    ...(opts.getGhostRosterPrompt ? { getGhostRosterPrompt: opts.getGhostRosterPrompt } : {}),
    ...(opts.turnChangeCapture ? { turnChangeCapture: opts.turnChangeCapture } : {}),
    ...(opts.registerLocalAgentProcess
      ? { registerLocalAgentProcess: opts.registerLocalAgentProcess }
      : {}),
    ...(opts.reviewAutoPermissionAction
      ? { reviewAutoPermissionAction: opts.reviewAutoPermissionAction }
      : {}),
  };

  return new AntigravityAgent(deps);
}
