import {
  runWindowsVirtualNative,
  type WindowsVirtualMonitor,
  type WindowsVirtualSnapshot,
} from './windowsVirtualDisplayNative';

/** Native boundary is injectable; all planning, verification and recovery policy stays here. */
export interface WindowsVirtualDisplayPort {
  inspect(): Promise<WindowsVirtualSnapshot>;
  apply(snapshot: WindowsVirtualSnapshot): Promise<WindowsVirtualSnapshot>;
  save(snapshot: WindowsVirtualSnapshot): Promise<void>;
}
export const windowsVirtualDisplayNative = {
  inspect: () => runWindowsVirtualNative<WindowsVirtualSnapshot>('inspect'),
  apply: (snapshot: WindowsVirtualSnapshot) =>
    runWindowsVirtualNative<WindowsVirtualSnapshot>('apply', snapshot),
};

/** Recovery may see broken geometry; only these fields establish safe addressing. */
function validateVirtualIdentity(snapshot: WindowsVirtualSnapshot): void {
  if (
    !snapshot ||
    !Array.isArray(snapshot.displays) ||
    !snapshot.displays.length ||
    snapshot.displays.length > 64 ||
    !Number.isSafeInteger(snapshot.sessionId) ||
    snapshot.sessionId <= 0 ||
    typeof snapshot.inputDesktop !== 'string'
  )
    throw new Error('INVALID_SNAPSHOT');
  const names = new Set<string>();
  for (const d of snapshot.displays) {
    if (
      !d ||
      typeof d.name !== 'string' ||
      !/^\\\\\.\\DISPLAY\d+$/.test(d.name) ||
      names.has(d.name) ||
      typeof d.adapter !== 'string' ||
      typeof d.monitorId !== 'string' ||
      !d.monitorId
    )
      throw new Error('INVALID_SNAPSHOT');
    names.add(d.name);
  }
}

export function validateVirtualSnapshot(snapshot: WindowsVirtualSnapshot): void {
  validateVirtualIdentity(snapshot);
  for (const d of snapshot.displays) {
    if (
      typeof d.primary !== 'boolean' ||
      typeof d.mode !== 'string' ||
      !/^[A-Za-z0-9+/]{294}==$/.test(d.mode) ||
      Buffer.from(d.mode, 'base64').length !== 220 ||
      ![d.x, d.y, d.width, d.height, d.orientation, d.frequency].every(Number.isSafeInteger) ||
      Math.abs(d.x) > 65535 ||
      Math.abs(d.y) > 65535 ||
      d.width < 128 ||
      d.height < 128 ||
      d.width > 32768 ||
      d.height > 32768
    )
      throw new Error('INVALID_SNAPSHOT');
    const mode = Buffer.from(d.mode, 'base64');
    if (
      mode.readUInt16LE(68) !== 220 ||
      mode.readUInt16LE(70) !== 0 ||
      mode.readUInt32LE(172) !== d.width ||
      mode.readUInt32LE(176) !== d.height ||
      mode.readUInt32LE(84) !== d.orientation ||
      mode.readUInt32LE(184) !== d.frequency
    )
      throw new Error('INVALID_MODE_SNAPSHOT');
  }
  const primary = snapshot.displays.filter((d) => d.primary);
  if (primary.length !== 1 || primary[0].x !== 0 || primary[0].y !== 0)
    throw new Error('INVALID_PRIMARY');
  // Clone/mirror topology needs CCD path restoration, not independent GDI positions.
  for (let i = 0; i < snapshot.displays.length; i++)
    for (let j = i + 1; j < snapshot.displays.length; j++) {
      const a = snapshot.displays[i],
        b = snapshot.displays[j];
      if (
        a.x < b.x + b.width &&
        b.x < a.x + a.width &&
        a.y < b.y + b.height &&
        b.y < a.y + a.height
      )
        throw new Error('OVERLAPPING_TOPOLOGY_UNSUPPORTED');
    }
}

function requireInteractive(snapshot: WindowsVirtualSnapshot): void {
  validateVirtualSnapshot(snapshot);
  if (snapshot.inputDesktop !== 'Default') throw new Error('INTERACTIVE_DESKTOP_UNAVAILABLE');
}

function sameDevices(a: WindowsVirtualSnapshot, b: WindowsVirtualSnapshot): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.displays.length === b.displays.length &&
    a.displays.every((d) =>
      b.displays.some(
        (e) => e.name === d.name && e.monitorId === d.monitorId && e.adapter === d.adapter,
      ),
    )
  );
}

export function virtualLayoutMatches(
  a: WindowsVirtualSnapshot,
  b: WindowsVirtualSnapshot,
): boolean {
  return (
    sameDevices(a, b) &&
    a.displays.every((d) => {
      const e = b.displays.find((e) => e.name === d.name)!;
      return (
        d.primary === e.primary &&
        d.x === e.x &&
        d.y === e.y &&
        d.width === e.width &&
        d.height === e.height &&
        d.orientation === e.orientation &&
        d.frequency === e.frequency
      );
    })
  );
}

/** Adapter names are discovery hints, NOT proof of an installed/supported driver or an unlocked session. */
export function virtualDisplayCandidates(
  snapshot: WindowsVirtualSnapshot,
): WindowsVirtualMonitor[] {
  return snapshot.displays.filter((d) => /virtual|idd|indirect/i.test(d.adapter));
}

export function planVirtualPrimary(
  snapshot: WindowsVirtualSnapshot,
  name: string,
): WindowsVirtualSnapshot {
  requireInteractive(snapshot);
  const target = snapshot.displays.find((d) => d.name === name);
  if (!target) throw new Error('DISPLAY_MISSING');
  if (!virtualDisplayCandidates(snapshot).includes(target))
    throw new Error('VIRTUAL_ADAPTER_NOT_IDENTIFIED');
  const planned = {
    ...snapshot,
    displays: snapshot.displays.map((d) => ({
      ...d,
      x: d.x - target.x,
      y: d.y - target.y,
      primary: d.name === name,
    })),
  };
  validateVirtualSnapshot(planned);
  return planned;
}

/** Restore only the same connected devices and Windows session; never guess after hotplug. */
export async function restoreVirtualLayout(
  port: WindowsVirtualDisplayPort,
  original: WindowsVirtualSnapshot,
): Promise<WindowsVirtualSnapshot> {
  validateVirtualSnapshot(original);
  const current = await port.inspect();
  validateVirtualIdentity(current);
  if (current.inputDesktop !== 'Default') throw new Error('INTERACTIVE_DESKTOP_UNAVAILABLE');
  if (!sameDevices(original, current)) throw new Error('TOPOLOGY_CHANGED_MANUAL_RECOVERY_REQUIRED');
  await port.apply(original);
  const readback = await port.inspect();
  requireInteractive(readback);
  if (!virtualLayoutMatches(original, readback)) throw new Error('RESTORE_READBACK_MISMATCH');
  return readback;
}

/** One explicitly approved, bounded exercise. Save before staging, always restore after any attempted write. */
export async function exerciseVirtualPrimary<T>(
  port: WindowsVirtualDisplayPort,
  name: string,
  exercise: (display: WindowsVirtualMonitor) => Promise<T>,
): Promise<{ result: T; restored: WindowsVirtualSnapshot }> {
  const original = await port.inspect();
  const desired = planVirtualPrimary(original, name);
  await port.save(original); // A failed durable save must prevent all native writes.
  const before = await port.inspect();
  requireInteractive(before);
  if (!virtualLayoutMatches(original, before)) throw new Error('LAYOUT_CHANGED_BEFORE_APPLY');
  let result!: T;
  let restored!: WindowsVirtualSnapshot;
  let operationFailed = false;
  let operationError: unknown;
  try {
    await port.apply(desired);
    const actual = await port.inspect();
    requireInteractive(actual);
    if (!virtualLayoutMatches(desired, actual)) throw new Error('PRIMARY_READBACK_MISMATCH');
    result = await exercise(actual.displays.find((d) => d.name === name)!);
  } catch (error) {
    operationFailed = true;
    operationError = error;
  } finally {
    // Keep both failures (including their native causes), also visible to the CLI's String(error).
    try {
      restored = await restoreVirtualLayout(port, original);
    } catch (recoveryError) {
      if (operationFailed)
        throw new AggregateError(
          [operationError, recoveryError],
          `VIRTUAL_DISPLAY_OPERATION_AND_RESTORE_FAILED: operation=${String(operationError)}; recovery=${String(recoveryError)}`,
        );
      throw recoveryError;
    }
  }
  if (operationFailed) throw operationError;
  return { result, restored };
}
