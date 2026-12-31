// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

import {
  isCollapsedTeammateAvatarsStorageEvent,
  isPinnedBotGroupsStorageEvent,
  readCollapsedTeammateAvatars,
  readCollapsedTeammateAvatarsPreference,
  readHiddenRemoteBotKeys,
  readLastTeammatesListMode,
  readPinnedBotGroups,
  readTeammatesCollapsedComputers,
  readTeammatesCollapsedFolders,
  readTeammatesCompactDensity,
  readTeammatesGroupByComputer,
  readTeammatesSectionCollapsed,
  readTeammatesViewMode,
  readTeammatesWallShortcuts,
  writeCollapsedTeammateAvatars,
  writeHiddenRemoteBotKeys,
  writePinnedBotGroups,
  writeTeammatesCollapsedComputers,
  writeTeammatesCollapsedFolders,
  writeTeammatesCompactDensity,
  writeTeammatesGroupByComputer,
  writeTeammatesSectionCollapsed,
  writeTeammatesViewMode,
  writeTeammatesWallShortcuts,
} from '../teammatesSectionPrefs';
beforeEach(() => localStorage.clear());

describe('teammates section collapse preference', () => {
  it('defaults to expanded and keeps each account separate', () => {
    expect(readTeammatesSectionCollapsed('owner-a')).toBe(false);
    writeTeammatesSectionCollapsed('owner-a', true);
    expect(readTeammatesSectionCollapsed('owner-a')).toBe(true);
    expect(readTeammatesSectionCollapsed('owner-b')).toBe(false);
    writeTeammatesSectionCollapsed('owner-a', false);
    expect(readTeammatesSectionCollapsed('owner-a')).toBe(false);
  });

  it('stays expanded without an account and never persists for it', () => {
    writeTeammatesSectionCollapsed(null, true);
    expect(readTeammatesSectionCollapsed(null)).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  it('treats unknown stored values as the expanded default', () => {
    localStorage.setItem('sidebar.teammatesSection.v1.owner.owner-a', 'sideways');
    expect(readTeammatesSectionCollapsed('owner-a')).toBe(false);
  });
});

describe('teammates hierarchy display and folder preferences', () => {
  it('persists collapsed folder and computer IDs per owner and ignores null owners', () => {
    expect(readTeammatesCollapsedFolders('owner-a').size).toBe(0);
    writeTeammatesCollapsedFolders('owner-a', new Set(['folder-1', 'folder-2', '']));
    expect(Array.from(readTeammatesCollapsedFolders('owner-a'))).toEqual(['folder-1', 'folder-2']);
    expect(readTeammatesCollapsedFolders('owner-b').size).toBe(0);

    writeTeammatesCollapsedFolders(null, ['folder-x']);
    expect(readTeammatesCollapsedFolders(null).size).toBe(0);

    writeTeammatesCollapsedComputers('owner-a', ['local', 'dev-1']);
    expect(Array.from(readTeammatesCollapsedComputers('owner-a'))).toEqual(['local', 'dev-1']);
    expect(readTeammatesCollapsedComputers('owner-b').size).toBe(0);
    writeTeammatesCollapsedComputers(null, ['local']);
    expect(readTeammatesCollapsedComputers(null).size).toBe(0);
  });

  it('falls back to empty sets on corrupted stored JSON', () => {
    localStorage.setItem('sidebar.teammatesCollapsedFolders.v1.owner.owner-a', '{not-json');
    localStorage.setItem('sidebar.teammatesCollapsedComputers.v1.owner.owner-a', '"not-an-array"');
    expect(readTeammatesCollapsedFolders('owner-a').size).toBe(0);
    expect(readTeammatesCollapsedComputers('owner-a').size).toBe(0);
  });

  it('persists groupByComputer and compactDensity per owner with false defaults', () => {
    expect(readTeammatesGroupByComputer('owner-a')).toBe(false);
    expect(readTeammatesCompactDensity('owner-a')).toBe(false);

    writeTeammatesGroupByComputer('owner-a', true);
    writeTeammatesCompactDensity('owner-a', true);
    expect(readTeammatesGroupByComputer('owner-a')).toBe(true);
    expect(readTeammatesCompactDensity('owner-a')).toBe(true);
    expect(readTeammatesGroupByComputer('owner-b')).toBe(false);
    expect(readTeammatesCompactDensity('owner-b')).toBe(false);

    writeTeammatesGroupByComputer(null, true);
    writeTeammatesCompactDensity(null, true);
    expect(readTeammatesGroupByComputer(null)).toBe(false);
    expect(readTeammatesCompactDensity(null)).toBe(false);

    localStorage.setItem('sidebar.teammatesGroupByComputer.v1.owner.owner-b', 'yes');
    localStorage.setItem('sidebar.teammatesCompactDensity.v1.owner.owner-b', 'compact');
    expect(readTeammatesGroupByComputer('owner-b')).toBe(false);
    expect(readTeammatesCompactDensity('owner-b')).toBe(false);
  });
});

it('restores compact lists only for the chosen account and falls back to list for unknown modes', () => {
  writeTeammatesViewMode('owner-a', 'compact');
  expect(readTeammatesViewMode('owner-a')).toBe('compact');
  expect(readTeammatesViewMode('owner-b')).toBe('list');
  localStorage.setItem('sidebar.teammatesView.v1.owner.owner-a', 'unknown');
  expect(readTeammatesViewMode('owner-a')).toBe('list');
});
it('stores icon mode independently from collapse and other accounts', () => {
  writeTeammatesViewMode('owner-a', 'icons');
  writeTeammatesSectionCollapsed('owner-a', true);
  expect(readTeammatesViewMode('owner-a')).toBe('icons');
  expect(readTeammatesViewMode('owner-b')).toBe('list');
  writeTeammatesSectionCollapsed('owner-a', false);
  expect(readTeammatesViewMode('owner-a')).toBe('icons');
});

it('supports wall view mode and remembers wall, compact, or list when switching to icons', () => {
  expect(readLastTeammatesListMode('owner-a')).toBe('list');

  writeTeammatesViewMode('owner-a', 'wall');
  expect(readTeammatesViewMode('owner-a')).toBe('wall');
  expect(readTeammatesViewMode('owner-b')).toBe('list');

  writeTeammatesViewMode('owner-a', 'icons');
  expect(readTeammatesViewMode('owner-a')).toBe('icons');
  expect(readLastTeammatesListMode('owner-a')).toBe('wall');

  writeTeammatesViewMode('owner-a', 'compact');
  writeTeammatesViewMode('owner-a', 'icons');
  expect(readLastTeammatesListMode('owner-a')).toBe('compact');

  writeTeammatesViewMode('owner-a', 'list');
  writeTeammatesViewMode('owner-a', 'icons');
  expect(readLastTeammatesListMode('owner-a')).toBe('list');

  localStorage.setItem('sidebar.teammatesLastList.v1.owner.owner-b', 'icons');
  expect(readLastTeammatesListMode('owner-b')).toBe('list');
});

it('persists wall shortcuts flag per owner with false default', () => {
  expect(readTeammatesWallShortcuts('owner-a')).toBe(false);
  writeTeammatesWallShortcuts('owner-a', true);
  expect(readTeammatesWallShortcuts('owner-a')).toBe(true);
  expect(readTeammatesWallShortcuts('owner-b')).toBe(false);

  writeTeammatesWallShortcuts('owner-a', false);
  expect(readTeammatesWallShortcuts('owner-a')).toBe(false);

  writeTeammatesWallShortcuts(null, true);
  expect(readTeammatesWallShortcuts(null)).toBe(false);

  localStorage.setItem('sidebar.teammatesWallShortcuts.v1.owner.owner-b', 'yes');
  expect(readTeammatesWallShortcuts('owner-b')).toBe(false);
});

it('defaults collapsed avatars off and stores the explicit choice independently per account', () => {
  expect(readCollapsedTeammateAvatarsPreference('owner-a')).toBeNull();
  expect(readCollapsedTeammateAvatars('owner-a')).toBe(false);
  writeTeammatesSectionCollapsed('owner-a', true);
  writeTeammatesViewMode('owner-a', 'icons');
  expect(writeCollapsedTeammateAvatars('owner-a', true)).toBe(true);
  expect(readCollapsedTeammateAvatarsPreference('owner-a')).toBe(true);
  expect(readCollapsedTeammateAvatars('owner-a')).toBe(true);
  expect(readCollapsedTeammateAvatarsPreference('owner-b')).toBeNull();
  expect(readCollapsedTeammateAvatars('owner-b')).toBe(false);
  expect(readTeammatesSectionCollapsed('owner-a')).toBe(true);
  expect(readTeammatesViewMode('owner-a')).toBe('icons');
  expect(writeCollapsedTeammateAvatars('owner-a', false)).toBe(true);
  expect(readCollapsedTeammateAvatarsPreference('owner-a')).toBe(false);
  expect(readCollapsedTeammateAvatars('owner-a')).toBe(false);
  expect(writeCollapsedTeammateAvatars(null, true)).toBe(false);
  expect(readCollapsedTeammateAvatarsPreference(null)).toBeNull();
  expect(readCollapsedTeammateAvatars(null)).toBe(false);
  localStorage.setItem('sidebar.teammatesCollapsedAvatars.v1.owner.owner-b', 'unknown');
  expect(readCollapsedTeammateAvatarsPreference('owner-b')).toBeNull();
  expect(readCollapsedTeammateAvatars('owner-b')).toBe(false);

  expect(isCollapsedTeammateAvatarsStorageEvent(new StorageEvent('storage', { key: 'sidebar.teammatesCollapsedAvatars.v1.owner.owner-a' }), 'owner-a')).toBe(true);
  expect(isCollapsedTeammateAvatarsStorageEvent(new StorageEvent('storage', { key: null }), 'owner-a')).toBe(true);
  expect(isCollapsedTeammateAvatarsStorageEvent(new StorageEvent('storage', { key: 'sidebar.teammatesCollapsedAvatars.v1.owner.owner-b' }), 'owner-a')).toBe(false);
  expect(isCollapsedTeammateAvatarsStorageEvent(new StorageEvent('storage', { key: null }), null)).toBe(false);
});

it('stores hidden remote companion keys per account and tolerates malformed storage', () => {
  expect(readHiddenRemoteBotKeys('owner-a')).toEqual([]);
  writeHiddenRemoteBotKeys('owner-a', ['mac-1:bot-a', 'mac-1:bot-a', '', 'mac-2:bot-b']);
  expect(readHiddenRemoteBotKeys('owner-a')).toEqual(['mac-1:bot-a', 'mac-2:bot-b']);
  expect(readHiddenRemoteBotKeys('owner-b')).toEqual([]);

  writeHiddenRemoteBotKeys(null, ['mac-1:bot-a']);
  expect(readHiddenRemoteBotKeys(null)).toEqual([]);

  localStorage.setItem('sidebar.hiddenRemoteBots.v1.owner.owner-b', '{bad json');
  expect(readHiddenRemoteBotKeys('owner-b')).toEqual([]);
  localStorage.setItem('sidebar.hiddenRemoteBots.v1.owner.owner-b', JSON.stringify({ not: 'array' }));
  expect(readHiddenRemoteBotKeys('owner-b')).toEqual([]);
});

it('stores pinned group timestamps per account and tolerates malformed storage', () => {
  expect(readPinnedBotGroups('owner-a')).toEqual({});
  expect(writePinnedBotGroups('owner-a', { g1: 100, g2: 200, '': 300, badZero: 0, badNeg: -5, badNaN: Number.NaN })).toBe(true);
  expect(readPinnedBotGroups('owner-a')).toEqual({ g1: 100, g2: 200 });
  expect(readPinnedBotGroups('owner-b')).toEqual({});

  expect(writePinnedBotGroups(null, { g1: 100 })).toBe(false);
  expect(readPinnedBotGroups(null)).toEqual({});

  localStorage.setItem('sidebar.pinnedBotGroups.v1.owner.owner-b', '{bad json');
  expect(readPinnedBotGroups('owner-b')).toEqual({});
  localStorage.setItem('sidebar.pinnedBotGroups.v1.owner.owner-b', JSON.stringify(['g1']));
  expect(readPinnedBotGroups('owner-b')).toEqual({});
  localStorage.setItem('sidebar.pinnedBotGroups.v1.owner.owner-b', JSON.stringify({ g1: '100', g2: 250 }));
  expect(readPinnedBotGroups('owner-b')).toEqual({ g2: 250 });

  expect(isPinnedBotGroupsStorageEvent(new StorageEvent('storage', { key: 'sidebar.pinnedBotGroups.v1.owner.owner-a' }), 'owner-a')).toBe(true);
  expect(isPinnedBotGroupsStorageEvent(new StorageEvent('storage', { key: null }), 'owner-a')).toBe(true);
  expect(isPinnedBotGroupsStorageEvent(new StorageEvent('storage', { key: 'sidebar.pinnedBotGroups.v1.owner.owner-b' }), 'owner-a')).toBe(false);
  expect(isPinnedBotGroupsStorageEvent(new StorageEvent('storage', { key: null }), null)).toBe(false);
});
