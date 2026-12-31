/**
 * Pure projection model for the teammates wall view.
 *
 * Zero React or DOM dependencies so ordering, folder rollup, and filter logic
 * can be tested deterministically and reused cleanly by sidebar renderers.
 */

import {
  aggregateTeammateStatus,
  type TeammateStatus,
} from '@cindy/maker-shared/teammate-status';

import {
  buildBotFolderTree,
  botHierarchyItemKey,
  resolveBotFolderId,
  resolveItemFolderId,
  type BotHierarchyConfigV1,
  type BotHierarchyFolderTreeNode,
} from '../../../shared/botHierarchy';

export type TeammateWallFilter = 'all' | 'awaiting' | 'working' | 'bots';

export interface TeammateWallItem {
  key: string;
  itemKey: string;
  kind: 'bot' | 'group' | 'cindy';
  botId?: string;
  deviceId?: string | null;
  name: string;
  pinned: boolean;
  status: TeammateStatus;
  typing: boolean;
  unreadCount: number;
  awaitingCount: number;
  mentioned: boolean;
  activityAt: number;
  timestamp: string;
  subtitle: string;
  selected: boolean;
  online: boolean;
}

export interface WallSummaryCounts {
  total: number;
  awaiting: number;
  working: number;
  done: number;
}

export interface WallFolderCard {
  folderId: string;
  name: string;
  totalCount: number;
  awaitingCount: number;
  workingCount: number;
  aggregatedStatus: TeammateStatus;
  previewItems: TeammateWallItem[];
  items: TeammateWallItem[];
}

export interface TeammatesWallProjection {
  counts: WallSummaryCounts;
  wallItems: TeammateWallItem[];
  wallUsesFallback: boolean;
  awaitingItems: TeammateWallItem[];
  workingItems: TeammateWallItem[];
  folderCards: WallFolderCard[];
  recentItems: TeammateWallItem[];
  filteredItems: TeammateWallItem[];
}

export interface BuildTeammatesWallProjectionOptions {
  filter?: TeammateWallFilter;
  localDeviceId?: string | null;
  fallbackWallLimit?: number;
}

const DEFAULT_FALLBACK_WALL_LIMIT = 8;

export function isWallItemAwaiting(item: TeammateWallItem): boolean {
  return (
    item.status === 'awaiting'
    || item.status === 'error'
    || item.awaitingCount > 0
    || item.mentioned
  );
}

export function isWallItemWorking(item: TeammateWallItem): boolean {
  return item.status === 'running' || item.typing;
}

export function isWallItemDone(item: TeammateWallItem): boolean {
  return (
    !isWallItemAwaiting(item)
    && !isWallItemWorking(item)
    && (item.status === 'done' || item.status === 'unread' || item.unreadCount > 0)
  );
}

function compareByActivityDesc(a: TeammateWallItem, b: TeammateWallItem): number {
  return b.activityAt - a.activityAt;
}

function awaitingStatusRank(item: TeammateWallItem): number {
  if (item.status === 'awaiting') return 0;
  if (item.status === 'error') return 1;
  return 2;
}

function compareAwaitingItems(a: TeammateWallItem, b: TeammateWallItem): number {
  if (a.selected !== b.selected) return a.selected ? -1 : 1;
  const rankDiff = awaitingStatusRank(a) - awaitingStatusRank(b);
  if (rankDiff !== 0) return rankDiff;
  return b.activityAt - a.activityAt;
}

function folderItemPriority(item: TeammateWallItem): number {
  if (isWallItemAwaiting(item)) return 0;
  if (isWallItemWorking(item)) return 1;
  return 2;
}

function compareFolderItems(a: TeammateWallItem, b: TeammateWallItem): number {
  const priorityDiff = folderItemPriority(a) - folderItemPriority(b);
  if (priorityDiff !== 0) return priorityDiff;
  return b.activityAt - a.activityAt;
}

function resolveWallItemFolderId(
  config: BotHierarchyConfigV1,
  item: TeammateWallItem,
  localDeviceId?: string | null,
): string | null {
  if (item.kind === 'group') {
    return resolveItemFolderId(config, item.itemKey);
  }
  const botId = typeof item.botId === 'string' ? item.botId.trim() : '';
  if (!botId) {
    return resolveItemFolderId(config, item.itemKey);
  }
  if (item.deviceId) {
    return resolveBotFolderId(config, botId, item.deviceId);
  }
  const canonicalKey = botHierarchyItemKey(botId);
  const selfDid = typeof localDeviceId === 'string' ? localDeviceId.trim() : '';
  if (selfDid) {
    const selfRemoteKey = botHierarchyItemKey(botId, selfDid);
    if (
      selfRemoteKey
      && Object.prototype.hasOwnProperty.call(config.assignments ?? {}, selfRemoteKey)
    ) {
      const hasCanonical = Boolean(
        canonicalKey
        && Object.prototype.hasOwnProperty.call(config.assignments ?? {}, canonicalKey),
      );
      if (
        hasCanonical
        && (config.assignments[canonicalKey]?.updatedAt ?? 0)
          >= (config.assignments[selfRemoteKey]?.updatedAt ?? 0)
      ) {
        return resolveItemFolderId(config, canonicalKey);
      }
      return resolveItemFolderId(config, selfRemoteKey);
    }
  }
  return canonicalKey ? resolveItemFolderId(config, canonicalKey) : null;
}

function collectSubtreeFolderIds(
  node: BotHierarchyFolderTreeNode,
  target: Set<string>,
): void {
  target.add(node.folder.id);
  for (const child of node.children) {
    collectSubtreeFolderIds(child, target);
  }
}

export function buildTeammatesWallProjection(
  items: readonly TeammateWallItem[],
  hierarchyConfig: BotHierarchyConfigV1,
  options?: BuildTeammatesWallProjectionOptions,
): TeammatesWallProjection {
  const filter = options?.filter ?? 'all';
  const rawLimit = options?.fallbackWallLimit ?? DEFAULT_FALLBACK_WALL_LIMIT;
  const fallbackLimit = Number.isFinite(rawLimit)
    ? Math.max(0, Math.floor(rawLimit))
    : DEFAULT_FALLBACK_WALL_LIMIT;

  const awaitingItems = items.filter(isWallItemAwaiting).sort(compareAwaitingItems);
  const workingItems = items.filter(isWallItemWorking).sort(compareByActivityDesc);
  const doneCount = items.filter(isWallItemDone).length;

  const pinnedItems = items.filter((item) => item.pinned);
  const wallUsesFallback = pinnedItems.length === 0;
  const wallItems = wallUsesFallback
    ? [...items].sort(compareByActivityDesc).slice(0, fallbackLimit)
    : pinnedItems;

  const itemFolderByIndex = items.map((item) =>
    resolveWallItemFolderId(hierarchyConfig, item, options?.localDeviceId),
  );
  const rootNodes = buildBotFolderTree(hierarchyConfig);
  const folderCards: WallFolderCard[] = rootNodes.map((rootNode) => {
    const subtreeFolderIds = new Set<string>();
    collectSubtreeFolderIds(rootNode, subtreeFolderIds);

    const seenKeys = new Set<string>();
    const folderItems: TeammateWallItem[] = [];
    for (let index = 0; index < items.length; index += 1) {
      const folderId = itemFolderByIndex[index];
      const item = items[index];
      if (!folderId || !subtreeFolderIds.has(folderId) || seenKeys.has(item.key)) {
        continue;
      }
      seenKeys.add(item.key);
      folderItems.push(item);
    }

    folderItems.sort(compareFolderItems);

    return {
      folderId: rootNode.folder.id,
      name: rootNode.folder.name,
      totalCount: folderItems.length,
      awaitingCount: folderItems.filter(isWallItemAwaiting).length,
      workingCount: folderItems.filter(isWallItemWorking).length,
      aggregatedStatus: aggregateTeammateStatus(folderItems.map((item) => item.status)),
      previewItems: folderItems.slice(0, 2),
      items: folderItems,
    };
  });

  const wallKeys = new Set(wallItems.map((item) => item.key));
  const recentItems = items
    .filter((item) => !wallKeys.has(item.key))
    .sort(compareByActivityDesc);

  const filteredItems =
    filter === 'awaiting'
      ? awaitingItems
      : filter === 'working'
        ? workingItems
        : filter === 'bots'
          ? [...items].sort(compareByActivityDesc)
          : recentItems;

  return {
    counts: {
      total: items.length,
      awaiting: awaitingItems.length,
      working: workingItems.length,
      done: doneCount,
    },
    wallItems,
    wallUsesFallback,
    awaitingItems,
    workingItems,
    folderCards,
    recentItems,
    filteredItems,
  };
}
