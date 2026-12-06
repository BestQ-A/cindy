import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { COMPANION_LIVE_CHANNEL, COMPANION_LIVE_VERSION, REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';
import { resolveTeammateStatus, TEAMMATE_STATUS_ORDER, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import { answerKey, describePermissionAction, encodeMultiSelectAnswer, normalizeAskQuestions } from '@cindy/maker-shared/interaction';
import type { PluginCompanionAdapter } from '../cindy-brain/pluginCompanionSlot.js';
import type {
  PluginCompanion, PluginCompanionAnswer, PluginCompanionFolder, PluginCompanionFolderTreeNode, PluginCompanionHierarchy,
  PluginCompanionHistory, PluginCompanionInteraction, PluginCompanionInteractionDetail, PluginCompanionInteractionKind,
  PluginCompanionMessage, PluginCompanionReply,
} from '../../shared/pluginCompanions.js';
import {
  botHierarchyItemKey, buildBotFolderTree, flattenFolderOptions, getFolderBreadcrumb, normalizeBotHierarchyConfig,
  resolveBotFolderId, resolveItemFolderId, type BotHierarchyConfigV1, type BotHierarchyFolderTreeNode,
} from '../../shared/botHierarchy.js';
import { readBotHierarchyConfig } from './botHierarchyStore.js';
import type { BotReadIdentity } from '../../shared/botReadStateStorage.js';
import { OWNER_ONLY_HOST_CONFIRMATION_TOOL_NAMES } from '../agent-app-update/constants.js';
import { isSingleBotAvatarGrapheme } from '../../shared/botAvatarValue.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { listBotRemoteResourceSources, mergeHostReadPositions, type BotRemoteResourceSource } from '../localDb/ipc/bots.js';
import { visibleBotRemoteResourceSources } from '../localDb/ipc/botRemoteResourceProjection.js';
import { rosterBotActivityCandidates } from '../localDb/ipc/botRemoteResourceProvider.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { readLatestMirrorRows, readMirrorRowsBefore } from '../companion-cloud/host.js';
import { mirrorMessageText, type CompanionMirrorRow } from '../companion-cloud/mirror.js';
import { companionAvatarThumbnail } from '../agent-island/companionIdentity.js';
import { summarizeInteraction } from '../mcp-integrations/taskPhase.js';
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

/** Longest reply text handed to a plugin; longer replies are cut and marked truncated. */
export const PLUGIN_COMPANION_REPLY_MAX = 8000;
/** Most messages `history` returns, and the longest text of one of them. */
export const PLUGIN_COMPANION_HISTORY_MAX = 50;
export const PLUGIN_COMPANION_MESSAGE_MAX = 2000;
/** Conversation rows read per page while walking back past what the chat hides (tool steps, progress notes, sub-agents). */
const MIRROR_PAGE_ROWS = 100;
/** Plugins re-list on every change notice; one read per home computer serves them all for this long. */
export const REMOTE_COMPANION_CACHE_MS = 800;
/** A home computer that does not answer in time is shown as unreachable rather than holding the list. */
export const REMOTE_COMPANION_READ_TIMEOUT_MS = 4000;
const MAX_REMOTE_COMPANIONS = 200;
const MAX_TEXT = 200;
/** Longest plan body handed to a plugin; the rest stays in the conversation. */
export const PLUGIN_COMPANION_PLAN_MAX = 20000;
const PREVIEW_MAX = 4000;
/** The most text Cindy's own allow dialog shows whole; a longer plan or command is allowed in Cindy itself. */
export const PLUGIN_COMPANION_CONFIRM_MAX = 1200;
/** Tool arguments are summarized whole up to this length (maker-shared describePermissionAction cuts longer ones). */
const WHOLE_ARGUMENTS_MAX = 500;
const RESOLVE_INTERACTION_CHANNEL = 'maker:resolve-interaction';
const PENDING_INTERACTIONS_CHANNEL = 'maker:get-pending-interactions';
/** Requests only the owner settles in Cindy itself, even though they ride the generic permission card. */
const OWNER_ONLY_TOOLS: ReadonlySet<string> = new Set([...OWNER_ONLY_HOST_CONFIRMATION_TOOL_NAMES, 'ghost_contribution_submit', 'ghost_cancel_plugin_review']);

const unavailable = (): never => { throw Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' }); };
const notReady = (): never => { throw Object.assign(new Error('HOST_NOT_READY'), { code: 'HOST_NOT_READY' }); };
const invalid = (): never => { throw Object.assign(new Error('INVALID_PARAMS'), { code: 'INVALID_PARAMS' }); };
const busy = (): never => { throw Object.assign(new Error('TASK_BUSY'), { code: 'TASK_BUSY' }); };
const allowInCindy = (): never => { throw Object.assign(new Error('ALLOW_IN_CINDY'), { code: 'ALLOW_IN_CINDY' }); };
const hash = (...parts: string[]) => createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 32);
/** Opaque and stable for one pending request of one task; never the host's own request id. */
const interactionRef = (sessionId: string, requestId: string) => hash(sessionId, requestId);
const errorCode = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? /^\[([A-Z_]+)\]/.exec(error.message)?.[1] ?? '' : '';
};
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max = MAX_TEXT) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : '';
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const STATUSES: ReadonlySet<string> = new Set(TEAMMATE_STATUS_ORDER);
const KINDS: ReadonlySet<string> = new Set<PluginCompanionInteractionKind>(['question', 'permission', 'plan', 'other']);

/** What a pending request asks of the owner, as far as a plugin may handle it. */
export function companionInteractionKind(raw: unknown): PluginCompanionInteractionKind {
  const request = record(raw);
  if (request.kind === 'ask_user_question') return normalizeAskQuestions(request.questions).length ? 'question' : 'other';
  if (request.kind === 'plan_review') return typeof request.plan === 'string' ? 'plan' : 'other';
  if (request.kind !== 'permission') return 'other';
  // Cindy's own confirmations (plugin install, app update, task actions…) ride this card; they stay in Cindy.
  if (record(request.metadata).hostOwnedConfirmation !== undefined) return 'other';
  const tool = typeof request.toolName === 'string' ? request.toolName : '';
  return !tool || OWNER_ONLY_TOOLS.has(tool) || OWNER_ONLY_TOOLS.has(tool.split('__').pop() ?? '') ? 'other' : 'permission';
}

/**
 * Whether the summary of a permission shows all of what allowing it lets the companion do, so that Cindy's own
 * dialog can show the owner everything before a plugin's answer allows it: the whole command with its working
 * directory, or the paths and query read. A file write shows where, not what is written; a browser step, plugin or
 * tool call is shown whole only when its arguments are short enough not to be cut (the longest summary of them is
 * the indented JSON of the whole input). Anything else is allowed in Cindy itself.
 */
function permissionShownWhole(action: string, input: unknown): boolean {
  if (action === 'command' || action === 'file-read') return true;
  if (action !== 'browser' && action !== 'plugin' && action !== 'mcp' && action !== 'tool') return false;
  if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) return false;
  return (JSON.stringify(input ?? {}, null, 2) ?? '').length <= WHOLE_ARGUMENTS_MAX;
}

/** One pending request the way its conversation card shows it. */
export function companionInteractionDetail(raw: unknown, ref: string): PluginCompanionInteractionDetail {
  const request = record(raw);
  const kind = companionInteractionKind(raw);
  if (kind === 'question') {
    return {
      ref, kind,
      questions: normalizeAskQuestions(request.questions).slice(0, 20).map(question => ({
        question: text(question.question, 2000),
        header: question.header ? text(question.header) : null,
        options: (question.options ?? []).slice(0, 20).map(option => ({ label: text(option.label, 400), description: option.description ? text(option.description, 1000) : null })),
        multiSelect: question.multiSelect === true,
      })),
    };
  }
  if (kind === 'permission') {
    const toolName = text(request.toolName, 400);
    const action = describePermissionAction(toolName, record(request.input));
    return {
      ref, kind, action: action.kind === 'mcp' ? 'tool' : action.kind, tool: text(request.displayName, 400) || text(request.title, 400) || toolName,
      subject: action.subject ? text(action.subject, 400) : null, preview: text(action.preview, PREVIEW_MAX),
      allowHere: permissionShownWhole(action.kind, request.input) && Array.from(action.preview).length <= PLUGIN_COMPANION_CONFIRM_MAX,
    };
  }
  if (kind === 'plan') {
    const chars = Array.from(String(request.plan));
    return {
      ref, kind, plan: chars.slice(0, PLUGIN_COMPANION_PLAN_MAX).join(''), truncated: chars.length > PLUGIN_COMPANION_PLAN_MAX,
      allowHere: chars.length <= PLUGIN_COMPANION_CONFIRM_MAX,
    };
  }
  return { ref, kind, title: summarizeInteraction(raw)?.summary ?? null };
}

/** The decision Cindy's own card would send for this answer; INVALID_PARAMS when it does not fit the request. */
export function companionInteractionDecision(raw: unknown, answer: PluginCompanionAnswer): Record<string, unknown> {
  const request = record(raw);
  const kind = companionInteractionKind(raw);
  if (answer.kind !== kind) return invalid();
  if (answer.kind === 'permission') return { kind: 'permission', behavior: answer.decision };
  if (answer.kind === 'plan') {
    const feedback = answer.decision === 'deny' ? answer.feedback?.trim() : undefined;
    return { kind: 'plan_review', behavior: answer.decision, ...(feedback ? { reason: feedback } : {}) };
  }
  const questions = normalizeAskQuestions(request.questions);
  if (answer.answers.length !== questions.length) return invalid();
  const answers: Record<string, string> = {};
  questions.forEach((question, index) => {
    const { choices, text: own = '' } = answer.answers[index]!;
    const labels = new Set((question.options ?? []).map(option => option.label));
    if (choices.some(choice => !labels.has(choice)) || (!question.multiSelect && choices.length > 1)) invalid();
    const value = question.multiSelect ? encodeMultiSelectAnswer(question.options ?? [], new Set(choices), own) : own.trim() || choices[0] || '';
    if (!value || value === '[]') invalid();
    answers[answerKey(question)] = value;
  });
  return { kind: 'ask_user_question', answers };
}

/** Allowing lets the companion act: Cindy confirms that itself instead of trusting the plugin's page. */
const needsOwnerConfirmation = (answer: PluginCompanionAnswer) => answer.kind !== 'question' && answer.decision === 'allow';

export interface PluginCompanionAllowPrompt {
  ghostId: string;
  companion: string;
  detail: Extract<PluginCompanionInteractionDetail, { kind: 'permission' | 'plan' }>;
}

export interface PluginCompanionRemoteDeps {
  /** This account's other computers; null when computers cannot be reached from here at all. */
  devices(): Promise<ReadonlyArray<{ deviceId: string; name: string; online: boolean; reachable: boolean }> | null>;
  /** Read from another computer of the account; rejects with an error carrying `code`. */
  invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
  /** Change something on another computer (answering a request there), the way remote control does. */
  write?(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
}

export interface PluginCompanionHostDeps {
  /** Committed on this desktop; null when the position cannot safely be read. */
  readPosition(identity: BotReadIdentity): Promise<number | undefined | null>;
  /** Agent and host-owned requests pending in one task (register.ts getPendingInteractionsForSession). */
  pending(sessionId: string): Array<{ request: unknown }>;
  /** Show a task in the main window without stealing focus; `deviceId` for a companion on another computer. */
  openSession(sessionId: string, deviceId?: string): void;
  /** Let replies still being written reach the database before reading them. */
  flushMessages(): Promise<void>;
  /** Settle one of a companion's own requests here (register.ts resolvePendingInteraction); false once it is gone. */
  resolve?(requestId: string, decision: Record<string, unknown>): boolean;
  /** Cindy's own confirmation, outside the plugin's page; true only when the owner allows. */
  confirmAllow?(prompt: PluginCompanionAllowPrompt): Promise<boolean>;
  /** Reading companions whose home is another computer; without it they are listed as unreachable. */
  remote?: PluginCompanionRemoteDeps;
  /** Optional hierarchy reader override (defaults to owner-scoped main botHierarchyStore). */
  readHierarchy?: () => BotHierarchyConfigV1;
  /** Optional local Task Flow snapshot override (defaults to main SQLite collector). */
  collectLocalTaskFlow?: (opts?: TaskFlowSnapshotRequest) => Promise<TaskFlowSnapshot>;
  /** Whether to register this host as the default cross-device Task Flow reader (default: true). */
  registerTaskFlowReader?: boolean;
  now?: () => number;
}

/** What one computer reports about the companions it runs (also the payload of COMPANION_LIVE_CHANNEL). */
interface CompanionView {
  companions: PluginCompanion[];
  /** Interaction ref → the task holding that request, for `open`. Never handed to plugins. */
  sessions: Record<string, string>;
  /** Companion id → its conversation, for `open`. Never handed to plugins. */
  conversations: Record<string, string>;
}

interface RemoteHomeView extends CompanionView {
  reachable: boolean;
  /** False for an older home that only lists status: no requests or replies. */
  live: boolean;
  taskFlow?: TaskFlowSnapshot;
}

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

const offlineCompanion = (id: string, name: string, deviceName: string | null): PluginCompanion => ({
  id, name, description: '', home: { isSelf: false, online: false, deviceName }, status: 'offline',
  activity: { phase: 'unknown', workingPhase: null, summary: null, startedAt: null, lastActivityAt: null },
  interactions: [], lastReplyAt: null,
});

/** A companion as its home computer reported it, re-checked field by field (it may run another version). */
function parseRemoteCompanion(value: unknown, deviceName: string | null): PluginCompanion | null {
  const item = record(value);
  const activity = record(item.activity);
  const id = text(item.id, 256);
  const status = typeof item.status === 'string' && STATUSES.has(item.status) ? item.status as TeammateStatus : null;
  if (!id || !status) return null;
  const interactions = (Array.isArray(item.interactions) ? item.interactions : []).flatMap((raw): PluginCompanionInteraction[] => {
    const interaction = record(raw);
    const ref = text(interaction.ref, 64);
    const kind = KINDS.has(String(interaction.kind)) ? interaction.kind as PluginCompanionInteractionKind : 'other';
    return ref ? [{ ref, kind, title: typeof interaction.title === 'string' ? text(interaction.title, 400) : null }] : [];
  }).slice(0, 20);
  return {
    id,
    name: text(item.name),
    description: text(item.description, 400),
    home: { isSelf: false, online: true, deviceName },
    status,
    activity: {
      phase: text(activity.phase, 64) || 'unknown',
      workingPhase: typeof activity.workingPhase === 'string' ? text(activity.workingPhase, 64) : null,
      summary: typeof activity.summary === 'string' ? text(activity.summary, 400) : null,
      startedAt: time(activity.startedAt),
      lastActivityAt: time(activity.lastActivityAt),
    },
    interactions,
    lastReplyAt: time(item.lastReplyAt),
  };
}

const stringMap = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(record(value)).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''));

/** An older home: status from the same teammate list the sidebar reads; nothing else is available. */
function parseTeammateList(value: unknown, deviceName: string | null): CompanionView {
  const response = record(value);
  const conversations: Record<string, string> = {};
  const companions = (Array.isArray(response.items) ? response.items : []).slice(0, MAX_REMOTE_COMPANIONS).flatMap((raw): PluginCompanion[] => {
    const item = record(raw);
    const ref = record(item.ref);
    const display = record(item.display);
    const id = text(ref.id, 256);
    if (ref.collectionId !== 'teammates' || !id) return [];
    const phase = text(record(display.teammateActivity).phase, 64) || 'idle';
    const generation = record(display.generation);
    const attention = Array.isArray(display.badges) && display.badges.length > 0;
    const link = (Array.isArray(item.links) ? item.links : []).map(record)
      .find(entry => entry.rel === 'conversation' && record(entry.target).kind === 'session');
    const sessionId = text(record(link?.target).sessionId, 256);
    if (sessionId) conversations[id] = sessionId;
    return [{
      id, name: text(display.title), description: text(display.subtitle, 400),
      home: { isSelf: false, online: true, deviceName },
      status: resolveTeammateStatus({ activities: [{ phase }], unread: attention || phase === 'completed' }),
      activity: {
        phase, workingPhase: phase === 'running' && typeof generation.phase === 'string' ? text(generation.phase, 64) : null,
        summary: null, startedAt: time(generation.startedAt), lastActivityAt: time(display.timestamp),
      },
      interactions: [], lastReplyAt: time(display.lastReplyAt) || null,
    }];
  });
  return { companions, sessions: {}, conversations };
}

/**
 * The data behind `cindy.companions`: the same roster, visibility and status precedence as the desktop
 * sidebar and phones. Companions running here are read locally; companions whose home is another computer
 * are read from that computer (COMPANION_LIVE_CHANNEL), so every computer shows the same thing. Every read
 * re-checks the caller's guard after each await.
 */
export function createPluginCompanionHost(deps: PluginCompanionHostDeps) {
  const now = deps.now ?? Date.now;
  const localSources = async (guard: () => void) => {
    const sources = visibleBotRemoteResourceSources(await listBotRemoteResourceSources());
    guard();
    // A companion whose home is another computer is read from that computer instead.
    return sources.filter(source => companionHomes.isHomeHere(source.id));
  };
  const localSource = async (companionId: string, guard: () => void): Promise<BotRemoteResourceSource> =>
    (await localSources(guard)).find(source => source.id === companionId) ?? unavailable();

  const interactionsOf = (activity: SessionActivitySnapshot | undefined): Array<PluginCompanionInteraction & { sessionId: string }> => {
    if (activity?.phase !== 'needs-interaction') return [];
    return deps.pending(activity.sessionId).flatMap(({ request }) => {
      const summary = summarizeInteraction(request);
      if (!summary?.interactionId) return [];
      return [{ ref: interactionRef(activity.sessionId, summary.interactionId), kind: companionInteractionKind(request), title: summary.summary, sessionId: activity.sessionId }];
    });
  };

  const localView = async (guard: () => void): Promise<CompanionView> => {
    const sources = await localSources(guard);
    const candidates = await rosterBotActivityCandidates(sources);
    guard();
    const view: CompanionView = { companions: [], sessions: {}, conversations: {} };
    for (const source of sources) {
      // Status follows the session the roster shows; requests come from every session waiting on the owner
      // (the main conversation and delegated tasks can wait at the same time).
      const live = candidates.get(source.id) ?? [];
      const activity = live[0];
      const interactions = live.flatMap(interactionsOf);
      for (const interaction of interactions) view.sessions[interaction.ref] = interaction.sessionId;
      if (source.canonicalSessionId) view.conversations[source.id] = source.canonicalSessionId;
      view.companions.push({
        id: source.id,
        name: source.name,
        description: source.description,
        home: { isSelf: true, online: true, deviceName: null },
        status: resolveTeammateStatus({ activities: [activity], unread: source.needsAttention }),
        activity: {
          phase: activity?.phase ?? 'idle',
          workingPhase: activity?.workingPhase ?? null,
          summary: activity?.currentActionSummary ?? null,
          startedAt: activity?.startedAtMs ?? null,
          lastActivityAt: activity?.lastActivityAtMs ?? null,
        },
        interactions: interactions.map(({ ref, kind, title }) => ({ ref, kind, title })),
        lastReplyAt: source.lastReplyAt ?? null,
      });
    }
    return view;
  };

  /** The conversation's rows newest first, a page at a time, down to where it was last cleared or its first row. */
  async function* conversationRows(sessionId: string, clearedAt: number | null, guard: () => void): AsyncGenerator<CompanionMirrorRow> {
    let page = await readLatestMirrorRows(sessionId, MIRROR_PAGE_ROWS);
    for (;;) {
      guard();
      for (const row of page) {
        if (clearedAt != null && row.createdAt <= clearedAt) return;
        yield row;
      }
      if (page.length < MIRROR_PAGE_ROWS) return;
      const last = page[page.length - 1]!;
      page = await readMirrorRowsBefore(sessionId, { createdAt: last.createdAt, id: last.id }, MIRROR_PAGE_ROWS);
    }
  }

  const localReply = async (companionId: string, guard: () => void): Promise<PluginCompanionReply | null> => {
    const source = await localSource(companionId, guard);
    const sessionId = source.canonicalSessionId ?? unavailable();
    await deps.flushMessages();
    guard();
    const db = getCurrentDbClientSnapshot()?.client.drizzle ?? notReady();
    const [session] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    // The newest assistant row the companion conversation shows: not private, commentary or sub-agent output,
    // however many of those a long turn left after it.
    for await (const row of conversationRows(sessionId, session?.clearedAt ?? null, guard)) {
      if (row.role !== 'assistant') continue;
      const replyText = mirrorMessageText(row, { placeholders: false });
      if (!replyText) continue;
      const chars = Array.from(replyText);
      return { text: chars.slice(0, PLUGIN_COMPANION_REPLY_MAX).join(''), createdAt: row.createdAt, truncated: chars.length > PLUGIN_COMPANION_REPLY_MAX };
    }
    return null;
  };

  /** The conversation as the chat shows it (the mirror's projection): no tool steps, progress notes or sub-agents. */
  const localHistory = async (companionId: string, limit: number, guard: () => void): Promise<PluginCompanionHistory> => {
    const source = await localSource(companionId, guard);
    const sessionId = source.canonicalSessionId ?? unavailable();
    await deps.flushMessages();
    guard();
    const db = getCurrentDbClientSnapshot()?.client.drizzle ?? notReady();
    const [session] = await db.select({ clearedAt: sessions.clearedAt }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    const messages: PluginCompanionMessage[] = [];
    let more = false;
    for await (const row of conversationRows(sessionId, session?.clearedAt ?? null, guard)) { // newest first
      const text = mirrorMessageText(row);
      if (!text || (row.role !== 'user' && row.role !== 'assistant')) continue;
      if (messages.length === limit) { more = true; break; }
      const chars = Array.from(text);
      messages.push({ role: row.role, text: chars.slice(0, PLUGIN_COMPANION_MESSAGE_MAX).join(''), createdAt: row.createdAt, truncated: chars.length > PLUGIN_COMPANION_MESSAGE_MAX });
    }
    return { messages: messages.reverse(), more };
  };

  // —— Companions whose home is another computer ——

  /** Cloud actors running elsewhere, grouped by home computer. */
  const remoteActors = (exclude: ReadonlySet<string>) => {
    const view = companionHomes.snapshot();
    const byHome = new Map<string, Array<{ id: string; name: string }>>();
    if (!view.enabled) return byHome;
    for (const actor of view.actors) {
      if (!actor.homeDeviceId || actor.homeDeviceId === view.selfDeviceId || exclude.has(actor.externalId)) continue;
      byHome.set(actor.homeDeviceId, [...(byHome.get(actor.homeDeviceId) ?? []), { id: actor.externalId, name: actor.name }]);
    }
    return byHome;
  };

  const homeCache = new Map<string, { at: number; view: Promise<RemoteHomeView> }>();
  const unreachableHome = (): RemoteHomeView => ({ companions: [], sessions: {}, conversations: {}, reachable: false, live: false });

  const fetchHome = async (
    deviceId: string,
    deviceName: string,
    taskFlowOpts?: TaskFlowSnapshotRequest,
  ): Promise<RemoteHomeView> => {
    const remote = deps.remote ?? notReady();
    try {
      const listRequest: Record<string, unknown> = { version: COMPANION_LIVE_VERSION, kind: 'list' };
      if (taskFlowOpts?.includeScheduled === true) {
        listRequest.includeScheduled = true;
      }
      if (
        typeof taskFlowOpts?.limitSessions === 'number' &&
        Number.isFinite(taskFlowOpts.limitSessions)
      ) {
        listRequest.limitSessions = Math.max(10, Math.min(500, Math.trunc(taskFlowOpts.limitSessions)));
      }
      const value = record(await remote.invoke(deviceId, COMPANION_LIVE_CHANNEL, [listRequest]));
      const companions = (Array.isArray(value.companions) ? value.companions : []).slice(0, MAX_REMOTE_COMPANIONS)
        .flatMap(item => parseRemoteCompanion(item, deviceName) ?? []);
      const taskFlow = parseRemoteTaskFlow(value.taskFlow, deviceId, deviceName);
      return {
        companions,
        sessions: stringMap(value.sessions),
        conversations: stringMap(value.conversations),
        reachable: true,
        live: true,
        ...(taskFlow ? { taskFlow } : {}),
      };
    } catch (error) {
      if (errorCode(error) !== 'CHANNEL_NOT_ALLOWED') throw error;
    }
    const list = await remote.invoke(deviceId, REMOTE_RESOURCE_LIST_CHANNEL, [{
      client: { protocolVersion: 1, primitives: ['status', 'session-link'] }, collectionId: 'teammates', limit: MAX_REMOTE_COMPANIONS,
    }]);
    return { ...parseTeammateList(list, deviceName), reachable: true, live: false };
  };

  /** One read per home computer serves every plugin re-listing within REMOTE_COMPANION_CACHE_MS. */
  const readHome = (
    deviceId: string,
    deviceName: string,
    fresh = false,
    taskFlowOpts?: TaskFlowSnapshotRequest,
  ): Promise<RemoteHomeView> => {
    const normalizedLimit =
      typeof taskFlowOpts?.limitSessions === 'number' && Number.isFinite(taskFlowOpts.limitSessions)
        ? Math.max(10, Math.min(500, Math.trunc(taskFlowOpts.limitSessions)))
        : undefined;
    const hasCustomTaskFlowOpts =
      taskFlowOpts?.includeScheduled === true || normalizedLimit !== undefined;
    const cacheKey = hasCustomTaskFlowOpts
      ? `${deviceId}:tf:${taskFlowOpts?.includeScheduled === true ? '1' : '0'}:${normalizedLimit ?? ''}`
      : deviceId;
    const cached = homeCache.get(cacheKey);
    if (!fresh && cached && now() - cached.at < REMOTE_COMPANION_CACHE_MS) return cached.view;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const view = Promise.race([
      fetchHome(deviceId, deviceName, taskFlowOpts),
      new Promise<RemoteHomeView>(resolve => { timer = setTimeout(() => resolve(unreachableHome()), REMOTE_COMPANION_READ_TIMEOUT_MS); }),
    ]).catch(unreachableHome).finally(() => clearTimeout(timer));
    homeCache.set(cacheKey, { at: now(), view });
    return view;
  };

  const homeDevices = async (guard: () => void) => {
    const devices = deps.remote ? await deps.remote.devices().catch(() => null) : null;
    guard();
    return new Map((devices ?? []).map(device => [device.deviceId, device]));
  };

  /** The home computer of a companion running elsewhere, reachable from here, or TARGET_UNAVAILABLE. */
  const remoteHome = async (companionId: string, guard: () => void) => {
    const [deviceId] = [...remoteActors(new Set())].find(([, actors]) => actors.some(actor => actor.id === companionId)) ?? unavailable();
    const device = (await homeDevices(guard)).get(deviceId);
    return device?.online && device.reachable ? device : unavailable();
  };

  const isLocal = async (companionId: string, guard: () => void) =>
    (await localSources(guard)).some(source => source.id === companionId);

  /** A request still pending in the task the companion is working in, by the ref the plugin listed. */
  interface FoundRequest { requestId: string; request: unknown; companion: string; device?: { deviceId: string; name: string } }
  const matching = (sessionId: string, ref: string, entries: unknown[]) =>
    entries.map(entry => record(entry).request).find(request => {
      const requestId = text(record(request).requestId, 512);
      return !!requestId && interactionRef(sessionId, requestId) === ref;
    });

  const localRequest = async (companionId: string, ref: string, guard: () => void): Promise<FoundRequest> => {
    const view = await localView(guard);
    const owner = view.companions.find(item => item.id === companionId);
    const sessionId = view.sessions[ref];
    if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
    const request = matching(sessionId, ref, deps.pending(sessionId)) ?? unavailable();
    return { requestId: text(record(request).requestId, 512), request, companion: owner.name };
  };

  const remoteRequest = async (companionId: string, ref: string, guard: () => void): Promise<FoundRequest> => {
    const device = await remoteHome(companionId, guard);
    const view = await readHome(device.deviceId, device.name, true);
    guard();
    const owner = view.companions.find(item => item.id === companionId);
    const sessionId = view.sessions[ref];
    if (!view.reachable || !sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
    let pending: unknown;
    try {
      pending = await (deps.remote ?? notReady()).invoke(device.deviceId, PENDING_INTERACTIONS_CHANNEL, [sessionId]);
    } catch (error) {
      throw errorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
    }
    guard();
    const request = matching(sessionId, ref, Array.isArray(pending) ? pending : []) ?? unavailable();
    return { requestId: text(record(request).requestId, 512), request, companion: owner.name, device };
  };

  const findRequest = async (companionId: string, ref: string, guard: () => void) =>
    await isLocal(companionId, guard) ? localRequest(companionId, ref, guard) : remoteRequest(companionId, ref, guard);

  // One Cindy confirmation at a time: a second one would stack dialogs the owner did not ask for.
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
    const actorHomes = [...remoteActors(new Set()).keys()];
    const devices = deps.remote ? await deps.remote.devices().catch(() => null) : null;
    guard?.();
    const deviceById = new Map((devices ?? []).map(d => [d.deviceId, d]));
    const peerIds = new Set<string>(actorHomes);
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
          const home = await readHome(deviceId, dev.name, false, opts);
          return home.taskFlow
            ? { deviceId, deviceName: dev.name, snapshot: home.taskFlow }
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
      const byHome = remoteActors(new Set(local.companions.map(companion => companion.id)));
      const devices = byHome.size ? await homeDevices(guard) : null;
      const homes = await Promise.all([...byHome].map(async ([deviceId, actors]) => {
        const device = devices?.get(deviceId);
        const view = device?.online && device.reachable ? await readHome(deviceId, device.name) : unreachableHome();
        return { deviceId, actors, view, deviceName: device?.name ?? null };
      }));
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
      const remote = await Promise.all(homes.flatMap(({ deviceId, actors, view, deviceName }) => actors.map(async (actor) => {
        if (!view.reachable) return applyHierarchyToCompanion(offlineCompanion(actor.id, actor.name, deviceName), config, deviceId);
        const companion = view.companions.find(item => item.id === actor.id);
        // Reachable but not listed there: hidden, archived or moving; the sidebar does not show it either.
        if (!companion) return null;
        const readAt = await deps.readPosition({ kind: 'remote-bot', deviceId, botId: actor.id });
        return applyHierarchyToCompanion({
          ...companion, name: companion.name || actor.name,
          ...(readAt !== null && companion.lastReplyAt !== null ? {
            unread: readAt !== undefined && companion.lastReplyAt > readAt,
          } : {}),
        }, config, deviceId);
      })));
      guard();
      return [...localCompanions, ...remote.filter(companion => companion !== null)];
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
      const view = companionHomes.snapshot();
      const actor = local ? null : view.actors.find(item => item.externalId === companionId && item.homeDeviceId !== view.selfDeviceId);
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
      const device = await remoteHome(companionId, guard);
      try {
        const value = record(await (deps.remote ?? notReady()).invoke(device.deviceId, COMPANION_LIVE_CHANNEL,
          [{ version: COMPANION_LIVE_VERSION, kind: 'reply', companionId }]));
        guard();
        const reply = record(value.reply);
        const createdAt = time(reply.createdAt);
        if (typeof reply.text !== 'string' || createdAt === null) return null;
        const chars = Array.from(reply.text);
        return { text: chars.slice(0, PLUGIN_COMPANION_REPLY_MAX).join(''), createdAt, truncated: reply.truncated === true || chars.length > PLUGIN_COMPANION_REPLY_MAX };
      } catch (error) {
        // An older home cannot be asked for replies.
        if (errorCode(error) === 'CHANNEL_NOT_ALLOWED') return null;
        throw errorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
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
      const device = await remoteHome(companionId, guard);
      const view = await readHome(device.deviceId, device.name, true);
      guard();
      if (!view.reachable) return unavailable();
      if (ref !== undefined) {
        const owner = view.companions.find(item => item.id === companionId);
        const sessionId = view.sessions[ref];
        if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
        deps.openSession(sessionId, device.deviceId);
        return;
      }
      deps.openSession(view.conversations[companionId] ?? unavailable(), device.deviceId);
    },

    async history(companionId, limit, guard) {
      if (await isLocal(companionId, guard)) return localHistory(companionId, limit, guard);
      const device = await remoteHome(companionId, guard);
      try {
        const value = record(await (deps.remote ?? notReady()).invoke(device.deviceId, COMPANION_LIVE_CHANNEL,
          [{ version: COMPANION_LIVE_VERSION, kind: 'history', companionId, limit }]));
        guard();
        const history = record(value.history);
        if (!Array.isArray(history.messages)) return null;
        const messages = history.messages.slice(-limit).flatMap((raw): PluginCompanionMessage[] => {
          const item = record(raw);
          const createdAt = time(item.createdAt);
          if ((item.role !== 'user' && item.role !== 'assistant') || typeof item.text !== 'string' || createdAt === null) return [];
          const chars = Array.from(item.text);
          return [{ role: item.role, text: chars.slice(0, PLUGIN_COMPANION_MESSAGE_MAX).join(''), createdAt, truncated: item.truncated === true || chars.length > PLUGIN_COMPANION_MESSAGE_MAX }];
        });
        return { messages, more: history.more === true || history.messages.length > limit };
      } catch (error) {
        // A home that cannot be asked for the conversation yet.
        if (['CHANNEL_NOT_ALLOWED', 'INVALID_PARAMS'].includes(errorCode(error))) return null;
        throw errorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
    },

    async interaction(companionId, ref, guard) {
      const found = await findRequest(companionId, ref, guard);
      return companionInteractionDetail(found.request, ref);
    },

    async answer(companionId, ref, answer, ctx) {
      const found = await findRequest(companionId, ref, ctx.guard);
      const decision = companionInteractionDecision(found.request, answer);
      if (needsOwnerConfirmation(answer)) {
        const confirmAllow = deps.confirmAllow ?? notReady();
        // The owner allows what the dialog shows: what it cannot show whole is allowed in Cindy (open).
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
        // The owner allowed what the dialog showed: only that exact request, if it is still waiting.
        const again = await findRequest(companionId, ref, ctx.guard);
        if (again.requestId !== found.requestId || JSON.stringify(again.request) !== shown) return unavailable();
      }
      if (!found.device) {
        if (!(deps.resolve ?? notReady())(found.requestId, decision)) return unavailable();
        return { answered: true };
      }
      const write = deps.remote?.write ?? notReady();
      let result: unknown;
      try {
        result = await write(found.device.deviceId, RESOLVE_INTERACTION_CHANNEL, [found.requestId, decision]);
      } catch (error) {
        throw errorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
      ctx.guard();
      if (record(result).accepted !== true) return unavailable();
      return { answered: true };
    },
  };

  return {
    ...adapter,
    /**
     * COMPANION_LIVE_CHANNEL on this computer: the companions running here, exactly as a plugin here sees
     * them, for plugins on the owner's other computers. Companions running elsewhere are not relayed.
     */
    async serveRemote(raw: unknown) {
      const request = record(raw);
      if (request.version !== COMPANION_LIVE_VERSION) return invalid();
      const noGuard = () => {};
      if (request.kind === 'list') {
        const view = await localView(noGuard);
        const taskFlowOpts: TaskFlowSnapshotRequest = {
          ...(request.includeScheduled === true ? { includeScheduled: true } : {}),
          ...(typeof request.limitSessions === 'number' && Number.isFinite(request.limitSessions)
            ? { limitSessions: Math.max(10, Math.min(500, Math.trunc(request.limitSessions))) }
            : {}),
        };
        const taskFlow = await readLocalTaskFlow(
          Object.keys(taskFlowOpts).length > 0 ? taskFlowOpts : undefined,
        ).catch(() => undefined);
        return { version: COMPANION_LIVE_VERSION, ...view, ...(taskFlow ? { taskFlow } : {}) };
      }
      if (request.kind === 'reply' && typeof request.companionId === 'string' && request.companionId) {
        return { version: COMPANION_LIVE_VERSION, reply: await localReply(request.companionId, noGuard) };
      }
      if (request.kind === 'history' && typeof request.companionId === 'string' && request.companionId) {
        const limit = Number.isInteger(request.limit) && (request.limit as number) >= 1 ? Math.min(request.limit as number, PLUGIN_COMPANION_HISTORY_MAX) : PLUGIN_COMPANION_HISTORY_MAX;
        return { version: COMPANION_LIVE_VERSION, history: await localHistory(request.companionId, limit, noGuard) };
      }
      return invalid();
    },
  };
}

export type PluginCompanionHost = ReturnType<typeof createPluginCompanionHost>;
