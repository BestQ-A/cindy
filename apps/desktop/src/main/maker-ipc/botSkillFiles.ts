import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';

export interface BotSkillFile {
  path: string;
  size: number;
  sha256: string;
  executable?: true;
}
export type LocalBotSkillFile = BotSkillFile & { absolutePath: string };

const SKIPPED_FOLDERS = new Set(['node_modules', '__pycache__', 'venv']);
const SKIPPED_NAMES = /\.(pem|key|p12|pfx)$/i;

function travels(name: string, folder: boolean): boolean {
  if (!name || name.startsWith('.')) return false;
  return folder ? !SKIPPED_FOLDERS.has(name) : !SKIPPED_NAMES.test(name);
}

export function isSkillFilePath(value: string): boolean {
  if (/[\\:\0]/.test(value) || value.toLowerCase() === 'skill.md') return false;
  const parts = value.split('/');
  return parts.every((part, index) => part !== '..' && travels(part, index < parts.length - 1));
}

export const HASH_CACHE_MAX_FILES = 32768;
const hashes = new Map<string, { size: number; mtimeMs: number; mode: number; sha256: string; executable: boolean }>();

function normalizeCachePath(value: string): string {
  const normalized = path.normalize(value);
  const trimmed = normalized.length > 1 && normalized.endsWith(path.sep) && !/^[A-Za-z]:\\$/.test(normalized)
    ? normalized.slice(0, -1)
    : normalized;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function invalidateSkillFileCache(dirPrefix: string): void {
  if (!dirPrefix) return;
  const prefix = normalizeCachePath(dirPrefix);
  const prefixWithSep = prefix.endsWith(path.sep) ? prefix : `${prefix}${path.sep}`;
  for (const key of hashes.keys()) {
    const normalizedKey = normalizeCachePath(key);
    if (normalizedKey === prefix || normalizedKey.startsWith(prefixWithSep)) {
      hashes.delete(key);
    }
  }
}

async function fileMeta(
  file: string,
  size: number,
  mtimeMs: number,
  mode: number,
): Promise<{ sha256: string; executable: boolean }> {
  const known = hashes.get(file);
  if (known && known.size === size && known.mtimeMs === mtimeMs && known.mode === mode) {
    hashes.delete(file);
    hashes.set(file, known);
    return { sha256: known.sha256, executable: known.executable };
  }
  const isWin32 = process.platform === 'win32';
  let firstByte = -1;
  let secondByte = -1;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    if (isWin32 && secondByte === -1 && buf.length > 0) {
      let idx = 0;
      if (firstByte === -1) {
        firstByte = buf[idx++]!;
      }
      if (secondByte === -1 && idx < buf.length) {
        secondByte = buf[idx]!;
      }
    }
    hash.update(buf);
  }
  const sha256 = hash.digest('hex');
  const executable = isWin32 ? (firstByte === 0x23 && secondByte === 0x21) : (mode & 0o111) !== 0;
  hashes.delete(file);
  hashes.set(file, { size, mtimeMs, mode, sha256, executable });
  if (hashes.size > HASH_CACHE_MAX_FILES) {
    const oldest = hashes.keys().next();
    if (!oldest.done) hashes.delete(oldest.value);
  }
  return { sha256, executable };
}

export async function listSkillFolderFiles(skillDir: string): Promise<LocalBotSkillFile[]> {
  const files: LocalBotSkillFile[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolutePath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (travels(entry.name, true)) await walk(absolutePath, relative);
      } else if (entry.isFile() && travels(entry.name, false) && isSkillFilePath(relative)) {
        const stat = await fs.stat(absolutePath);
        const { sha256, executable } = await fileMeta(absolutePath, stat.size, stat.mtimeMs, stat.mode);
        files.push({ path: relative, size: stat.size, sha256,
          ...(executable ? { executable: true as const } : {}), absolutePath });
      }
    }
  };
  await walk(skillDir, '');
  return files;
}

async function hasRealParents(skillDir: string, target: string): Promise<boolean> {
  const parts = path.relative(skillDir, path.dirname(target)).split(path.sep).filter(Boolean);
  let current = skillDir;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return true;
    if (!stat.isDirectory()) return false;
  }
  return true;
}

async function removeEmptyFolders(dir: string, root: string): Promise<void> {
  for (let current = dir; current !== root && current.startsWith(root); current = path.dirname(current)) {
    if ((await fs.readdir(current)).length) return;
    await fs.rmdir(current);
  }
}

export async function applySkillFolderFiles(skillDir: string, files: BotSkillFile[],
  fetch: (file: BotSkillFile) => Promise<string | null>, options: { removeOthers: boolean; keep?: string[] }): Promise<string[]> {
  const missing: string[] = [];
  const wanted = files.filter(file => isSkillFilePath(file.path));
  const current = new Map((await listSkillFolderFiles(skillDir)).map(file => [file.path, file]));
  if (options.removeOthers) {
    const keep = new Set([...wanted.map(file => file.path), ...(options.keep ?? [])]);
    for (const [relative, file] of current) {
      if (keep.has(relative)) continue;
      await fs.rm(file.absolutePath, { force: true });
      await removeEmptyFolders(path.dirname(file.absolutePath), skillDir);
    }
  }
  for (const file of wanted) {
    const target = path.join(skillDir, ...file.path.split('/'));
    if (current.get(file.path)?.sha256 !== file.sha256) {
      const source = file.size === 0 ? null : await fetch(file);
      if (source === null && file.size !== 0) { missing.push(file.path); continue; }
      const hash = createHash('sha256');
      if (source !== null) for await (const chunk of createReadStream(source)) hash.update(chunk as Buffer);
      if (hash.digest('hex') !== file.sha256) { missing.push(file.path); continue; }
      if (!await hasRealParents(skillDir, target)) { missing.push(file.path); continue; }
      const existing = await fs.lstat(target).catch(() => null);
      if (existing?.isDirectory() && !await fs.rmdir(target).then(() => true, () => false)) { missing.push(file.path); continue; }
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temporary = path.join(path.dirname(target), `.skill-${randomUUID()}.tmp`);
      try {
        if (source === null) await fs.writeFile(temporary, '');
        else await fs.copyFile(source, temporary);
        await fs.rename(temporary, target);
      } catch (error) {
        await fs.rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    }
    if (process.platform !== 'win32') await fs.chmod(target, file.executable ? 0o755 : 0o644);
  }
  return missing;
}
