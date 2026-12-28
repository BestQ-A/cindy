import { createCompanionLiveReadCore } from './companionLiveReadCore.js';
import type { PluginCompanionAdapter } from '../cindy-brain/pluginCompanionSlot.js';
import { COMPANION_LIVE_CHANNEL, COMPANION_LIVE_VERSION } from '@cindy/device-link';
import type {
  PluginCompanion, PluginCompanionFolder, PluginCompanionFolderTreeNode, PluginCompanionHierarchy,
} from '../../shared/pluginCompanions.js';
import {
  botHierarchyItemKey, buildBotFolderTree, flattenFolderOptions, getFolderBreadcrumb, normalizeBotHierarchyConfig,
  resolveBotFolderId, resolveItemFolderId, type BotHierarchyConfigV1, type BotHierarchyFolderTreeNode,
} from '../../shared/botHierarchy.js';
import { readBotHierarchyConfig } from './botHierarchyStore.js';
import { companionHomes } from '../companion-cloud/homes.js';
import type { BotReadIdentity } from '../../shared/botReadStateStorage.js';
import { isSingleBotAvatarGrapheme } from '../../shared/botAvatarValue.js';
import { listBotRemoteResourceSources, mergeHostReadPositions } from '../localDb/ipc/bots.js';
import { rosterBotActivityCandidates } from '../localDb/ipc/botRemoteResourceProvider.js';
import { companionAvatarThumbnail } from '../agent-island/companionIdentity.js';
import {
  collectLocalTaskFlowSnapshot,
  registerCrossDeviceTaskFlowReader,
  type TaskFlowSnapshotRequest,
} from '../localDb/ipc/taskFlow.js';
import {
  mergeTaskFlowSnapshots,
  type TaskFlowEdge,
  type TaskFlowEdgeKind,
  type TaskFlowInternalStep,
  type TaskFlowNode,
  type TaskFlowNodeKind,
  type TaskFlowNodeStatus,
  type TaskFlowSnapshot,
} from '../../shared/taskFlowGraph.js';
import { createCompanionLiveLocalCore } from './companionLiveLocalCore.js';
import {
  companionInteractionDecision, companionInteractionDetail, needsCompanionOwnerConfirmation, type PluginCompanionAllowPrompt,
} from './pluginCompanionInteractionCore.js';
import {
  createPluginCompanionRemote, matchingCompanionRequest, REMOTE_COMPANION_CACHE_MS, REMOTE_COMPANION_READ_TIMEOUT_MS,
  type PluginCompanionRemoteDeps, type RemoteCompanionRequest,
} from './pluginCompanionRemoteCore.js';

export { PLUGIN_COMPANION_HISTORY_MAX } from './companionLiveReadCore.js';
export { companionInteractionKind, PLUGIN_COMPANION_MESSAGE_MAX, PLUGIN_COMPANION_REPLY_MAX } from './companionLiveLocalCore.js';
export {
  companionInteractionDecision, companionInteractionDetail, PLUGIN_COMPANION_CONFIRM_MAX, PLUGIN_COMPANION_PLAN_MAX, type PluginCompanionAllowPrompt,
} from './pluginCompanionInteractionCore.js';
export { REMOTE_COMPANION_CACHE_MS, REMOTE_COMPANION_READ_TIMEOUT_MS, type PluginCompanionRemoteDeps } from './pluginCompanionRemoteCore.js';

const unavailable = (): never => { throw Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' }); };
const notReady = (): never => { throw Object.assign(new Error('HOST_NOT_READY'), { code: 'HOST_NOT_READY' }); };
const invalid = (): never => { throw Object.assign(new Error('INVALID_PARAMS'), { code: 'INVALID_PARAMS' }); };
const busy = (): never => { throw Object.assign(new Error('TASK_BUSY'), { code: 'TASK_BUSY' }); };
const allowInCindy = (): never => { throw Object.assign(new Error('ALLOW_IN_CINDY'), { code: 'ALLOW_IN_CINDY' }); };
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max: number) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : '';

export interface PluginCompanionHostDeps {
  readPosition(identity: BotReadIdentity): Promise<number | undefined | null>;
  pending(sessionId: string): Array<{ request: unknown }>;
  openSession(sessionId: string, deviceId?: string): void;
  flushMessages(): Promise<void>;
  resolve?(requestId: string, decision: Record<string, unknown>): boolean;
  confirmAllow?(prompt: PluginCompanionAllowPrompt): Promise<boolean>;
  remote?: PluginCompanionRemoteDeps;
  /** Optional hierarchy reader override (defaults to owner-scoped main botHierarchyStore). */
  readHierarchy?: () => BotHierarchyConfigV1;
  /** Optional local Task Flow snapshot override (defaults to main SQLite collector). */
  collectLocalTaskFlow?: (opts?: TaskFlowSnapshotRequest) => Promise<TaskFlowSnapshot>;
  /** Whether to register this host as the default cross-device Task Flow reader (default: true). */
  registerTaskFlowReader?: boolean;
  now?: () => number;
}

const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

const VALID_TF_NODE_KINDS = new Set<TaskFlowNodeKind>([
  'companion', 'session', 'subagent', 'orca_worker', 'group_step', 'plan_step',
]);
const VALID_TF_NODE_STATUS = new Set<TaskFlowNodeStatus>([
  'running', 'waiting', 'completed', 'failed', 'paused', 'idle',
]);
const VALID_TF_EDGE_KINDS = new Set<TaskFlowEdgeKind>([
  'created_task', 'delegated', 'forked', 'handoff', 'reported', 'orca_dispatch', 'subagent_spawn', 'blocked_by',
]);
const MAX_REMOTE_TF_NODES = 500;
const MAX_REMOTE_TF_EDGES = 1500;
const MAX_REMOTE_TF_STEPS = 50;

export function parseRemoteTaskFlow(
  value: unknown,
  deviceId: string,
  deviceName: string | null,
): TaskFlowSnapshot | undefined {
  const root = record(value);
  if (!Array.isArray(root.nodes) && !Array.isArray(root.edges)) return undefined;

  const nodes: TaskFlowNode[] = [];
  for (const rawNode of (Array.isArray(root.nodes) ? root.nodes : []).slice(0, MAX_REMOTE_TF_NODES)) {
    const item = record(rawNode);
    const id = text(item.id, 512);
    const title = text(item.title, 256);
    const kind = typeof item.kind === 'string' && VALID_TF_NODE_KINDS.has(item.kind as TaskFlowNodeKind)
      ? (item.kind as TaskFlowNodeKind)
      : null;
    const status = typeof item.status === 'string' && VALID_TF_NODE_STATUS.has(item.status as TaskFlowNodeStatus)
      ? (item.status as TaskFlowNodeStatus)
      : 'idle';
    const createdAtMs = time(item.createdAtMs);
    const updatedAtMs = time(item.updatedAtMs);
    if (!id || !title || !kind || createdAtMs === null || updatedAtMs === null) continue;

    const internalSteps: TaskFlowInternalStep[] = [];
    if (Array.isArray(item.internalSteps)) {
      for (const rawStep of item.internalSteps.slice(0, MAX_REMOTE_TF_STEPS)) {
        const s = record(rawStep);
        const stepId = text(s.stepId, 128);
        const content = text(s.content, 200);
        const sStatus =
          s.status === 'completed' || s.status === 'in_progress' || s.status === 'pending'
            ? s.status
            : 'pending';
        if (!stepId || !content) continue;
        internalSteps.push({
          stepId,
          content,
          status: sStatus,
          ...(Array.isArray(s.blockedBy)
            ? { blockedBy: s.blockedBy.flatMap(b => text(b, 128) ?? []).slice(0, 20) }
            : {}),
          ...(text(s.owner, 64) ? { owner: text(s.owner, 64) } : {}),
          ...(time(s.createdAtMs) !== null ? { createdAtMs: time(s.createdAtMs)! } : {}),
          ...(time(s.startedAtMs) !== null ? { startedAtMs: time(s.startedAtMs)! } : {}),
          ...(time(s.completedAtMs) !== null ? { completedAtMs: time(s.completedAtMs)! } : {}),
          ...(time(s.updatedAtMs) !== null ? { updatedAtMs: time(s.updatedAtMs)! } : {}),
        });
      }
    }

    const stepCounts = record(item.stepCounts);
    const latestActivitySummary =
      typeof item.latestActivitySummary === 'string'
        ? text(item.latestActivitySummary.trim(), 160)
        : '';
    const lastErrorSummary =
      typeof item.lastErrorSummary === 'string'
        ? text(item.lastErrorSummary.trim(), 180)
        : '';
    const queuedInputCount =
      typeof item.queuedInputCount === 'number' &&
      Number.isFinite(item.queuedInputCount) &&
      item.queuedInputCount >= 0
        ? Math.trunc(item.queuedInputCount)
        : undefined;
    nodes.push({
      id,
      kind,
      title,
      ...(text(item.subtitle, 200) ? { subtitle: text(item.subtitle, 200) } : {}),
      status,
      ...(text(item.source, 64) ? { source: text(item.source, 64) } : {}),
      deviceId: text(item.deviceId, 128) ?? deviceId,
      deviceName: text(item.deviceName, 128) ?? deviceName ?? null,
      ...(text(item.botId, 128) ? { botId: text(item.botId, 128) } : {}),
      ...(text(item.botName, 128) ? { botName: text(item.botName, 128) } : {}),
      ...(text(item.botAvatar, 32) ? { botAvatar: text(item.botAvatar, 32) } : {}),
      ...(text(item.folderId, 128) ? { folderId: text(item.folderId, 128) } : {}),
      ...(Array.isArray(item.folderBreadcrumb)
        ? { folderBreadcrumb: item.folderBreadcrumb.flatMap(f => text(f, 80) ?? []).slice(0, 8) }
        : {}),
      ...(text(item.sessionId, 256) ? { sessionId: text(item.sessionId, 256) } : {}),
      ...(text(item.parentNodeId, 512) ? { parentNodeId: text(item.parentNodeId, 512) } : {}),
      ...(typeof item.progressPct === 'number' && Number.isFinite(item.progressPct)
        ? { progressPct: Math.max(0, Math.min(100, item.progressPct)) }
        : {}),
      ...(typeof stepCounts.completed === 'number' && typeof stepCounts.total === 'number'
        ? { stepCounts: { completed: stepCounts.completed, total: stepCounts.total } }
        : {}),
      createdAtMs,
      ...(time(item.startedAtMs) !== null ? { startedAtMs: time(item.startedAtMs)! } : {}),
      ...(time(item.completedAtMs) !== null ? { completedAtMs: time(item.completedAtMs)! } : {}),
      updatedAtMs,
      ...(item.isCrossDevice === true ? { isCrossDevice: true } : {}),
      ...(item.isPlaceholder === true ? { isPlaceholder: true } : {}),
      ...(internalSteps.length > 0 ? { internalSteps } : {}),
      ...(latestActivitySummary ? { latestActivitySummary } : {}),
      ...(lastErrorSummary ? { lastErrorSummary } : {}),
      ...(queuedInputCount !== undefined ? { queuedInputCount } : {}),
    });
  }

  const edges: TaskFlowEdge[] = [];
  for (const rawEdge of (Array.isArray(root.edges) ? root.edges : []).slice(0, MAX_REMOTE_TF_EDGES)) {
    const item = record(rawEdge);
    const id = text(item.id, 512);
    const from = text(item.from, 512);
    const to = text(item.to, 512);
    const kind = typeof item.kind === 'string' && VALID_TF_EDGE_KINDS.has(item.kind as TaskFlowEdgeKind)
      ? (item.kind as TaskFlowEdgeKind)
      : null;
    if (!id || !from || !to || !kind) continue;
    edges.push({
      id,
      from,
      to,
      kind,
      ...(text(item.label, 80) ? { label: text(item.label, 80) } : {}),
      ...(time(item.timestampMs) !== null ? { timestampMs: time(item.timestampMs)! } : {}),
      ...(typeof item.count === 'number' && Number.isFinite(item.count) ? { count: item.count } : {}),
      ...(item.isCrossDevice === true ? { isCrossDevice: true } : {}),
    });
  }

  return {
    nodes,
    edges,
    selfDeviceId: text(root.selfDeviceId, 128) ?? deviceId,
    selfDeviceName: text(root.selfDeviceName, 128) ?? deviceName,
    observedAt: time(root.observedAt) ?? Date.now(),
    hiddenScheduledCount:
      typeof root.hiddenScheduledCount === 'number' && Number.isFinite(root.hiddenScheduledCount)
        ? Math.max(0, Math.trunc(root.hiddenScheduledCount))
        : 0,
  };
}

function companionIdFromHierarchyKey(key: string): string | null {
  if (key.startsWith('bot:')) return key.slice(4) || null;
  if (key.startsWith('remote-bot:')) {
    const rest = key.slice('remote-bot:'.length);
    const sep = rest.indexOf(':');
    return sep >= 0 ? rest.slice(sep + 1) || null : null;
  }
  return null;
}

function hasHierarchyEntries(config: BotHierarchyConfigV1): boolean {
  return (
    Object.keys(config.folders).length > 0 ||
    Object.keys(config.assignments).length > 0 ||
    config.rootOrder.length > 0
  );
}

function resolveCompanionAssignment(
  config: BotHierarchyConfigV1,
  companionId: string,
  deviceId?: string | null,
  selfDeviceId?: string | null,
): { folderId: string | null; order?: number } {
  const did = typeof deviceId === 'string' ? deviceId.trim() : '';
  const selfDid = !did && typeof selfDeviceId === 'string' ? selfDeviceId.trim() : '';
  const canonicalKey = botHierarchyItemKey(companionId);
  const hasCanonical = Boolean(
    canonicalKey && Object.prototype.hasOwnProperty.call(config.assignments, canonicalKey),
  );
  const canonicalAssignment = hasCanonical ? config.assignments[canonicalKey] : undefined;

  if (did) {
    const remoteKey = botHierarchyItemKey(companionId, did);
    const folderId = resolveBotFolderId(config, companionId, did);

    if (folderId) {
      const hasRemote = Boolean(
        remoteKey && Object.prototype.hasOwnProperty.call(config.assignments, remoteKey),
      );
      const remoteAssignment = hasRemote ? config.assignments[remoteKey] : undefined;
      const matchingRemote = remoteAssignment?.folderId === folderId ? remoteAssignment : undefined;
      const matchingCanonical =
        canonicalAssignment?.folderId === folderId ? canonicalAssignment : undefined;
      const assignment =
        matchingRemote && matchingCanonical
          ? matchingCanonical.updatedAt >= matchingRemote.updatedAt
            ? matchingCanonical
            : matchingRemote
          : matchingCanonical ?? matchingRemote;
      return { folderId, ...(assignment ? { order: assignment.order } : {}) };
    }

    const rootIdx = config.rootOrder.findIndex(
      key => (remoteKey && key === remoteKey) || key === canonicalKey,
    );
    if (rootIdx >= 0) {
      return { folderId: null, order: rootIdx };
    }
    const explicitNull =
      (remoteKey && config.assignments[remoteKey]?.folderId === null
        ? config.assignments[remoteKey]
        : undefined) ??
      (canonicalAssignment?.folderId === null ? canonicalAssignment : undefined);
    if (explicitNull) {
      return { folderId: null, order: explicitNull.order };
    }
    return { folderId: null };
  }

  // Local companion: resolve canonical `bot:<id>`, falling back to `remote-bot:<selfDeviceId>:<id>`
  // when canonical is absent or older than a device-scoped record synced from a peer computer.
  const selfRemoteKey = selfDid ? botHierarchyItemKey(companionId, selfDid) : '';
  const hasSelfRemote = Boolean(
    selfRemoteKey && Object.prototype.hasOwnProperty.call(config.assignments, selfRemoteKey),
  );
  const selfRemoteAssignment = hasSelfRemote ? config.assignments[selfRemoteKey] : undefined;
  const useSelfRemote =
    hasSelfRemote &&
    (!hasCanonical ||
      (selfRemoteAssignment?.updatedAt ?? 0) > (canonicalAssignment?.updatedAt ?? 0));
  const resolvedKey = useSelfRemote ? selfRemoteKey : canonicalKey;
  const folderId = resolvedKey ? resolveItemFolderId(config, resolvedKey) : null;

  if (folderId) {
    const assignment = resolvedKey ? config.assignments[resolvedKey] : undefined;
    return { folderId, ...(assignment ? { order: assignment.order } : {}) };
  }

  const rootIdx = config.rootOrder.findIndex(
    key => key === canonicalKey || (selfRemoteKey && key === selfRemoteKey),
  );
  if (rootIdx >= 0) {
    return { folderId: null, order: rootIdx };
  }
  const explicitNull = useSelfRemote
    ? (selfRemoteAssignment?.folderId === null ? selfRemoteAssignment : undefined)
    : (canonicalAssignment?.folderId === null ? canonicalAssignment : undefined);
  if (explicitNull) {
    return { folderId: null, order: explicitNull.order };
  }
  return { folderId: null };
}

function applyHierarchyToCompanion(
  companion: PluginCompanion,
  config: BotHierarchyConfigV1,
  deviceId?: string | null,
  selfDeviceId?: string | null,
): PluginCompanion {
  if (!hasHierarchyEntries(config)) return companion;
  const { folderId, order } = resolveCompanionAssignment(config, companion.id, deviceId, selfDeviceId);
  if (folderId) {
    const groupPath = getFolderBreadcrumb(config, folderId).map(folder => folder.name);
    return {
      ...companion,
      groupId: folderId,
      groupPath,
      ...(order !== undefined ? { groupOrder: order } : {}),
    };
  }
  if (order !== undefined) {
    return { ...companion, groupId: null, groupPath: [], groupOrder: order };
  }
  if (Object.keys(config.folders).length > 0) {
    return { ...companion, groupId: null, groupPath: [] };
  }
  return companion;
}

function buildPluginCompanionHierarchy(config: BotHierarchyConfigV1): PluginCompanionHierarchy {
  const normalized = normalizeBotHierarchyConfig(config);
  const folders: PluginCompanionFolder[] = flattenFolderOptions(normalized).map(opt => ({
    id: opt.id,
    name: opt.name,
    parentId: opt.parentId,
    depth: opt.depth,
    order: opt.order,
    path: opt.path,
  }));
  const mapTreeNode = (node: BotHierarchyFolderTreeNode): PluginCompanionFolderTreeNode => ({
    id: node.folder.id,
    name: node.folder.name,
    parentId: node.folder.parentId,
    depth: node.depth,
    order: node.folder.order,
    path: node.path,
    children: node.children.map(mapTreeNode),
  });
  const tree = buildBotFolderTree(normalized).map(mapTreeNode);
  const rootOrder: string[] = [];
  const seen = new Set<string>();
  for (const key of normalized.rootOrder) {
    const companionId = companionIdFromHierarchyKey(key);
    if (companionId && !seen.has(companionId)) {
      seen.add(companionId);
      rootOrder.push(companionId);
    }
  }
  return {
    folders,
    tree,
    rootOrder,
    ...(normalized.updatedAt > 0 ? { updatedAt: normalized.updatedAt } : {}),
  };
}

export function createPluginCompanionHost(deps: PluginCompanionHostDeps) {
  const now = deps.now ?? Date.now;
  const { localSources, localView, localReply, localHistory } = createCompanionLiveLocalCore({
    listSources: () => listBotRemoteResourceSources(),
    candidates: sources => rosterBotActivityCandidates(sources),
    pending: sessionId => deps.pending(sessionId),
    flushMessages: () => deps.flushMessages(),
  });
  const remote = createPluginCompanionRemote({
    ...(deps.remote ? { remote: deps.remote } : {}),
    readPosition: identity => deps.readPosition(identity),
    ...(deps.now ? { now: deps.now } : {}),
  });
  const taskFlowCache = new Map<string, { at: number; snapshot: Promise<TaskFlowSnapshot | undefined> }>();
  const readRemoteTaskFlow = (
    deviceId: string,
    deviceName: string,
    taskFlowOpts?: TaskFlowSnapshotRequest,
  ): Promise<TaskFlowSnapshot | undefined> => {
    const normalizedLimit =
      typeof taskFlowOpts?.limitSessions === 'number' && Number.isFinite(taskFlowOpts.limitSessions)
        ? Math.max(10, Math.min(500, Math.trunc(taskFlowOpts.limitSessions)))
        : undefined;
    const hasCustomTaskFlowOpts =
      taskFlowOpts?.includeScheduled === true || normalizedLimit !== undefined;
    const cacheKey = hasCustomTaskFlowOpts
      ? `${deviceId}:tf:${taskFlowOpts?.includeScheduled === true ? '1' : '0'}:${normalizedLimit ?? ''}`
      : deviceId;
    const cached = taskFlowCache.get(cacheKey);
    if (cached && now() - cached.at < REMOTE_COMPANION_CACHE_MS) return cached.snapshot;
    const fetchSnapshot = async (): Promise<TaskFlowSnapshot | undefined> => {
      const remoteDeps = deps.remote;
      if (!remoteDeps) return undefined;
      const listRequest: Record<string, unknown> = { version: COMPANION_LIVE_VERSION, kind: 'list' };
      if (taskFlowOpts?.includeScheduled === true) listRequest.includeScheduled = true;
      if (normalizedLimit !== undefined) listRequest.limitSessions = normalizedLimit;
      const value = record(await remoteDeps.invoke(deviceId, COMPANION_LIVE_CHANNEL, [listRequest]));
      return parseRemoteTaskFlow(value.taskFlow, deviceId, deviceName);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const snapshot = Promise.race([
      fetchSnapshot(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), REMOTE_COMPANION_READ_TIMEOUT_MS); }),
    ]).catch(() => undefined).finally(() => clearTimeout(timer));
    taskFlowCache.set(cacheKey, { at: now(), snapshot });
    return snapshot;
  };

  const isLocal = async (companionId: string, guard: () => void) =>
    (await localSources(guard)).some(source => source.id === companionId);

  interface FoundRequest { requestId: string; request: unknown; companion: string; device?: RemoteCompanionRequest['device'] }

  const localRequest = async (companionId: string, ref: string, guard: () => void): Promise<FoundRequest> => {
    const view = await localView(guard);
    const owner = view.companions.find(item => item.id === companionId);
    const sessionId = view.sessions[ref];
    if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
    const request = matchingCompanionRequest(sessionId, ref, deps.pending(sessionId)) ?? unavailable();
    return { requestId: text(record(request).requestId, 512), request, companion: owner.name };
  };

  const findRequest = async (companionId: string, ref: string, guard: () => void): Promise<FoundRequest> =>
    await isLocal(companionId, guard) ? localRequest(companionId, ref, guard) : remote.request(companionId, ref, guard);

  let confirming = false;

  const readConfig = () => normalizeBotHierarchyConfig((deps.readHierarchy ?? readBotHierarchyConfig)());
  const readLocalTaskFlow = (opts?: TaskFlowSnapshotRequest) =>
    deps.collectLocalTaskFlow
      ? deps.collectLocalTaskFlow(opts)
      : collectLocalTaskFlowSnapshot(opts, {
          nowMs: now,
          readHierarchy: readConfig,
        });

  const mergeWithRemoteTaskFlows = async (
    local: TaskFlowSnapshot,
    guard?: () => void,
    opts?: TaskFlowSnapshotRequest,
  ): Promise<TaskFlowSnapshot> => {
    const view = companionHomes.snapshot();
    const devices = deps.remote ? await deps.remote.devices().catch(() => null) : null;
    guard?.();
    const deviceById = new Map((devices ?? []).map(d => [d.deviceId, d]));
    const peerIds = new Set<string>();
    if (view.enabled) {
      for (const actor of view.actors) {
        if (actor.homeDeviceId && actor.homeDeviceId !== view.selfDeviceId) {
          peerIds.add(actor.homeDeviceId);
        }
      }
    }
    for (const dev of devices ?? []) {
      if (dev.deviceId !== view.selfDeviceId && dev.online && dev.reachable) {
        peerIds.add(dev.deviceId);
      }
    }
    if (peerIds.size === 0) return local;

    const remoteSnapshots = (
      await Promise.all(
        [...peerIds].map(async (deviceId) => {
          const dev = deviceById.get(deviceId);
          if (!dev?.online || !dev.reachable) return null;
          const snapshot = await readRemoteTaskFlow(deviceId, dev.name, opts);
          return snapshot
            ? { deviceId, deviceName: dev.name, snapshot }
            : null;
        }),
      )
    ).filter((item): item is { deviceId: string; deviceName: string; snapshot: TaskFlowSnapshot } => item !== null);
    guard?.();
    return remoteSnapshots.length > 0
      ? mergeTaskFlowSnapshots(local, remoteSnapshots)
      : local;
  };

  if (deps.registerTaskFlowReader !== false) {
    registerCrossDeviceTaskFlowReader((local, opts) =>
      mergeWithRemoteTaskFlows(local, undefined, opts),
    );
  }

  const adapter: PluginCompanionAdapter = {
    async list(guard) {
      const local = await localView(guard);
      const selfDeviceId = companionHomes.snapshot().selfDeviceId;
      const homes = await remote.homes(new Set(local.companions.map(companion => companion.id)), guard);
      guard();
      const config = readConfig();
      const localPositions = await Promise.all(local.companions.map(({ id }) => deps.readPosition({ kind: 'bot', id })));
      guard();
      const localReadAt = mergeHostReadPositions(new Map(local.companions.flatMap(({ id }, index) => {
        const readAt = localPositions[index];
        return readAt == null ? [] : [[id, readAt] as const];
      })));
      const localCompanions = local.companions.map((companion, index) => {
        const readAt = localReadAt.get(companion.id);
        // The same visible reply filters serve lastReplyAt and the sidebar's unread count.
        const withUnread = localPositions[index] === null ? companion : {
          ...companion, unread: readAt !== undefined && (companion.lastReplyAt ?? 0) > readAt,
        };
        return applyHierarchyToCompanion(withUnread, config, null, selfDeviceId);
      });
      const remoteDeviceByCompanion = new Map(
        homes.flatMap(({ deviceId, actors }) => actors.map(actor => [actor.id, deviceId] as const)),
      );
      const remoteCompanions = (await remote.companions(homes)).map(companion =>
        applyHierarchyToCompanion(companion, config, remoteDeviceByCompanion.get(companion.id) ?? null),
      );
      guard();
      return [...localCompanions, ...remoteCompanions];
    },

    async hierarchy(guard) {
      guard();
      return buildPluginCompanionHierarchy(readConfig());
    },

    async taskFlow(guard) {
      const local = await readLocalTaskFlow();
      guard();
      return mergeWithRemoteTaskFlows(local, guard);
    },

    async avatar(companionId, guard) {
      const local = (await localSources(guard)).find(source => source.id === companionId);
      const actor = local ? null : remote.actor(companionId);
      if (!local && !actor) return unavailable();
      const avatar = (local?.avatar ?? actor?.avatar ?? '').trim();
      const name = local?.name ?? actor?.name ?? '';
      const fallback = isSingleBotAvatarGrapheme(avatar) ? avatar : Array.from(name.trim())[0] ?? '?';
      const jpeg = avatar && !isSingleBotAvatarGrapheme(avatar) ? await companionAvatarThumbnail(avatar, actor?.homeDeviceId ?? null) : undefined;
      guard();
      return { src: jpeg ? `data:image/jpeg;base64,${jpeg}` : null, fallback };
    },

    async reply(companionId, guard) {
      if (await isLocal(companionId, guard)) return localReply(companionId, guard);
      return remote.reply(companionId, guard);
    },

    async open(companionId, ref, guard) {
      if (await isLocal(companionId, guard)) {
        const view = await localView(guard);
        if (ref !== undefined) {
          const sessionId = view.sessions[ref];
          const owner = view.companions.find(item => item.id === companionId);
          if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
          deps.openSession(sessionId);
          return;
        }
        deps.openSession(view.conversations[companionId] ?? unavailable());
        return;
      }
      const target = await remote.openTarget(companionId, ref, guard);
      deps.openSession(target.sessionId, target.deviceId);
    },

    async history(companionId, limit, guard) {
      if (await isLocal(companionId, guard)) return localHistory(companionId, limit, guard);
      return remote.history(companionId, limit, guard);
    },

    async interaction(companionId, ref, guard) {
      const found = await findRequest(companionId, ref, guard);
      return companionInteractionDetail(found.request, ref);
    },

    async answer(companionId, ref, answer, ctx) {
      const found = await findRequest(companionId, ref, ctx.guard);
      const decision = companionInteractionDecision(found.request, answer);
      if (needsCompanionOwnerConfirmation(answer)) {
        const confirmAllow = deps.confirmAllow ?? notReady();
        const detail = companionInteractionDetail(found.request, ref) as PluginCompanionAllowPrompt['detail'];
        if (!detail.allowHere) return allowInCindy();
        if (confirming) return busy();
        confirming = true;
        const shown = JSON.stringify(found.request);
        let allowed: boolean;
        try {
          allowed = await confirmAllow({ ghostId: ctx.ghostId, companion: found.companion, detail });
        } finally {
          confirming = false;
        }
        ctx.guard();
        if (!allowed) return { answered: false };
        const again = await findRequest(companionId, ref, ctx.guard);
        if (again.requestId !== found.requestId || JSON.stringify(again.request) !== shown) return unavailable();
      }
      if (!found.device) {
        if (!(deps.resolve ?? notReady())(found.requestId, decision)) return unavailable();
        return { answered: true };
      }
      await remote.resolve({ ...found, device: found.device }, decision, ctx.guard);
      return { answered: true };
    },
  };

  const baseServeRemote = createCompanionLiveReadCore({ localView, localReply, localHistory, invalid });

  return {
    ...adapter,
    async serveRemote(raw: unknown, guard = () => {}) {
      const request = record(raw);
      if (request.version === COMPANION_LIVE_VERSION && request.kind === 'list') {
        const base = await baseServeRemote(raw, guard);
        const taskFlowOpts: TaskFlowSnapshotRequest = {
          ...(request.includeScheduled === true ? { includeScheduled: true } : {}),
          ...(typeof request.limitSessions === 'number' && Number.isFinite(request.limitSessions)
            ? { limitSessions: Math.max(10, Math.min(500, Math.trunc(request.limitSessions))) }
            : {}),
        };
        const taskFlow = await readLocalTaskFlow(
          Object.keys(taskFlowOpts).length > 0 ? taskFlowOpts : undefined,
        ).catch(() => undefined);
        guard();
        return { ...base, ...(taskFlow ? { taskFlow } : {}) };
      }
      return baseServeRemote(raw, guard);
    },
  };
}

export type PluginCompanionHost = ReturnType<typeof createPluginCompanionHost>;
