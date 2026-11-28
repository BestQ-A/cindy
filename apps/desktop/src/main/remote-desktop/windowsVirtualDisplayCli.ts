import { mkdtemp, open, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  exerciseVirtualPrimary,
  restoreVirtualLayout,
  virtualDisplayCandidates,
  windowsVirtualDisplayNative,
} from './windowsVirtualDisplay';
import {
  runWindowsVirtualNative,
  type WindowsVirtualSnapshot,
} from './windowsVirtualDisplayNative';

/** Explicit developer CLI only; importing the production module never changes a display. */
async function main(): Promise<void> {
  const [command = 'inspect', argument, approval] = process.argv.slice(2);
  if (command === 'inspect') {
    const snapshot = await windowsVirtualDisplayNative.inspect();
    process.stdout.write(
      JSON.stringify(
        { ...snapshot, candidates: virtualDisplayCandidates(snapshot).map((d) => d.name) },
        null,
        2,
      ) + '\n',
    );
    return;
  }
  if (
    approval !== '--approve-desktop-change' ||
    !argument ||
    !['exercise', 'restore'].includes(command)
  )
    throw new Error(
      'Usage: inspect | exercise DISPLAY --approve-desktop-change | restore SNAPSHOT --approve-desktop-change',
    );
  const port = {
    ...windowsVirtualDisplayNative,
    async save(snapshot: WindowsVirtualSnapshot) {
      const directory = await mkdtemp(path.join(tmpdir(), 'cindy-virtual-display-'));
      const file = path.join(directory, 'original.json');
      const handle = await open(file, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(snapshot));
        await handle.sync();
      } finally {
        await handle.close();
      }
      process.stdout.write(`Recovery snapshot: ${file}\n`);
    },
  };
  if (command === 'restore') {
    const text = await readFile(argument, 'utf8');
    if (text.length > 128 * 1024) throw new Error('SNAPSHOT_TOO_LARGE');
    const snapshot = JSON.parse(text) as WindowsVirtualSnapshot;
    process.stdout.write(
      JSON.stringify(await restoreVirtualLayout(port, snapshot), null, 2) + '\n',
    );
    return;
  }
  const receipt = await exerciseVirtualPrimary(port, argument, async (display) => {
    const result = await runWindowsVirtualNative<{
      centerArgb: number;
      expectedArgb: number;
      pointerX: number;
      pointerY: number;
      windowX: number;
      windowY: number;
    }>('probe', display);
    if (
      result.centerArgb !== result.expectedArgb ||
      result.pointerX !== display.x + 96 ||
      result.pointerY !== display.y + 96 ||
      result.windowX !== display.x + 32 ||
      result.windowY !== display.y + 32
    )
      throw new Error('WINDOW_CAPTURE_POINTER_READBACK_MISMATCH');
    return result;
  });
  process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
}
main().catch((error) => {
  process.stderr.write(String(error) + '\n');
  process.exitCode = 1;
});
