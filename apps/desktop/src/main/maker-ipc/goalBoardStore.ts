import { randomUUID } from 'node:crypto';
import { BrowserWindow, ipcMain } from 'electron';

import {
  applyGoalItemTransition,
  createEmptyGoalBoardConfig,
  normalizeGoalBoardConfig,
  normalizeGoalRecord,
  recomputeGoalGraph,
  type GoalBoardConfigV1,
  type GoalItemTransitionInput,
  type GoalRecord,
  type GoalSourceKind,
  type GoalStatus,
  type GoalWorkItem,
  type GoalWorkItemStatus,
} from '../../shared/goalBoard.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { companionHomes } from '../companion-cloud/homes.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  tapWindowBroadcast,
} from '../device-link/broadcast-tap.js';
import { deviceName } from '../device-link/deviceName.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsFile,
} from '../maker-host/override-settings-file.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import {
  projectWorkspaceTaskGoals,
  type BotDirectoryEntry,
} from './workspaceGoalProjector.js';

const log = createLogger('maker-ipc:goal-board');

export const GOAL_BOARD_CHANGED_CHANNEL = 'local-db:goal-board:changed' as const;
const GOAL_BOARD_FILE_NAME = 'goal-board.v1.json';
const GOAL_BOARD_MAX_BYTES = 2 * 1024 * 1024;

export interface GoalBoardSnapshot {
  ownerId: string | null;
  config: GoalBoardConfigV1;
}

export interface GoalUpsertItemInput {
  id: string;
  title: string;
  status?: GoalWorkItemStatus;
  blockedBy?: string[];
  ownerRole?: string;
  ownerBotId?: string;
  ownerSessionId?: string;
  backupOwnerRole?: string;
  backupOwnerBotId?: string;
  reviewerRole?: string;
  reviewerBotId?: string;
  reviewerSessionId?: string;
  artifactPaths?: string[];
  acceptanceCriteria?: string;
  evidenceSummary?: string;
  blockerReason?: string;
}

export interface GoalUpsertInput {
  id?: string;
  targetDeviceId?: string;
  title: string;
  objective?: string;
  projectPath?: string;
  pmRole?: string;
  pmBotId?: string;
  pmSessionId?: string;
  status?: GoalStatus;
  exitCriteria?: string[];
  items?: GoalUpsertItemInput[];
}

export type GoalBoardTransitionStoreResult =
  | {
      ok: true;
      config: GoalBoardConfigV1;
      goal: GoalRecord;
      item: GoalWorkItem;
      newlyUnlockedIds: string[];
    }
  | {
      ok: false;
      errorCode:
        | 'GOAL_NOT_FOUND'
        | 'ITEM_NOT_FOUND'
        | 'WAVE_GATE_BLOCKED'
        | 'REVIEW_REQUIRED'
        | 'ORIGIN_DEVICE_OFFLINE';
      message: string;
    };

export type CrossDeviceGoalBoardReader = (
  local: GoalBoardSnapshot,
) => Promise<GoalBoardSnapshot>;

export type CrossDeviceGoalBoardWriter = {
  resolveOwnerDeviceId: (goalId: string) => Promise<string | null> | string | null;
  upsert: (
    deviceId: string,
    input: GoalUpsertInput,
  ) => Promise<{ config: GoalBoardConfigV1; goal: GoalRecord }>;
  transitionItem: (
    deviceId: string,
    input: { goalId: string } & GoalItemTransitionInput,
  ) => Promise<GoalBoardTransitionStoreResult>;
  remove: (deviceId: string, goalId: string) => Promise<GoalBoardConfigV1>;
};

let storeFile: OverrideSettingsFile<GoalBoardConfigV1> | null = null;
let storeFilePathCache: string | null = null;
let ipcRegistered = false;
let localWriteChain: Promise<unknown> = Promise.resolve();
let sessionInvalidationUnsub: (() => void) | null = null;
let crossDeviceGoalBoardReader: CrossDeviceGoalBoardReader | null = null;
let crossDeviceGoalBoardWriter: CrossDeviceGoalBoardWriter | null = null;
let goalBoardRefreshSeq = 0;

export function registerCrossDeviceGoalBoardReader(
  reader: CrossDeviceGoalBoardReader | null,
): void {
  crossDeviceGoalBoardReader = reader;
}

export function registerCrossDeviceGoalBoardWriter(
  writer: CrossDeviceGoalBoardWriter | null,
): void {
  crossDeviceGoalBoardWriter = writer;
}

function ensureSessionInvalidationHook(): void {
  if (sessionInvalidationUnsub) return;
  try {
    sessionInvalidationUnsub = onAppSessionInvalidated(() => {
      storeFile = null;
      storeFilePathCache = null;
    });
  } catch {
    // Electron/app storage may not be initialized in minimal unit tests.
  }
}

function getSafeScopeKey(): string {
  try {
    return activeOwnerScopeKey();
  } catch {
    return 'default';
  }
}

function resolveGoalBoardFilePath(): string {
  return ownerScopedUserDataPath(GOAL_BOARD_FILE_NAME);
}

function getStoreFile(): OverrideSettingsFile<GoalBoardConfigV1> {
  ensureSessionInvalidationHook();
  const currentPath = resolveGoalBoardFilePath();
  if (!storeFile || storeFilePathCache !== currentPath) {
    storeFilePathCache = currentPath;
    storeFile = createOverrideSettingsFile<GoalBoardConfigV1>({
      filePath: resolveGoalBoardFilePath,
      defaults: () => createEmptyGoalBoardConfig(),
      normalize: (raw) => normalizeGoalBoardConfig(raw),
      mergeOverrides: ({ next }) => ({ ...next }) as unknown as Record<string, unknown>,
      log,
      label: 'goal-board',
      scopeKey: getSafeScopeKey,
      maxBytes: GOAL_BOARD_MAX_BYTES,
      preserveUnreadableFile: true,
      logLoadedValue: false,
      logReadErrorDetails: true,
    });
  }
  return storeFile;
}

function getSafeOwnerId(): string | null {
  try {
    if (isAppSessionBoundaryPending()) return null;
    return getActiveAppSession().dataOwnerId;
  } catch {
    return null;
  }
}

let authManagerModPromise: Promise<{ getDeviceId?: () => string } | null> | null = null;

async function loadAuthManagerSafe(): Promise<{ getDeviceId?: () => string } | null> {
  if (!authManagerModPromise) {
    authManagerModPromise = import('../authManager.js').catch(() => null);
  }
  return authManagerModPromise;
}

async function getSafeSelfDeviceId(): Promise<string | undefined> {
  try {
    const fromHomes = companionHomes.snapshot()?.selfDeviceId;
    if (typeof fromHomes === 'string' && fromHomes.trim()) {
      return fromHomes.trim();
    }
  } catch {
    // Companion homes may be uninitialized in minimal unit tests.
  }
  try {
    const authMod = await loadAuthManagerSafe();
    const id = authMod?.getDeviceId?.();
    if (typeof id === 'string' && id.trim()) {
      return id.trim();
    }
  } catch {
    // Auth manager / Electron may be unavailable in minimal unit tests.
  }
  return undefined;
}

function getSafeSelfDeviceName(): string | undefined {
  try {
    const resolved = deviceName();
    if (typeof resolved === 'string' && resolved.trim()) {
      return resolved.trim();
    }
  } catch {
    // Ignore deviceName lookup failures in isolated unit tests.
  }
  return undefined;
}

function withLocalWriteLock<T>(task: () => Promise<T>): Promise<T> {
  const run = localWriteChain.then(task, task);
  localWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function sendGoalBoardSnapshotToWindows(
  snapshot: GoalBoardSnapshot,
  ownerStamp?: DataOwnerPushStamp,
): void {
  let windows: BrowserWindow[] = [];
  try {
    windows = BrowserWindow?.getAllWindows?.() ?? [];
  } catch {
    windows = [];
  }
  for (const win of windows) {
    try {
      if (win.isDestroyed()) continue;
      if (ownerStamp === undefined) {
        win.webContents.send(GOAL_BOARD_CHANGED_CHANNEL, snapshot);
      } else {
        win.webContents.send(GOAL_BOARD_CHANGED_CHANNEL, snapshot, ownerStamp);
      }
    } catch {
      // Ignore closed/destroyed window send failure.
    }
  }
}

function tapGoalBoardWindowBroadcast(
  snapshot: GoalBoardSnapshot,
  ownerStamp?: DataOwnerPushStamp,
): void {
  try {
    tapWindowBroadcast(GOAL_BOARD_CHANGED_CHANNEL, snapshot, ownerStamp);
  } catch {
    // Device-link tap is optional in isolated unit tests.
  }
}

function emitLocalGoalBoardMutation(
  localConfig: GoalBoardConfigV1,
  ownerStamp?: DataOwnerPushStamp,
): void {
  const localSnapshot: GoalBoardSnapshot = { ownerId: getSafeOwnerId(), config: localConfig };
  tapGoalBoardWindowBroadcast(localSnapshot, ownerStamp);
  if (crossDeviceGoalBoardReader) {
    // Do not await cross-device peer fan-out on the write-return path;
    // emitGoalBoardSnapshotRefresh() captures and re-verifies the owner broadcast
    // scope after awaiting readGoalBoardSnapshot().
    void emitGoalBoardSnapshotRefresh().catch(() => undefined);
  } else {
    sendGoalBoardSnapshotToWindows(localSnapshot, ownerStamp);
  }
}

/**
 * Broadcasts the latest aggregated Goal Board snapshot to local BrowserWindows
 * without re-tapping `tapWindowBroadcast`, preventing cross-device push echo loops.
 */
export async function emitGoalBoardSnapshotRefresh(): Promise<void> {
  const seq = ++goalBoardRefreshSeq;
  let scope: ReturnType<typeof captureDataOwnerBroadcastScope> | null = null;
  try {
    scope = captureDataOwnerBroadcastScope();
  } catch {
    scope = null;
  }
  const snapshot = await readGoalBoardSnapshot();
  if (seq !== goalBoardRefreshSeq) return;
  if (scope) {
    try {
      if (!isDataOwnerBroadcastScopeCurrent(scope)) return;
    } catch {
      return;
    }
    sendGoalBoardSnapshotToWindows(snapshot, scope.ownerStamp);
    return;
  }
  sendGoalBoardSnapshotToWindows(snapshot);
}

const GOAL_STATUS_SORT_RANK: Record<GoalStatus, number> = {
  active: 0,
  paused: 1,
  completed: 2,
  archived: 3,
};

async function readDirectoryBotsForProjection(): Promise<BotDirectoryEntry[]> {
  try {
    const dbClient = tryGetDbClient();
    if (!dbClient || typeof dbClient.query !== 'function') return [];
    const rows = await dbClient.query<{
      id?: string;
      displayName?: string;
      canonicalSessionId?: string | null;
      status?: string;
    }>(
      'SELECT id, display_name AS displayName, canonical_session_id AS canonicalSessionId, status FROM bot_profiles',
    );
    return rows.filter(
      (r): r is Required<Pick<BotDirectoryEntry, 'id' | 'displayName'>> & BotDirectoryEntry =>
        Boolean(r && typeof r.id === 'string' && typeof r.displayName === 'string'),
    );
  } catch {
    return [];
  }
}

export function readGoalBoard(): GoalBoardConfigV1 {
  const file = getStoreFile();
  file.invalidateIfChanged();
  return normalizeGoalBoardConfig(file.read());
}

export async function readLocalGoalBoardSnapshot(): Promise<GoalBoardSnapshot> {
  const selfDeviceId = await getSafeSelfDeviceId();
  const selfDeviceName = getSafeSelfDeviceName();

  const stampLocalGoal = (g: GoalRecord, defaultSource?: GoalSourceKind): GoalRecord => {
    const originDeviceId = g.originDeviceId ?? selfDeviceId;
    const originDeviceName = g.originDeviceName ?? selfDeviceName;
    return {
      ...g,
      ...(defaultSource ? { source: g.source ?? defaultSource } : {}),
      ...(originDeviceId ? { originDeviceId } : {}),
      ...(originDeviceName ? { originDeviceName } : {}),
      isRemote: false,
    };
  };

  const manualConfig = readGoalBoard();
  const manualGoals: GoalRecord[] = manualConfig.goals.map((g) => stampLocalGoal(g, 'manual'));
  const seenIds = new Set(manualGoals.map((g) => g.id));

  let projectedGoals: GoalRecord[] = [];
  try {
    const botsRootDir = ownerScopedUserDataPath('bots');
    const bots = await readDirectoryBotsForProjection();
    projectedGoals = projectWorkspaceTaskGoals({ botsRootDir, bots })
      .filter((g) => !seenIds.has(g.id))
      .map((g) => stampLocalGoal(g, 'workspace_tasks'));
  } catch {
    projectedGoals = [];
  }

  const mergedGoals = [...manualGoals, ...projectedGoals].sort((a, b) => {
    const rankDiff = GOAL_STATUS_SORT_RANK[a.status] - GOAL_STATUS_SORT_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    return b.updatedAtMs - a.updatedAtMs;
  });

  const latestUpdated = mergedGoals.reduce(
    (max, g) => Math.max(max, g.updatedAtMs),
    manualConfig.updatedAtMs,
  );

  return {
    ownerId: getSafeOwnerId(),
    config: {
      version: 1,
      updatedAtMs: latestUpdated,
      goals: mergedGoals,
    },
  };
}

export async function readGoalBoardSnapshot(): Promise<GoalBoardSnapshot> {
  const local = await readLocalGoalBoardSnapshot();
  if (crossDeviceGoalBoardReader) {
    try {
      return await crossDeviceGoalBoardReader(local);
    } catch {
      return local;
    }
  }
  return local;
}

async function resolveRemoteGoalOwnerDeviceId(
  goalId: string,
  selfDeviceId: string | undefined,
): Promise<string | null> {
  if (!crossDeviceGoalBoardWriter) return null;
  try {
    const owner = await crossDeviceGoalBoardWriter.resolveOwnerDeviceId(goalId);
    const trimmed = typeof owner === 'string' ? owner.trim() : '';
    if (!trimmed || (selfDeviceId && trimmed === selfDeviceId)) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export async function upsertGoalRecord(
  input: GoalUpsertInput,
  nowMs = Date.now(),
): Promise<{ config: GoalBoardConfigV1; goal: GoalRecord }> {
  const selfDeviceId = await getSafeSelfDeviceId();
  const selfDeviceName = getSafeSelfDeviceName();

  if (!isDeviceLinkInvoke() && crossDeviceGoalBoardWriter) {
    const explicitTarget = input.targetDeviceId?.trim() || undefined;
    let remoteDeviceId: string | null = null;
    if (explicitTarget) {
      if (!selfDeviceId || explicitTarget !== selfDeviceId) {
        remoteDeviceId = explicitTarget;
      }
    } else {
      const incomingId = input.id?.trim();
      if (incomingId) {
        const localHasGoal = readGoalBoard().goals.some((g) => g.id === incomingId);
        if (!localHasGoal) {
          remoteDeviceId = await resolveRemoteGoalOwnerDeviceId(incomingId, selfDeviceId);
        }
      }
    }

    if (remoteDeviceId) {
      const remoteSaved = await crossDeviceGoalBoardWriter.upsert(remoteDeviceId, input);
      await emitGoalBoardSnapshotRefresh().catch(() => undefined);
      return remoteSaved;
    }
  }

  const scope = captureDataOwnerBroadcastScope();
  const goalId = input.id?.trim() || `goal-${randomUUID().slice(0, 8)}`;

  const saved = await withLocalWriteLock(async () => {
    const file = getStoreFile();
    file.invalidateIfChanged();

    let resultingGoal: GoalRecord | null = null;
    const nextConfig = await file.updateAtomic(
      (state) => {
        const current = normalizeGoalBoardConfig(state.value);
        const existingGoal = current.goals.find((g) => g.id === goalId);
        const existingItemsById = new Map((existingGoal?.items ?? []).map((item) => [item.id, item]));
        const originDeviceId = existingGoal?.originDeviceId ?? selfDeviceId;
        const originDeviceName = existingGoal?.originDeviceName ?? selfDeviceName;

        const mergedItems: GoalWorkItem[] =
          input.items !== undefined
            ? input.items.map((incoming) => {
                const prev = existingItemsById.get(incoming.id.trim());
                return {
                  ...(prev ?? {}),
                  id: incoming.id.trim(),
                  title: incoming.title,
                  status: incoming.status ?? prev?.status ?? 'pending',
                  blockedBy: incoming.blockedBy ?? prev?.blockedBy ?? [],
                  ...(incoming.ownerRole !== undefined
                    ? { ownerRole: incoming.ownerRole }
                    : prev?.ownerRole
                      ? { ownerRole: prev.ownerRole }
                      : {}),
                  ...(incoming.ownerBotId !== undefined
                    ? { ownerBotId: incoming.ownerBotId }
                    : prev?.ownerBotId
                      ? { ownerBotId: prev.ownerBotId }
                      : {}),
                  ...(incoming.ownerSessionId !== undefined
                    ? { ownerSessionId: incoming.ownerSessionId }
                    : prev?.ownerSessionId
                      ? { ownerSessionId: prev.ownerSessionId }
                      : {}),
                  ...(incoming.backupOwnerRole !== undefined
                    ? { backupOwnerRole: incoming.backupOwnerRole }
                    : prev?.backupOwnerRole
                      ? { backupOwnerRole: prev.backupOwnerRole }
                      : {}),
                  ...(incoming.backupOwnerBotId !== undefined
                    ? { backupOwnerBotId: incoming.backupOwnerBotId }
                    : prev?.backupOwnerBotId
                      ? { backupOwnerBotId: prev.backupOwnerBotId }
                      : {}),
                  ...(incoming.reviewerRole !== undefined
                    ? { reviewerRole: incoming.reviewerRole }
                    : prev?.reviewerRole
                      ? { reviewerRole: prev.reviewerRole }
                      : {}),
                  ...(incoming.reviewerBotId !== undefined
                    ? { reviewerBotId: incoming.reviewerBotId }
                    : prev?.reviewerBotId
                      ? { reviewerBotId: prev.reviewerBotId }
                      : {}),
                  ...(incoming.reviewerSessionId !== undefined
                    ? { reviewerSessionId: incoming.reviewerSessionId }
                    : prev?.reviewerSessionId
                      ? { reviewerSessionId: prev.reviewerSessionId }
                      : {}),
                  artifactPaths: incoming.artifactPaths ?? prev?.artifactPaths ?? [],
                  ...(incoming.acceptanceCriteria !== undefined
                    ? { acceptanceCriteria: incoming.acceptanceCriteria }
                    : prev?.acceptanceCriteria
                      ? { acceptanceCriteria: prev.acceptanceCriteria }
                      : {}),
                  ...(incoming.evidenceSummary !== undefined
                    ? { evidenceSummary: incoming.evidenceSummary }
                    : prev?.evidenceSummary
                      ? { evidenceSummary: prev.evidenceSummary }
                      : {}),
                  ...(incoming.blockerReason !== undefined
                    ? { blockerReason: incoming.blockerReason }
                    : prev?.blockerReason
                      ? { blockerReason: prev.blockerReason }
                      : {}),
                  updatedAtMs: nowMs,
                };
              })
            : existingGoal?.items ?? [];

        const normalizedGoal = normalizeGoalRecord(
          {
            ...(existingGoal ?? {}),
            id: goalId,
            title: input.title || existingGoal?.title || goalId,
            objective: input.objective ?? existingGoal?.objective ?? input.title,
            projectPath: input.projectPath ?? existingGoal?.projectPath,
            pmRole: input.pmRole ?? existingGoal?.pmRole,
            pmBotId: input.pmBotId ?? existingGoal?.pmBotId,
            pmSessionId: input.pmSessionId ?? existingGoal?.pmSessionId,
            ...(originDeviceId ? { originDeviceId } : {}),
            ...(originDeviceName ? { originDeviceName } : {}),
            isRemote: false,
            status: input.status ?? existingGoal?.status ?? 'active',
            exitCriteria: input.exitCriteria ?? existingGoal?.exitCriteria ?? [],
            items: mergedItems,
            createdAtMs: existingGoal?.createdAtMs ?? nowMs,
            updatedAtMs: nowMs,
          },
          nowMs,
        );

        resultingGoal = normalizedGoal ?? recomputeGoalGraph({
          id: goalId,
          title: input.title,
          objective: input.objective ?? input.title,
          ...(originDeviceId ? { originDeviceId } : {}),
          ...(originDeviceName ? { originDeviceName } : {}),
          isRemote: false,
          status: input.status ?? 'active',
          exitCriteria: input.exitCriteria ?? [],
          items: [],
          createdAtMs: existingGoal?.createdAtMs ?? nowMs,
          updatedAtMs: nowMs,
        });

        const nextGoals = existingGoal
          ? current.goals.map((g) => (g.id === goalId ? resultingGoal! : g))
          : [resultingGoal, ...current.goals];

        return {
          version: 1,
          updatedAtMs: nowMs,
          goals: nextGoals,
        } satisfies GoalBoardConfigV1;
      },
      { preserveDefaults: true },
    );

    const normalizedNext = normalizeGoalBoardConfig(nextConfig);
    return {
      config: normalizedNext,
      goal: normalizedNext.goals.find((g) => g.id === goalId) ?? resultingGoal!,
    };
  });

  if (isDataOwnerBroadcastScopeCurrent(scope)) {
    emitLocalGoalBoardMutation(saved.config, scope.ownerStamp);
  }
  return saved;
}

export async function transitionGoalWorkItem(
  input: { goalId: string } & GoalItemTransitionInput,
  nowMs = Date.now(),
): Promise<GoalBoardTransitionStoreResult> {
  if (!isDeviceLinkInvoke() && crossDeviceGoalBoardWriter) {
    const localHasGoal = readGoalBoard().goals.some((g) => g.id === input.goalId);
    if (!localHasGoal) {
      const selfDeviceId = await getSafeSelfDeviceId();
      const ownerDeviceId = await resolveRemoteGoalOwnerDeviceId(input.goalId, selfDeviceId);
      if (ownerDeviceId) {
        try {
          const remoteOutcome = await crossDeviceGoalBoardWriter.transitionItem(
            ownerDeviceId,
            input,
          );
          if (remoteOutcome.ok) {
            await emitGoalBoardSnapshotRefresh().catch(() => undefined);
          }
          return remoteOutcome;
        } catch (err) {
          const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
          return {
            ok: false,
            errorCode: 'ORIGIN_DEVICE_OFFLINE',
            message: `目标 ${input.goalId} 所属设备 (${ownerDeviceId}) 当前离线或不可达，无法修改状态${detail}。`,
          };
        }
      }
    }
  }

  const scope = captureDataOwnerBroadcastScope();

  const outcome = await withLocalWriteLock(async (): Promise<GoalBoardTransitionStoreResult> => {
    const file = getStoreFile();
    file.invalidateIfChanged();
    const current = normalizeGoalBoardConfig(file.read());
    const targetGoal = current.goals.find((g) => g.id === input.goalId);
    if (!targetGoal) {
      return {
        ok: false,
        errorCode: 'GOAL_NOT_FOUND',
        message: `目标 ${input.goalId} 不存在，请先用 goal_board_get 核对 goal_id。`,
      };
    }

    const preview = applyGoalItemTransition(targetGoal, input, nowMs);
    if (!preview.ok) {
      return preview;
    }

    const transitionBox: {
      value: Extract<GoalBoardTransitionStoreResult, { ok: true }> | null;
    } = { value: null };
    const nextConfig = await file.updateAtomic(
      (state) => {
        const fresh = normalizeGoalBoardConfig(state.value);
        const freshGoal = fresh.goals.find((g) => g.id === input.goalId);
        if (!freshGoal) return fresh;
        const applied = applyGoalItemTransition(freshGoal, input, nowMs);
        if (!applied.ok) return fresh;
        transitionBox.value = {
          ok: true,
          config: fresh,
          goal: applied.goal,
          item: applied.item,
          newlyUnlockedIds: applied.newlyUnlockedIds,
        };
        return {
          version: 1,
          updatedAtMs: nowMs,
          goals: fresh.goals.map((g) => (g.id === input.goalId ? applied.goal : g)),
        } satisfies GoalBoardConfigV1;
      },
      { preserveDefaults: true },
    );

    const normalizedNext = normalizeGoalBoardConfig(nextConfig);
    const committed = transitionBox.value;
    if (!committed) {
      return {
        ok: false,
        errorCode: 'GOAL_NOT_FOUND',
        message: `目标 ${input.goalId} 状态发生变化，请重试。`,
      };
    }
    return {
      ok: true,
      config: normalizedNext,
      goal: normalizedNext.goals.find((g) => g.id === input.goalId) ?? committed.goal,
      item: committed.item,
      newlyUnlockedIds: committed.newlyUnlockedIds,
    };
  });

  if (outcome.ok && isDataOwnerBroadcastScopeCurrent(scope)) {
    emitLocalGoalBoardMutation(outcome.config, scope.ownerStamp);
  }
  return outcome;
}

export async function deleteGoalRecord(
  goalId: string,
  nowMs = Date.now(),
): Promise<GoalBoardConfigV1> {
  if (!isDeviceLinkInvoke() && crossDeviceGoalBoardWriter) {
    const localHasGoal = readGoalBoard().goals.some((g) => g.id === goalId);
    if (!localHasGoal) {
      const selfDeviceId = await getSafeSelfDeviceId();
      const ownerDeviceId = await resolveRemoteGoalOwnerDeviceId(goalId, selfDeviceId);
      if (ownerDeviceId) {
        const remoteConfig = await crossDeviceGoalBoardWriter.remove(ownerDeviceId, goalId);
        await emitGoalBoardSnapshotRefresh().catch(() => undefined);
        return remoteConfig;
      }
    }
  }

  const scope = captureDataOwnerBroadcastScope();
  const next = await withLocalWriteLock(async () => {
    const file = getStoreFile();
    file.invalidateIfChanged();
    const updated = await file.updateAtomic(
      (state) => {
        const current = normalizeGoalBoardConfig(state.value);
        return {
          version: 1,
          updatedAtMs: nowMs,
          goals: current.goals.filter((g) => g.id !== goalId),
        } satisfies GoalBoardConfigV1;
      },
      { preserveDefaults: true },
    );
    return normalizeGoalBoardConfig(updated);
  });

  if (isDataOwnerBroadcastScopeCurrent(scope)) {
    emitLocalGoalBoardMutation(next, scope.ownerStamp);
  }
  return next;
}

export function registerGoalBoardIpc(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;

  ipcMain.handle('local-db:goal-board:local-snapshot', (event) => {
    if (!isDeviceLinkInvoke()) {
      assertTrustedAppRendererEvent(event);
    }
    return readLocalGoalBoardSnapshot();
  });

  ipcMain.handle('local-db:goal-board:get', (event) => {
    if (!isDeviceLinkInvoke()) {
      assertTrustedAppRendererEvent(event);
    }
    return readGoalBoardSnapshot();
  });

  ipcMain.handle('local-db:goal-board:upsert', async (event, input: GoalUpsertInput) => {
    const remoteCall = isDeviceLinkInvoke();
    if (!remoteCall) {
      assertTrustedAppRendererEvent(event);
    }
    const { config, goal } = await upsertGoalRecord(input);
    const responseConfig = remoteCall
      ? config
      : ((await readGoalBoardSnapshot().catch(() => null))?.config ?? config);
    return { ownerId: getSafeOwnerId(), config: responseConfig, goal };
  });

  ipcMain.handle(
    'local-db:goal-board:transition-item',
    async (event, input: { goalId: string } & GoalItemTransitionInput) => {
      const remoteCall = isDeviceLinkInvoke();
      if (!remoteCall) {
        assertTrustedAppRendererEvent(event);
      }
      const res = await transitionGoalWorkItem(input);
      if (!res.ok) return res;
      const responseConfig = remoteCall
        ? res.config
        : ((await readGoalBoardSnapshot().catch(() => null))?.config ?? res.config);
      return {
        ok: true as const,
        ownerId: getSafeOwnerId(),
        config: responseConfig,
        goal: res.goal,
        item: res.item,
        newlyUnlockedIds: res.newlyUnlockedIds,
      };
    },
  );

  ipcMain.handle('local-db:goal-board:remove', async (event, goalId: string) => {
    const remoteCall = isDeviceLinkInvoke();
    if (!remoteCall) {
      assertTrustedAppRendererEvent(event);
    }
    const config = await deleteGoalRecord(goalId);
    const responseConfig = remoteCall
      ? config
      : ((await readGoalBoardSnapshot().catch(() => null))?.config ?? config);
    return { ownerId: getSafeOwnerId(), config: responseConfig };
  });
}

export function resetGoalBoardStoreForTests(): void {
  storeFile = null;
  storeFilePathCache = null;
  ipcRegistered = false;
  localWriteChain = Promise.resolve();
  crossDeviceGoalBoardReader = null;
  crossDeviceGoalBoardWriter = null;
  goalBoardRefreshSeq = 0;
  authManagerModPromise = null;
}
