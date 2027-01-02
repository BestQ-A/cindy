import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HASH_CACHE_MAX_FILES, invalidateSkillFileCache, listSkillFolderFiles } from '../botSkillFiles';

const mocks = vi.hoisted(() => ({
  chunks: [Buffer.from('body')] as Buffer[],
  statValue: { size: 4, mtimeMs: 1, mode: 0o644 },
  read: vi.fn(() => mocks.chunks),
  open: vi.fn(async () => ({
    read: async () => ({ buffer: Buffer.from('bo'), bytesRead: 2 }),
    close: async () => {},
  })),
}));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    createReadStream: mocks.read,
    promises: {
      ...fs.promises,
      readdir: async () => [{ name: 'note.md', isDirectory: () => false, isFile: () => true }],
      stat: async () => ({ ...mocks.statValue }),
      open: mocks.open,
    },
  };
});

beforeEach(() => {
  mocks.chunks = [Buffer.from('body')];
  mocks.statValue = { size: 4, mtimeMs: 1, mode: 0o644 };
  mocks.read.mockClear();
  mocks.open.mockClear();
});

describe('skill file hash cache', () => {
  it('reuses hashes across folders and evicts the least recently used path at capacity', async () => {
    const first = await listSkillFolderFiles('one');
    await listSkillFolderFiles('two');
    for (let i = 0; i < HASH_CACHE_MAX_FILES - 2; i++) await listSkillFolderFiles('other-' + i);
    expect(mocks.read).toHaveBeenCalledTimes(HASH_CACHE_MAX_FILES);
    expect(await listSkillFolderFiles('one')).toEqual(first);
    expect(mocks.read).toHaveBeenCalledTimes(HASH_CACHE_MAX_FILES);
    await listSkillFolderFiles('new');
    expect(await listSkillFolderFiles('one')).toEqual(first);
    expect(mocks.read).toHaveBeenCalledTimes(HASH_CACHE_MAX_FILES + 1);
    await listSkillFolderFiles('two');
    expect(mocks.read).toHaveBeenCalledTimes(HASH_CACHE_MAX_FILES + 2);
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it('detects shebang executability from stream chunks without fs.open and caches both hash and executable', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      mocks.chunks = [Buffer.alloc(0), Buffer.from('#'), Buffer.from('!'), Buffer.from('/bin/sh\n')];
      mocks.statValue = { size: 10, mtimeMs: 2, mode: 0o644 };
      const splitExec = await listSkillFolderFiles('shebang-split');
      expect(splitExec[0]?.executable).toBe(true);
      expect(mocks.read).toHaveBeenCalledTimes(1);
      expect(mocks.open).not.toHaveBeenCalled();

      // Cache hit must not re-stream or call fs.open
      const splitExecHit = await listSkillFolderFiles('shebang-split');
      expect(splitExecHit).toEqual(splitExec);
      expect(mocks.read).toHaveBeenCalledTimes(1);
      expect(mocks.open).not.toHaveBeenCalled();

      // Single-byte '#' and empty files are not executable
      mocks.chunks = [Buffer.from('#')];
      mocks.statValue = { size: 1, mtimeMs: 3, mode: 0o644 };
      expect((await listSkillFolderFiles('shebang-one-byte'))[0]?.executable).toBeUndefined();

      mocks.chunks = [];
      mocks.statValue = { size: 0, mtimeMs: 4, mode: 0o644 };
      expect((await listSkillFolderFiles('shebang-empty'))[0]?.executable).toBeUndefined();

      // Mode change invalidates entry even with identical size and mtimeMs
      mocks.chunks = [Buffer.from('#!/bin/sh\n')];
      mocks.statValue = { size: 10, mtimeMs: 2, mode: 0o755 };
      await listSkillFolderFiles('shebang-split');
      expect(mocks.read).toHaveBeenCalledTimes(4);
      expect(mocks.open).not.toHaveBeenCalled();
    } finally {
      platform.mockRestore();
    }
  });

  it('evicts only matching directory prefixes via invalidateSkillFileCache', async () => {
    await listSkillFolderFiles('inv-target');
    await listSkillFolderFiles('inv-target-sibling');
    expect(mocks.read).toHaveBeenCalledTimes(2);

    invalidateSkillFileCache('inv-target');

    await listSkillFolderFiles('inv-target-sibling');
    expect(mocks.read).toHaveBeenCalledTimes(2);

    await listSkillFolderFiles('inv-target');
    expect(mocks.read).toHaveBeenCalledTimes(3);
  });
});
