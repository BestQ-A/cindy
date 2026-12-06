/**
 * Wire codec and untrusted-input sanitizer for cross-computer Task Flow & Goal Board sync.
 *
 * Follows the `usageDeviceRows.ts` gzip + base64 envelope pattern with a strict
 * encoded byte budget (1_450_000 bytes, safely below the 2 MiB device-link
 * MAX_FRAME_BYTES ceiling) and a 24 MiB gunzip inflation cap to prevent zip bombs.
 */

import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import { promisify } from 'node:util';

import {
  normalizeGoalBoardConfig,
  type GoalBoardConfigV1,
  type GoalRecord,
} from '../../shared/goalBoard.js';
import type {
  TaskFlowEdge,
  TaskFlowEdgeKind,
  TaskFlowInternalStep,
  TaskFlowNode,
  TaskFlowNodeKind,
  TaskFlowNodeStatus,
  TaskFlowSnapshot,
} from '../../shared/taskFlowGraph.js';

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify(gunzipCb);

export const TASK_FLOW_WIRE_FORMAT = 'task-flow-snapshot-v1' as const;

/** Safe base64 ceiling below the 2 MiB device-link MAX_FRAME_BYTES limit. */
export const MAX_TASK_FLOW_WIRE_GZ_BASE64_BYTES = 1_450_000;
/** Decompressed JSON ceiling to protect against zip bombs from untrusted peers. */
export const MAX_TASK_FLOW_WIRE_JSON_BYTES = 24 * 1024 * 1024;
/** Reject absurdly large base64 strings before allocating gunzip buffers. */
const MAX_ACCEPTED_BASE64_BYTES = 32 * 1024 * 1024;

export const MAX_TASK_FLOW_NODES = 600;
export const MAX_TASK_FLOW_EDGES = 2000;
export const MAX_TASK_FLOW_STEPS_PER_NODE = 60;

const MAX_REMOTE_GOALS = 200;
const MAX_REMOTE_GOAL_ITEMS = 300;
const MAX_DATE_MS = 8.64e15;

export type TaskFlowWireEnvelope =
  | { format: typeof TASK_FLOW_WIRE_FORMAT; snapshotGz: string }
  | { format: typeof TASK_FLOW_WIRE_FORMAT; snapshot: TaskFlowSnapshot };

const VALID_NODE_KINDS: ReadonlySet<TaskFlowNodeKind> = new Set([
  'companion',
  'session',
  'subagent',
  'orca_worker',
  'group_step',
  'plan_step',
]);

const VALID_NODE_STATUSES: ReadonlySet<TaskFlowNodeStatus> = new Set([
  'running',
  'waiting',
  'completed',
  'failed',
  'paused',
  'idle',
]);

const VALID_EDGE_KINDS: ReadonlySet<TaskFlowEdgeKind> = new Set([
  'created_task',
  'delegated',
  'forked',
  'handoff',
  'reported',
  'orca_dispatch',
  'subagent_spawn',
  'blocked_by',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const chars = Array.from(trimmed);
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : trimmed;
}

function cleanOptionalText(value: unknown, maxChars: number): string | undefined {
  const cleaned = cleanText(value, maxChars);
  return cleaned ? cleaned : undefined;
}

function cleanTimestampMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_DATE_MS
    ? value
    : null;
}

function cleanStringList(value: unknown, maxItems: number, maxItemChars: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (out.length >= maxItems) break;
    const cleaned = cleanText(entry, maxItemChars);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function nodePriorityRank(node: TaskFlowNode, connectedIds: ReadonlySet<string>): number {
  if (node.status === 'running') return 0;
  if (node.status === 'waiting') return 1;
  const isCompleted = node.status === 'completed';
  const isConnected = connectedIds.has(node.id);
  if (!isCompleted && isConnected) return 2;
  if (!isCompleted && !isConnected) return 3;
  if (isConnected) return 4;
  return 5;
}

function sortNodesForRetention(
  nodes: readonly TaskFlowNode[],
  edges: readonly TaskFlowEdge[],
): TaskFlowNode[] {
  const connectedIds = new Set<string>();
  for (const edge of edges) {
    connectedIds.add(edge.from);
    connectedIds.add(edge.to);
  }
  return [...nodes].sort((a, b) => {
    const rankDiff = nodePriorityRank(a, connectedIds) - nodePriorityRank(b, connectedIds);
    if (rankDiff !== 0) return rankDiff;
    const updatedDiff = (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
    if (updatedDiff !== 0) return updatedDiff;
    return a.id.localeCompare(b.id);
  });
}

function compactNodeForWire(node: TaskFlowNode): TaskFlowNode {
  const compacted: TaskFlowNode = {
    ...node,
    title: cleanText(node.title, 128) || node.id.slice(0, 64),
    ...(node.subtitle ? { subtitle: cleanText(node.subtitle, 100) } : {}),
  };
  delete compacted.internalSteps;
  delete compacted.latestActivitySummary;
  delete compacted.lastErrorSummary;
  return compacted;
}

async function gzipSnapshotBase64(snapshot: TaskFlowSnapshot): Promise<string> {
  const compressed = await gzipAsync(Buffer.from(JSON.stringify(snapshot), 'utf8'));
  return compressed.toString('base64');
}

/**
 * Encodes a `TaskFlowSnapshot` into a gzipped base64 wire envelope.
 * If the encoded base64 payload exceeds the safe frame limit (`1_450_000` bytes),
 * progressively trims the oldest completed/isolated nodes and filters edges to
 * retained nodes so it never throws `PAYLOAD_TOO_LARGE`.
 */
export async function encodeTaskFlowWireSnapshot(
  snapshot: TaskFlowSnapshot,
  opts?: { maxBase64Bytes?: number },
): Promise<TaskFlowWireEnvelope> {
  const maxBytes =
    typeof opts?.maxBase64Bytes === 'number' &&
    Number.isFinite(opts.maxBase64Bytes) &&
    opts.maxBase64Bytes > 0
      ? Math.trunc(opts.maxBase64Bytes)
      : MAX_TASK_FLOW_WIRE_GZ_BASE64_BYTES;

  const initialGz = await gzipSnapshotBase64(snapshot);
  if (Buffer.byteLength(initialGz, 'utf8') <= maxBytes) {
    return { format: TASK_FLOW_WIRE_FORMAT, snapshotGz: initialGz };
  }

  const sortedNodes = sortNodesForRetention(snapshot.nodes, snapshot.edges);
  let limit =
    sortedNodes.length > MAX_TASK_FLOW_NODES
      ? MAX_TASK_FLOW_NODES
      : Math.max(0, Math.floor(sortedNodes.length * 0.75));

  while (limit > 0) {
    const keptNodes = sortedNodes.slice(0, limit);
    const keptIds = new Set(keptNodes.map((n) => n.id));
    const keptEdges = snapshot.edges
      .filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to))
      .slice(0, MAX_TASK_FLOW_EDGES);

    const trimmedSnapshot: TaskFlowSnapshot = {
      ...snapshot,
      nodes: keptNodes,
      edges: keptEdges,
    };
    const gz = await gzipSnapshotBase64(trimmedSnapshot);
    if (Buffer.byteLength(gz, 'utf8') <= maxBytes) {
      return { format: TASK_FLOW_WIRE_FORMAT, snapshotGz: gz };
    }

    // If a small set of nodes still blows the budget (e.g. huge activity/steps payloads),
    // try stripping heavy optional fields before dropping even more nodes.
    if (limit <= 32) {
      const compactedSnapshot: TaskFlowSnapshot = {
        ...snapshot,
        nodes: keptNodes.map(compactNodeForWire),
        edges: keptEdges,
      };
      const compactGz = await gzipSnapshotBase64(compactedSnapshot);
      if (Buffer.byteLength(compactGz, 'utf8') <= maxBytes) {
        return { format: TASK_FLOW_WIRE_FORMAT, snapshotGz: compactGz };
      }
    }

    const nextLimit = Math.floor(limit * 0.65);
    limit = nextLimit < limit ? nextLimit : limit - 1;
  }

  const minimalSnapshot: TaskFlowSnapshot = {
    nodes: [],
    edges: [],
    selfDeviceId: snapshot.selfDeviceId,
    ...(snapshot.selfDeviceName !== undefined ? { selfDeviceName: snapshot.selfDeviceName } : {}),
    observedAt: snapshot.observedAt,
    hiddenScheduledCount: snapshot.hiddenScheduledCount,
  };
  const minimalGz = await gzipSnapshotBase64(minimalSnapshot);
  return { format: TASK_FLOW_WIRE_FORMAT, snapshotGz: minimalGz };
}

function sanitizeInternalSteps(rawSteps: unknown): TaskFlowInternalStep[] {
  if (!Array.isArray(rawSteps)) return [];
  const steps: TaskFlowInternalStep[] = [];
  const scanLimit = Math.min(rawSteps.length, MAX_TASK_FLOW_STEPS_PER_NODE * 2);

  for (let i = 0; i < scanLimit && steps.length < MAX_TASK_FLOW_STEPS_PER_NODE; i += 1) {
    const rec = asRecord(rawSteps[i]);
    if (!rec) continue;
    const stepId = cleanText(rec.stepId, 128);
    const content = cleanText(rec.content, 240);
    if (!stepId || !content) continue;

    const status: TaskFlowInternalStep['status'] =
      rec.status === 'completed' || rec.status === 'in_progress' || rec.status === 'pending'
        ? rec.status
        : 'pending';
    const blockedBy = cleanStringList(rec.blockedBy, 30, 128);
    const blocks = cleanStringList(rec.blocks, 30, 128);
    const owner = cleanOptionalText(rec.owner, 64);
    const createdAtMs = cleanTimestampMs(rec.createdAtMs);
    const startedAtMs = cleanTimestampMs(rec.startedAtMs);
    const completedAtMs = cleanTimestampMs(rec.completedAtMs);
    const updatedAtMs = cleanTimestampMs(rec.updatedAtMs);

    steps.push({
      stepId,
      content,
      status,
      ...(blockedBy !== undefined ? { blockedBy } : {}),
      ...(blocks !== undefined ? { blocks } : {}),
      ...(owner ? { owner } : {}),
      ...(createdAtMs !== null ? { createdAtMs } : {}),
      ...(startedAtMs !== null ? { startedAtMs } : {}),
      ...(completedAtMs !== null ? { completedAtMs } : {}),
      ...(updatedAtMs !== null ? { updatedAtMs } : {}),
    });
  }

  return steps;
}

/**
 * Strictly validates and sanitizes an untrusted `TaskFlowSnapshot` object
 * (from remote wire payloads or persisted disk cache).
 */
export function sanitizeTaskFlowSnapshot(
  raw: unknown,
  fallbackDeviceId: string,
  fallbackDeviceName?: string | null,
): TaskFlowSnapshot | null {
  const root = asRecord(raw);
  if (!root) return null;
  if (!Array.isArray(root.nodes) && !Array.isArray(root.edges)) return null;

  const safeFallbackDeviceId = cleanText(fallbackDeviceId, 128) || null;
  const safeFallbackDeviceName = cleanText(fallbackDeviceName, 128) || null;

  const nodes: TaskFlowNode[] = [];
  const rawNodes = Array.isArray(root.nodes) ? root.nodes : [];
  const nodeScanLimit = Math.min(rawNodes.length, MAX_TASK_FLOW_NODES * 4);

  for (let i = 0; i < nodeScanLimit && nodes.length < MAX_TASK_FLOW_NODES; i += 1) {
    const item = asRecord(rawNodes[i]);
    if (!item) continue;

    const id = cleanText(item.id, 512);
    const title = cleanText(item.title, 256);
    const kind =
      typeof item.kind === 'string' && VALID_NODE_KINDS.has(item.kind as TaskFlowNodeKind)
        ? (item.kind as TaskFlowNodeKind)
        : null;
    const createdAtMs = cleanTimestampMs(item.createdAtMs);
    const updatedAtMs = cleanTimestampMs(item.updatedAtMs);
    if (!id || !title || !kind || createdAtMs === null || updatedAtMs === null) continue;

    const status: TaskFlowNodeStatus =
      typeof item.status === 'string' && VALID_NODE_STATUSES.has(item.status as TaskFlowNodeStatus)
        ? (item.status as TaskFlowNodeStatus)
        : 'idle';

    const subtitle = cleanOptionalText(item.subtitle, 200);
    const source = cleanOptionalText(item.source, 64);
    const deviceId = cleanText(item.deviceId, 128) || safeFallbackDeviceId;
    const deviceName = cleanText(item.deviceName, 128) || safeFallbackDeviceName;
    const botId = cleanOptionalText(item.botId, 128);
    const botName = cleanOptionalText(item.botName, 128);
    const botAvatar = cleanOptionalText(item.botAvatar, 128);
    const folderId = cleanOptionalText(item.folderId, 128);
    const folderBreadcrumb = cleanStringList(item.folderBreadcrumb, 10, 80);
    const sessionId = cleanOptionalText(item.sessionId, 256);
    const parentNodeId = cleanOptionalText(item.parentNodeId, 512);

    const progressPct =
      typeof item.progressPct === 'number' && Number.isFinite(item.progressPct)
        ? Math.max(0, Math.min(100, item.progressPct))
        : undefined;

    const rawStepCounts = asRecord(item.stepCounts);
    let stepCounts: { completed: number; total: number } | undefined;
    if (
      rawStepCounts &&
      typeof rawStepCounts.completed === 'number' &&
      Number.isFinite(rawStepCounts.completed) &&
      typeof rawStepCounts.total === 'number' &&
      Number.isFinite(rawStepCounts.total) &&
      rawStepCounts.completed >= 0 &&
      rawStepCounts.total >= 0
    ) {
      const total = Math.trunc(rawStepCounts.total);
      const completed = Math.min(total, Math.trunc(rawStepCounts.completed));
      stepCounts = { completed, total };
    }

    const startedAtMs = cleanTimestampMs(item.startedAtMs);
    const completedAtMs = cleanTimestampMs(item.completedAtMs);
    const internalSteps = sanitizeInternalSteps(item.internalSteps);
    const latestActivitySummary = cleanOptionalText(item.latestActivitySummary, 240);
    const lastErrorSummary = cleanOptionalText(item.lastErrorSummary, 240);
    const queuedInputCount =
      typeof item.queuedInputCount === 'number' &&
      Number.isFinite(item.queuedInputCount) &&
      item.queuedInputCount > 0
        ? Math.min(9_999, Math.trunc(item.queuedInputCount))
        : undefined;

    const sanitizedNode: TaskFlowNode = {
      id,
      kind,
      title,
      ...(subtitle ? { subtitle } : {}),
      status,
      ...(source ? { source } : {}),
      deviceId,
      deviceName,
      ...(botId ? { botId } : {}),
      ...(botName ? { botName } : {}),
      ...(botAvatar ? { botAvatar } : {}),
      ...(folderId ? { folderId } : {}),
      ...(folderBreadcrumb !== undefined ? { folderBreadcrumb } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(parentNodeId ? { parentNodeId } : {}),
      ...(progressPct !== undefined ? { progressPct } : {}),
      ...(stepCounts ? { stepCounts } : {}),
      createdAtMs,
      ...(startedAtMs !== null ? { startedAtMs } : {}),
      ...(completedAtMs !== null ? { completedAtMs } : {}),
      updatedAtMs,
      ...(item.isCrossDevice === true ? { isCrossDevice: true } : {}),
      ...(item.isPlaceholder === true ? { isPlaceholder: true } : {}),
      ...(item.isOfflineCached === true ? { isOfflineCached: true } : {}),
      ...(internalSteps.length > 0 ? { internalSteps } : {}),
      ...(latestActivitySummary ? { latestActivitySummary } : {}),
      ...(lastErrorSummary ? { lastErrorSummary } : {}),
      ...(queuedInputCount !== undefined ? { queuedInputCount } : {}),
    };

    nodes.push(sanitizedNode);
  }

  const edges: TaskFlowEdge[] = [];
  const rawEdges = Array.isArray(root.edges) ? root.edges : [];
  const edgeScanLimit = Math.min(rawEdges.length, MAX_TASK_FLOW_EDGES * 4);

  for (let i = 0; i < edgeScanLimit && edges.length < MAX_TASK_FLOW_EDGES; i += 1) {
    const item = asRecord(rawEdges[i]);
    if (!item) continue;

    const id = cleanText(item.id, 512);
    const from = cleanText(item.from, 512);
    const to = cleanText(item.to, 512);
    const kind =
      typeof item.kind === 'string' && VALID_EDGE_KINDS.has(item.kind as TaskFlowEdgeKind)
        ? (item.kind as TaskFlowEdgeKind)
        : null;
    if (!id || !from || !to || from === to || !kind) continue;

    const label = cleanOptionalText(item.label, 80);
    const timestampMs = cleanTimestampMs(item.timestampMs);
    const count =
      typeof item.count === 'number' && Number.isFinite(item.count) && item.count >= 1
        ? Math.trunc(item.count)
        : undefined;

    edges.push({
      id,
      from,
      to,
      kind,
      ...(label ? { label } : {}),
      ...(timestampMs !== null ? { timestampMs } : {}),
      ...(count !== undefined ? { count } : {}),
      ...(item.isCrossDevice === true ? { isCrossDevice: true } : {}),
    });
  }

  const observedAt = cleanTimestampMs(root.observedAt) ?? Date.now();
  const hiddenScheduledCount =
    typeof root.hiddenScheduledCount === 'number' && Number.isFinite(root.hiddenScheduledCount)
      ? Math.max(0, Math.trunc(root.hiddenScheduledCount))
      : 0;

  return {
    nodes,
    edges,
    selfDeviceId: cleanText(root.selfDeviceId, 128) || safeFallbackDeviceId,
    selfDeviceName: cleanText(root.selfDeviceName, 128) || safeFallbackDeviceName,
    observedAt,
    hiddenScheduledCount,
  };
}

/**
 * Decodes and strictly sanitizes a remote Task Flow snapshot from any of:
 * 1. Gzipped envelope `{ format: 'task-flow-snapshot-v1', snapshotGz }` (24 MiB cap)
 * 2. Plain envelope `{ format: 'task-flow-snapshot-v1', snapshot }`
 * 3. Legacy raw `TaskFlowSnapshot` objects
 */
export async function decodeTaskFlowWireSnapshot(
  raw: unknown,
  fallbackDeviceId: string,
  fallbackDeviceName?: string | null,
): Promise<TaskFlowSnapshot | null> {
  const obj = asRecord(raw);
  if (!obj) return null;

  if (obj.format !== undefined) {
    if (obj.format !== TASK_FLOW_WIRE_FORMAT) return null;

    if (typeof obj.snapshotGz === 'string') {
      if (
        obj.snapshotGz.length === 0 ||
        Buffer.byteLength(obj.snapshotGz, 'utf8') > MAX_ACCEPTED_BASE64_BYTES
      ) {
        return null;
      }
      try {
        const compressed = Buffer.from(obj.snapshotGz, 'base64');
        if (compressed.length === 0) return null;
        const decompressed = await gunzipAsync(compressed, {
          maxOutputLength: MAX_TASK_FLOW_WIRE_JSON_BYTES,
        });
        const parsed = JSON.parse(decompressed.toString('utf8')) as unknown;
        return sanitizeTaskFlowSnapshot(parsed, fallbackDeviceId, fallbackDeviceName);
      } catch {
        return null;
      }
    }

    if (obj.snapshot !== undefined) {
      return sanitizeTaskFlowSnapshot(obj.snapshot, fallbackDeviceId, fallbackDeviceName);
    }

    return null;
  }

  // Raw TaskFlowSnapshot fallback for peers that do not wrap in an envelope.
  if (Array.isArray(obj.nodes) || Array.isArray(obj.edges)) {
    return sanitizeTaskFlowSnapshot(obj, fallbackDeviceId, fallbackDeviceName);
  }

  return null;
}

/**
 * Validates and sanitizes a remote peer's Goal Board configuration (either a bare
 * `GoalBoardConfigV1` or a `{ config: GoalBoardConfigV1 }` snapshot wrapper)
 * using `normalizeGoalBoardConfig`, capping list lengths and stamping device attribution.
 */
export function sanitizeRemoteGoalBoardSnapshot(
  raw: unknown,
  fallbackDeviceId: string,
  fallbackDeviceName?: string | null,
): GoalBoardConfigV1 | null {
  const root = asRecord(raw);
  if (!root) return null;

  const nestedConfig = asRecord(root.config);
  const candidate =
    nestedConfig && Array.isArray(nestedConfig.goals)
      ? nestedConfig
      : Array.isArray(root.goals)
        ? root
        : null;
  if (!candidate) return null;

  if (candidate.version !== undefined && candidate.version !== 1) {
    return null;
  }

  const safeFallbackDeviceId = cleanOptionalText(fallbackDeviceId, 120);
  const safeFallbackDeviceName = cleanOptionalText(fallbackDeviceName, 120);

  const rawGoals = (candidate.goals as unknown[]).slice(0, MAX_REMOTE_GOALS);
  const boundedGoals = rawGoals.map((entry) => {
    const rec = asRecord(entry);
    if (!rec) return entry;
    if (Array.isArray(rec.items) && rec.items.length > MAX_REMOTE_GOAL_ITEMS) {
      return {
        ...rec,
        items: rec.items.slice(0, MAX_REMOTE_GOAL_ITEMS),
      };
    }
    return rec;
  });

  const normalized = normalizeGoalBoardConfig({
    ...candidate,
    goals: boundedGoals,
  });

  const goals: GoalRecord[] = normalized.goals.map((goal) => {
    const originDeviceId = goal.originDeviceId ?? safeFallbackDeviceId;
    const originDeviceName = goal.originDeviceName ?? safeFallbackDeviceName;
    return {
      ...goal,
      ...(originDeviceId ? { originDeviceId } : {}),
      ...(originDeviceName ? { originDeviceName } : {}),
    };
  });

  return {
    version: 1,
    updatedAtMs: normalized.updatedAtMs,
    goals,
  };
}
