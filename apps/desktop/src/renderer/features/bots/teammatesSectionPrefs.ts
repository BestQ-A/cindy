import {
  readSidebarOwnerStorage,
  sidebarOwnerStorageKey,
  writeSidebarOwnerStorage,
} from '@/lib/sidebarOwnerStorage';

const KEY = 'sidebar.teammatesSection.v1';
const COLLAPSED_FOLDERS_KEY = 'sidebar.teammatesCollapsedFolders.v1';
const COLLAPSED_COMPUTERS_KEY = 'sidebar.teammatesCollapsedComputers.v1';
const GROUP_BY_COMPUTER_KEY = 'sidebar.teammatesGroupByComputer.v1';
const COMPACT_DENSITY_KEY = 'sidebar.teammatesCompactDensity.v1';

function readOwnerFlag(key: string, ownerId: string | null): boolean {
  return readSidebarOwnerStorage(key, ownerId) === '1';
}

function writeOwnerFlag(key: string, ownerId: string | null, value: boolean): void {
  writeSidebarOwnerStorage(key, ownerId, value ? '1' : '0');
}

function readOwnerIdSet(key: string, ownerId: string | null): Set<string> {
  const raw = readSidebarOwnerStorage(key, ownerId);
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}

function writeOwnerIdSet(
  key: string,
  ownerId: string | null,
  ids: ReadonlySet<string> | readonly string[],
): void {
  const unique = Array.from(new Set(Array.from(ids).filter((id) => typeof id === 'string' && id.length > 0)));
  writeSidebarOwnerStorage(key, ownerId, JSON.stringify(unique));
}

export function readTeammatesSectionCollapsed(ownerId: string | null): boolean {
  return readSidebarOwnerStorage(KEY, ownerId) === 'collapsed';
}

export function writeTeammatesSectionCollapsed(ownerId: string | null, collapsed: boolean): void {
  writeSidebarOwnerStorage(KEY, ownerId, collapsed ? 'collapsed' : 'expanded');
}

/** Reads collapsed hierarchy folder IDs for the current data owner. */
export function readTeammatesCollapsedFolders(ownerId: string | null): Set<string> {
  return readOwnerIdSet(COLLAPSED_FOLDERS_KEY, ownerId);
}

/** Persists collapsed hierarchy folder IDs for the current data owner. */
export function writeTeammatesCollapsedFolders(
  ownerId: string | null,
  folderIds: ReadonlySet<string> | readonly string[],
): void {
  writeOwnerIdSet(COLLAPSED_FOLDERS_KEY, ownerId, folderIds);
}

/** Reads collapsed computer group keys for the current data owner. */
export function readTeammatesCollapsedComputers(ownerId: string | null): Set<string> {
  return readOwnerIdSet(COLLAPSED_COMPUTERS_KEY, ownerId);
}

/** Persists collapsed computer group keys for the current data owner. */
export function writeTeammatesCollapsedComputers(
  ownerId: string | null,
  computerIds: ReadonlySet<string> | readonly string[],
): void {
  writeOwnerIdSet(COLLAPSED_COMPUTERS_KEY, ownerId, computerIds);
}

/** Reads whether teammates are grouped under outer computer sections. */
export function readTeammatesGroupByComputer(ownerId: string | null): boolean {
  return readOwnerFlag(GROUP_BY_COMPUTER_KEY, ownerId);
}

/** Persists whether teammates are grouped under outer computer sections. */
export function writeTeammatesGroupByComputer(ownerId: string | null, enabled: boolean): void {
  writeOwnerFlag(GROUP_BY_COMPUTER_KEY, ownerId, enabled);
}

/** Reads whether teammate rows use single-line compact density. */
export function readTeammatesCompactDensity(ownerId: string | null): boolean {
  return readOwnerFlag(COMPACT_DENSITY_KEY, ownerId);
}

/** Persists whether teammate rows use single-line compact density. */
export function writeTeammatesCompactDensity(ownerId: string | null, compact: boolean): void {
  writeOwnerFlag(COMPACT_DENSITY_KEY, ownerId, compact);
}

export type TeammatesViewMode = 'wall' | 'icons' | 'list' | 'compact';
const VIEW_KEY = 'sidebar.teammatesView.v1';
const LAST_LIST_KEY = 'sidebar.teammatesLastList.v1';
const WALL_SHORTCUTS_KEY = 'sidebar.teammatesWallShortcuts.v1';

export function readLastTeammatesListMode(ownerId: string | null): 'wall' | 'compact' | 'list' {
  const mode = readSidebarOwnerStorage(LAST_LIST_KEY, ownerId);
  return mode === 'wall' || mode === 'compact' ? mode : 'list';
}

export function readTeammatesViewMode(ownerId: string | null): TeammatesViewMode {
  const mode = readSidebarOwnerStorage(VIEW_KEY, ownerId);
  return mode === 'wall' || mode === 'icons' || mode === 'compact' ? mode : 'list';
}

export function writeTeammatesViewMode(ownerId: string | null, mode: TeammatesViewMode): void {
  if (mode === 'icons') {
    const previous = readTeammatesViewMode(ownerId);
    if (previous !== 'icons') writeSidebarOwnerStorage(LAST_LIST_KEY, ownerId, previous);
  }
  writeSidebarOwnerStorage(VIEW_KEY, ownerId, mode);
}

/** Reads whether teammates wall keyboard shortcuts are enabled for the current data owner. */
export function readTeammatesWallShortcuts(ownerId: string | null): boolean {
  return readOwnerFlag(WALL_SHORTCUTS_KEY, ownerId);
}

/** Persists whether teammates wall keyboard shortcuts are enabled for the current data owner. */
export function writeTeammatesWallShortcuts(ownerId: string | null, enabled: boolean): void {
  writeOwnerFlag(WALL_SHORTCUTS_KEY, ownerId, enabled);
}

const COLLAPSED_AVATARS_KEY = 'sidebar.teammatesCollapsedAvatars.v1';

export function readCollapsedTeammateAvatarsPreference(ownerId: string | null): boolean | null {
  const raw = readSidebarOwnerStorage(COLLAPSED_AVATARS_KEY, ownerId);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

export function readCollapsedTeammateAvatars(ownerId: string | null): boolean {
  return readCollapsedTeammateAvatarsPreference(ownerId) === true;
}

export function writeCollapsedTeammateAvatars(ownerId: string | null, enabled: boolean): boolean {
  return writeSidebarOwnerStorage(COLLAPSED_AVATARS_KEY, ownerId, String(enabled));
}

export function isCollapsedTeammateAvatarsStorageEvent(event: StorageEvent, ownerId: string | null): boolean {
  return Boolean(ownerId) && (event.key === null || event.key === sidebarOwnerStorageKey(COLLAPSED_AVATARS_KEY, ownerId!));
}

const HIDDEN_REMOTE_BOTS_KEY = 'sidebar.hiddenRemoteBots.v1';

export function readHiddenRemoteBotKeys(ownerId: string | null): string[] {
  const raw = readSidebarOwnerStorage(HIDDEN_REMOTE_BOTS_KEY, ownerId);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))];
  } catch {
    return [];
  }
}

export function writeHiddenRemoteBotKeys(ownerId: string | null, keys: readonly string[]): void {
  const unique = [...new Set(keys.filter((item) => typeof item === 'string' && item.length > 0))];
  writeSidebarOwnerStorage(HIDDEN_REMOTE_BOTS_KEY, ownerId, JSON.stringify(unique));
}

export function isHiddenRemoteBotsStorageEvent(event: StorageEvent, ownerId: string | null): boolean {
  return Boolean(ownerId) && (event.key === null || event.key === sidebarOwnerStorageKey(HIDDEN_REMOTE_BOTS_KEY, ownerId!));
}

const LOCALLY_HIDDEN_BOT_GROUPS_KEY = 'sidebar.locallyHiddenBotGroups.v1';

export function readLocallyHiddenBotGroupIds(ownerId: string | null): string[] {
  const raw = readSidebarOwnerStorage(LOCALLY_HIDDEN_BOT_GROUPS_KEY, ownerId);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))];
  } catch {
    return [];
  }
}

export function writeLocallyHiddenBotGroupIds(ownerId: string | null, ids: readonly string[]): boolean {
  const unique = [...new Set(ids.filter((item) => typeof item === 'string' && item.length > 0))];
  if (!ownerId || !writeSidebarOwnerStorage(LOCALLY_HIDDEN_BOT_GROUPS_KEY, ownerId, JSON.stringify(unique))) return false;
  window.dispatchEvent(new StorageEvent('storage', { key: sidebarOwnerStorageKey(LOCALLY_HIDDEN_BOT_GROUPS_KEY, ownerId) }));
  return true;
}

export function isLocallyHiddenBotGroupsStorageEvent(event: StorageEvent, ownerId: string | null): boolean {
  return Boolean(ownerId) && (event.key === null || event.key === sidebarOwnerStorageKey(LOCALLY_HIDDEN_BOT_GROUPS_KEY, ownerId!));
}

const PINNED_BOT_GROUPS_KEY = 'sidebar.pinnedBotGroups.v1';

function normalizePinnedGroups(value: unknown): Record<string, number> {
  const pins: Record<string, number> = Object.create(null);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [id, timestamp] of Object.entries(value)) {
      if (id && typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
        pins[id] = timestamp;
      }
    }
  }
  return pins;
}

export function readPinnedBotGroups(ownerId: string | null): Record<string, number> {
  const raw = readSidebarOwnerStorage(PINNED_BOT_GROUPS_KEY, ownerId);
  try {
    return normalizePinnedGroups(raw && JSON.parse(raw));
  } catch {
    return normalizePinnedGroups(null);
  }
}

export function writePinnedBotGroups(
  ownerId: string | null,
  pinnedById: Readonly<Record<string, number>>,
): boolean {
  if (!ownerId || !writeSidebarOwnerStorage(PINNED_BOT_GROUPS_KEY, ownerId, JSON.stringify(normalizePinnedGroups(pinnedById)))) return false;
  window.dispatchEvent(new StorageEvent('storage', { key: sidebarOwnerStorageKey(PINNED_BOT_GROUPS_KEY, ownerId) }));
  return true;
}

export function unpinBotGroup(ownerId: string | null, groupId: string): boolean {
  const pins = readPinnedBotGroups(ownerId);
  if (!pins[groupId]) return true;
  delete pins[groupId];
  return writePinnedBotGroups(ownerId, pins);
}

export function isPinnedBotGroupsStorageEvent(event: StorageEvent, ownerId: string | null): boolean {
  return Boolean(ownerId) && (event.key === null || event.key === sidebarOwnerStorageKey(PINNED_BOT_GROUPS_KEY, ownerId!));
}
