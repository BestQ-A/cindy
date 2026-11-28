import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AntigravityAcpDiscoveryResult, AntigravityAcpModelInfo } from '@cindy/maker-core';
import type { CatalogModel } from '@cindy/model-providers';

import {
  createAntigravityDiscoveryController,
  mapAntigravityDiscoveredModelsToCatalog,
  parseAntigravityModelsDiskCache,
  resolveAntigravityBinaryPath,
} from '../antigravityHostCore.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-antigravity-host-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveAntigravityBinaryPath', () => {
  it('prefers CINDY_ANTIGRAVITY_BIN when set and present on disk', () => {
    const dir = makeTempDir();
    const overrideBin = path.join(dir, 'custom-agy.exe');
    const localAppData = path.join(dir, 'local');
    const stdBin = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    fs.mkdirSync(path.dirname(stdBin), { recursive: true });
    fs.writeFileSync(overrideBin, '');
    fs.writeFileSync(stdBin, '');

    expect(
      resolveAntigravityBinaryPath(
        { CINDY_ANTIGRAVITY_BIN: overrideBin, LOCALAPPDATA: localAppData },
        { platform: 'win32', homedir: dir },
      ),
    ).toBe(overrideBin);
  });

  it('resolves Windows standard install paths without touching real home directory', () => {
    const fakeHome = 'C:\\Users\\IsolatedTestUser';
    const localBin = 'C:\\Users\\IsolatedTestUser\\AppData\\Local\\agy\\bin\\agy.exe';
    const geminiBin = 'C:\\Users\\IsolatedTestUser\\.gemini\\bin\\agy.exe';

    expect(
      resolveAntigravityBinaryPath(
        {},
        {
          platform: 'win32',
          homedir: fakeHome,
          existsSync: (p) => p === localBin,
        },
      ),
    ).toBe(localBin);

    expect(
      resolveAntigravityBinaryPath(
        { LOCALAPPDATA: 'D:\\CustomLocal' },
        {
          platform: 'win32',
          homedir: fakeHome,
          existsSync: (p) => p === geminiBin,
        },
      ),
    ).toBe(geminiBin);
  });

  it('resolves POSIX standard install paths in priority order', () => {
    const fakeHome = '/home/isolated-user';
    const expectedOrder = [
      '/home/isolated-user/.local/bin/agy',
      '/home/isolated-user/.gemini/bin/agy',
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy',
    ];

    for (const target of expectedOrder) {
      expect(
        resolveAntigravityBinaryPath(
          {},
          {
            platform: 'darwin',
            homedir: fakeHome,
            existsSync: (p) => p === target,
          },
        ),
      ).toBe(target);
    }
  });

  it('falls back to scanning PATH entries on Windows and POSIX', () => {
    const dir = makeTempDir();
    const pathBinDir = path.join(dir, 'path-bin');
    fs.mkdirSync(pathBinDir, { recursive: true });
    const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy';
    const pathBin = path.join(pathBinDir, exeName);
    fs.writeFileSync(pathBin, '');

    const sep = process.platform === 'win32' ? ';' : ':';
    const envPath = `${path.join(dir, 'missing-dir')}${sep}"${pathBinDir}"`;

    expect(
      resolveAntigravityBinaryPath(
        { PATH: envPath },
        {
          platform: process.platform,
          homedir: path.join(dir, 'empty-home'),
        },
      ),
    ).toBe(pathBin);
  });

  it('returns null when no binary exists anywhere', () => {
    const dir = makeTempDir();
    expect(
      resolveAntigravityBinaryPath(
        { CINDY_ANTIGRAVITY_BIN: path.join(dir, 'missing'), PATH: dir },
        { platform: 'linux', homedir: dir, existsSync: () => false },
      ),
    ).toBeNull();
  });
});

describe('mapAntigravityDiscoveredModelsToCatalog & parseAntigravityModelsDiskCache', () => {
  it('maps ACP models into CatalogModel entries and deduplicates by id', () => {
    const raw: AntigravityAcpModelInfo[] = [
      {
        id: 'gemini-3-pro',
        displayName: 'Gemini 3 Pro',
        description: 'High reasoning',
        contextWindow: 1_000_000,
        contextWindowVerified: true,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
      {
        id: 'gemini-3-pro',
        displayName: 'Duplicate Should Be Dropped',
        contextWindow: 500_000,
        contextWindowVerified: false,
        efforts: [],
        defaultEffort: null,
      },
      {
        id: 'gemini-3-flash',
        displayName: 'Gemini 3 Flash',
        contextWindow: 1_000_000,
        contextWindowVerified: false,
        efforts: [],
        defaultEffort: null,
      },
    ];

    const mapped = mapAntigravityDiscoveredModelsToCatalog(raw);
    expect(mapped).toHaveLength(2);
    expect(mapped[0]).toMatchObject({
      id: 'gemini-3-pro',
      name: 'Gemini 3 Pro',
      description: 'High reasoning',
      group: 'google',
      sortOrder: 0,
      contextWindow: 1_000_000,
      contextWindowVerified: true,
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsImageInput: true,
      status: 'active',
      defaultEnabled: true,
    });
    expect(mapped[1]).toMatchObject({
      id: 'gemini-3-flash',
      name: 'Gemini 3 Flash',
      group: 'google',
      sortOrder: 1,
      efforts: [],
      defaultEffort: null,
    });
    expect(mapped[1]?.contextWindowVerified).toBeUndefined();
  });

  it('rejects malformed cache JSON payloads safely', () => {
    expect(parseAntigravityModelsDiskCache(null)).toBeNull();
    expect(parseAntigravityModelsDiskCache({})).toBeNull();
    expect(parseAntigravityModelsDiskCache({ authenticated: 'yes', models: [] })).toBeNull();
  });
});

describe('createAntigravityDiscoveryController', () => {
  const sampleDiscovery: AntigravityAcpDiscoveryResult = {
    authenticated: true,
    version: '1.2.3',
    tierName: 'Google AI Ultra',
    models: [
      {
        id: 'gemini-3-pro',
        displayName: 'Gemini 3 Pro',
        contextWindow: 1_000_000,
        contextWindowVerified: true,
        efforts: ['low', 'high'],
        defaultEffort: 'high',
      },
    ],
    modes: [],
  };

  it('round-trips discovered models through the owner-scoped disk cache and deduplicates refresh', async () => {
    const dir = makeTempDir();
    const cacheFile = path.join(dir, 'antigravity-models-cache.json');
    const binaryPath = path.join(dir, 'agy');
    fs.writeFileSync(binaryPath, '');

    let applied: CatalogModel[] = [];
    const onConnectionChanged = vi.fn();
    let resolveDiscover!: (value: AntigravityAcpDiscoveryResult) => void;
    const discover = vi.fn(
      () =>
        new Promise<AntigravityAcpDiscoveryResult>((resolve) => {
          resolveDiscover = resolve;
        }),
    );

    const controller = createAntigravityDiscoveryController({
      cacheFilePath: () => cacheFile,
      getScopeKey: () => 'owner-1',
      resolveBinaryPath: () => binaryPath,
      discover,
      applyModels: (models) => {
        applied = models;
      },
      clearModels: () => {
        applied = [];
      },
      onConnectionChanged,
    });

    const p1 = controller.refreshModels();
    const p2 = controller.refreshModels();
    expect(discover).toHaveBeenCalledTimes(1);
    resolveDiscover(sampleDiscovery);
    expect(await Promise.all([p1, p2])).toEqual([true, true]);

    expect(applied.map((m) => m.id)).toEqual(['gemini-3-pro']);
    expect(controller.hasConnection({ allowSideEffects: false })).toBe(true);
    expect(onConnectionChanged).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(cacheFile)).toBe(true);

    // Cold reload in a brand-new controller instance must restore from disk without spawning discover
    let reloadedApplied: CatalogModel[] = [];
    const coldDiscover = vi.fn(async () => sampleDiscovery);
    const reloaded = createAntigravityDiscoveryController({
      cacheFilePath: () => cacheFile,
      getScopeKey: () => 'owner-1',
      resolveBinaryPath: () => binaryPath,
      discover: coldDiscover,
      applyModels: (models) => {
        reloadedApplied = models;
      },
      clearModels: () => {
        reloadedApplied = [];
      },
    });

    expect(await reloaded.loadFromDiskCache()).toBe(true);
    expect(coldDiscover).not.toHaveBeenCalled();
    expect(reloaded.hasConnection({ allowSideEffects: false })).toBe(true);
    expect(reloaded.getStateSnapshot()).toMatchObject({
      checked: true,
      authenticated: true,
      tierName: 'Google AI Ultra',
      agentVersion: '1.2.3',
    });
    expect(reloadedApplied.map((m) => m.id)).toEqual(['gemini-3-pro']);
  });

  it('triggers at most one non-blocking background refresh when allowSideEffects=true and never when false', async () => {
    const dir = makeTempDir();
    const cacheFile = path.join(dir, 'antigravity-models-cache.json');
    const binaryPath = path.join(dir, 'agy');
    fs.writeFileSync(binaryPath, '');

    let applied: CatalogModel[] = [];
    const discover = vi.fn(async () => sampleDiscovery);

    const controller = createAntigravityDiscoveryController({
      cacheFilePath: () => cacheFile,
      getScopeKey: () => 'owner-1',
      resolveBinaryPath: () => binaryPath,
      discover,
      applyModels: (models) => {
        applied = models;
      },
      clearModels: () => {
        applied = [];
      },
    });

    // Pure read must NOT trigger background discovery
    expect(controller.hasConnection({ allowSideEffects: false })).toBe(false);
    expect(discover).not.toHaveBeenCalled();

    // First side-effect read returns false immediately (non-blocking) and kicks off 1 background probe
    expect(controller.hasConnection({ allowSideEffects: true })).toBe(false);
    expect(controller.hasConnection({ allowSideEffects: true })).toBe(false);
    expect(discover).toHaveBeenCalledTimes(1);

    await vi.waitFor(() => {
      expect(controller.hasConnection({ allowSideEffects: false })).toBe(true);
    });
    expect(applied.map((m) => m.id)).toEqual(['gemini-3-pro']);
  });

  it('returns false immediately and skips discovery when binary is missing', async () => {
    const dir = makeTempDir();
    const discover = vi.fn(async () => sampleDiscovery);
    const controller = createAntigravityDiscoveryController({
      cacheFilePath: () => path.join(dir, 'antigravity-models-cache.json'),
      getScopeKey: () => 'owner-1',
      resolveBinaryPath: () => null,
      discover,
      applyModels: () => {},
      clearModels: () => {},
    });

    expect(controller.hasConnection({ allowSideEffects: true })).toBe(false);
    expect(await controller.refreshModels()).toBe(false);
    expect(discover).not.toHaveBeenCalled();
  });
});
