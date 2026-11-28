import { describe, expect, it } from 'vitest';
import {
  exerciseVirtualPrimary,
  planVirtualPrimary,
  restoreVirtualLayout,
  virtualDisplayCandidates,
  virtualLayoutMatches,
  type WindowsVirtualDisplayPort,
} from '../windowsVirtualDisplay';
import type { WindowsVirtualSnapshot } from '../windowsVirtualDisplayNative';

/* Test value: production exercise/restore must save before mutation, verify native readback,
 * and restore on failure (task's no-real-desktop-damage constraint).
 * Existing viewerDisplay tests cover macOS/Linux mirrors, not Windows primary translation.
 * Minimal failures: negative-origin second monitor; failed save/apply/readback; hotplug.
 * VD-P-01: existing staging test did not mutate current; regressions below create a
 * same-device overlapping partial commit and test automatic/manual recovery, strict
 * identity/original/readback rejection, and retention of both operation/recovery errors.
 * Tier: unit, in-memory OS port only; no substituted planning/recovery logic, no real display writes.
 */
function snapshot(): WindowsVirtualSnapshot {
  const mode = (width: number, height: number) => {
    const bytes = Buffer.alloc(220);
    bytes.writeUInt16LE(220, 68);
    bytes.writeUInt32LE(width, 172);
    bytes.writeUInt32LE(height, 176);
    bytes.writeUInt32LE(60, 184);
    return bytes.toString('base64');
  };
  return {
    sessionId: 1,
    inputDesktop: 'Default',
    physicalPower: 'unknown',
    displays: [
      {
        name: '\\\\.\\DISPLAY1',
        adapter: 'Physical GPU',
        monitorId: 'physical-1',
        mode: mode(1920, 1080),
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        orientation: 0,
        frequency: 60,
        primary: true,
      },
      {
        name: '\\\\.\\DISPLAY2',
        adapter: 'Virtual Display Driver',
        monitorId: 'virtual-2',
        mode: mode(1280, 720),
        x: -1280,
        y: 0,
        width: 1280,
        height: 720,
        orientation: 0,
        frequency: 60,
        primary: false,
      },
    ],
  };
}
function harness() {
  let current = snapshot();
  let saved: WindowsVirtualSnapshot | undefined;
  const writes: WindowsVirtualSnapshot[] = [];
  const port: WindowsVirtualDisplayPort = {
    inspect: async () => structuredClone(current),
    save: async (value) => {
      saved = structuredClone(value);
    },
    apply: async (value) => {
      writes.push(value);
      current = structuredClone(value);
      return current;
    },
  };
  return {
    port,
    writes,
    get saved() {
      return saved;
    },
    set current(value: WindowsVirtualSnapshot) {
      current = value;
    },
  };
}
const target = '\\\\.\\DISPLAY2';

describe('Windows virtual primary isolated prototype', () => {
  it('translates every monitor, then independently reads and restores the original layout', async () => {
    const h = harness();
    const receipt = await exerciseVirtualPrimary(h.port, target, async (display) => {
      expect(h.saved).toEqual(snapshot());
      expect(display).toMatchObject({ x: 0, y: 0, primary: true });
      expect((await h.port.inspect()).displays[0].x).toBe(1280);
      return 'probe';
    });
    expect(receipt.result).toBe('probe');
    expect(virtualLayoutMatches(receipt.restored, snapshot())).toBe(true);
    expect(h.writes).toHaveLength(2);
  });
  it('never writes when durable recovery save fails', async () => {
    const h = harness();
    h.port.save = async () => {
      throw new Error('DISK_FULL');
    };
    await expect(exerciseVirtualPrimary(h.port, target, async () => null)).rejects.toThrow(
      'DISK_FULL',
    );
    expect(h.writes).toHaveLength(0);
  });
  it('restores after an exercise exception', async () => {
    const h = harness();
    await expect(
      exerciseVirtualPrimary(h.port, target, async () => {
        throw new Error('CAPTURE_FAILED');
      }),
    ).rejects.toThrow('CAPTURE_FAILED');
    expect(virtualLayoutMatches(await h.port.inspect(), snapshot())).toBe(true);
  });
  it('rejects a successful native call without matching readback and does not run input', async () => {
    const h = harness();
    let exercised = false;
    h.port.apply = async (value) => {
      h.writes.push(value);
      return value;
    };
    await expect(
      exerciseVirtualPrimary(h.port, target, async () => {
        exercised = true;
      }),
    ).rejects.toThrow('PRIMARY_READBACK_MISMATCH');
    expect(exercised).toBe(false);
    expect(h.writes).toHaveLength(2);
  });
  it('attempts restoration even after a partially staged apply throws', async () => {
    const h = harness();
    const apply = h.port.apply;
    let first = true;
    h.port.apply = async (value) => {
      if (first) {
        first = false;
        throw new Error('STAGE_FAILED');
      }
      return apply(value);
    };
    await expect(exerciseVirtualPrimary(h.port, target, async () => null)).rejects.toThrow(
      'STAGE_FAILED',
    );
    expect(h.writes).toEqual([snapshot()]);
  });
  it('VD-P-01 automatically restores an overlapping partial commit and retains the operation error', async () => {
    const h = harness();
    const apply = h.port.apply;
    const failure = new Error('PARTIAL_COMMIT');
    let attempted = false;
    h.port.apply = async (value) => {
      if (!attempted) {
        attempted = true;
        const damaged = snapshot();
        damaged.displays[1].x = 0;
        await apply(damaged);
        throw failure;
      }
      return apply(value);
    };
    await expect(exerciseVirtualPrimary(h.port, target, async () => null)).rejects.toBe(failure);
    expect(h.writes).toHaveLength(2);
    expect(h.writes[1]).toEqual(snapshot());
    expect(await h.port.inspect()).toEqual(snapshot());
  });
  it('VD-P-01 manually restores a same-device overlapping intermediate layout', async () => {
    const h = harness();
    const damaged = snapshot();
    damaged.displays[1].x = 0;
    h.current = damaged;
    expect(await restoreVirtualLayout(h.port, snapshot())).toEqual(snapshot());
    expect(h.writes).toEqual([snapshot()]);
  });
  it.each([
    [
      'session',
      (s: WindowsVirtualSnapshot) => {
        s.sessionId = 2;
      },
      'TOPOLOGY_CHANGED',
    ],
    [
      'monitor identity',
      (s: WindowsVirtualSnapshot) => {
        s.displays[1].monitorId = 'replacement';
      },
      'TOPOLOGY_CHANGED',
    ],
    [
      'adapter identity',
      (s: WindowsVirtualSnapshot) => {
        s.displays[1].adapter = 'replacement';
      },
      'TOPOLOGY_CHANGED',
    ],
    [
      'duplicate display',
      (s: WindowsVirtualSnapshot) => {
        s.displays[1] = { ...s.displays[0] };
      },
      'INVALID_SNAPSHOT',
    ],
    [
      'secure desktop',
      (s: WindowsVirtualSnapshot) => {
        s.inputDesktop = 'Winlogon';
      },
      'INTERACTIVE_DESKTOP_UNAVAILABLE',
    ],
    [
      'unavailable desktop',
      (s: WindowsVirtualSnapshot) => {
        s.inputDesktop = 'unavailable';
      },
      'INTERACTIVE_DESKTOP_UNAVAILABLE',
    ],
  ] as const)(
    'VD-P-01 refuses recovery across %s even when the layout is damaged',
    async (_label, damage, error) => {
      const h = harness();
      const current = snapshot();
      current.displays[1].x = 0;
      damage(current);
      h.current = current;
      await expect(restoreVirtualLayout(h.port, snapshot())).rejects.toThrow(error);
      expect(h.writes).toHaveLength(0);
    },
  );
  it('VD-P-01 still strictly rejects a damaged original snapshot', async () => {
    const h = harness();
    const original = snapshot();
    original.displays[1].x = 0;
    await expect(restoreVirtualLayout(h.port, original)).rejects.toThrow(
      'OVERLAPPING_TOPOLOGY_UNSUPPORTED',
    );
    expect(h.writes).toHaveLength(0);
  });
  it('VD-P-01 strictly validates restored native modes, not just matching geometry', async () => {
    const h = harness();
    const apply = h.port.apply;
    h.port.apply = async (value) => {
      await apply(value);
      const invalid = snapshot();
      invalid.displays[0].mode = Buffer.alloc(220).toString('base64');
      h.current = invalid;
      return invalid;
    };
    await expect(restoreVirtualLayout(h.port, snapshot())).rejects.toThrow('INVALID_MODE_SNAPSHOT');
  });
  it('VD-P-01 retains both errors if a partial commit and its restoration fail', async () => {
    const h = harness();
    const apply = h.port.apply;
    const operation = new Error('PARTIAL_COMMIT');
    const recovery = new Error('RESTORE_NATIVE_FAILED');
    let attempted = false;
    h.port.apply = async () => {
      if (attempted) throw recovery;
      attempted = true;
      const damaged = snapshot();
      damaged.displays[1].x = 0;
      await apply(damaged);
      throw operation;
    };
    const error = await exerciseVirtualPrimary(h.port, target, async () => null).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([operation, recovery]);
    // The CLI uses String(error): both causes must remain visible there too.
    expect(String(error)).toContain('PARTIAL_COMMIT');
    expect(String(error)).toContain('RESTORE_NATIVE_FAILED');
    expect(h.saved).toEqual(snapshot());
  });
  it('does not guess restoration after hotplug', async () => {
    const h = harness();
    const changed = snapshot();
    changed.displays.pop();
    h.current = changed;
    await expect(restoreVirtualLayout(h.port, snapshot())).rejects.toThrow('TOPOLOGY_CHANGED');
    expect(h.writes).toHaveLength(0);
  });
  it('keeps recovery failure visible instead of claiming restoration', async () => {
    const h = harness();
    const apply = h.port.apply;
    h.port.apply = async (value) => (h.writes.length === 1 ? value : apply(value));
    await expect(exerciseVirtualPrimary(h.port, target, async () => null)).rejects.toThrow(
      'RESTORE_READBACK_MISMATCH',
    );
    expect(h.saved).toBeDefined();
  });
  it.each(['Winlogon', 'unavailable', 'unknown'])(
    'does not equate a virtual display with unlocked input (%s)',
    (desktop) => {
      const value = snapshot();
      value.inputDesktop = desktop;
      expect(virtualDisplayCandidates(value)).toHaveLength(1);
      expect(() => planVirtualPrimary(value, target)).toThrow('INTERACTIVE_DESKTOP_UNAVAILABLE');
    },
  );
  it('rejects physical targets and clone topologies', () => {
    const value = snapshot();
    expect(() => planVirtualPrimary(value, value.displays[0].name)).toThrow(
      'VIRTUAL_ADAPTER_NOT_IDENTIFIED',
    );
    value.displays[1].x = 0;
    expect(() => planVirtualPrimary(value, target)).toThrow('OVERLAPPING_TOPOLOGY_UNSUPPORTED');
  });
  it('does not overwrite a layout changed while saving', async () => {
    const h = harness();
    h.port.save = async () => {
      const value = snapshot();
      value.displays[1].y = 100;
      h.current = value;
    };
    await expect(exerciseVirtualPrimary(h.port, target, async () => null)).rejects.toThrow(
      'LAYOUT_CHANGED_BEFORE_APPLY',
    );
    expect(h.writes).toHaveLength(0);
  });
});
