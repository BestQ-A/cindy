// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const confirm = vi.fn<(options: Record<string, unknown>) => Promise<boolean>>();

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) => (values ? `${key} ${JSON.stringify(values)}` : key),
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm }),
}));

import { AutoUpdateToggleRow } from '../AboutSection';
import { aboutSettings } from '../AboutSection.settings-search';

describe('scheduled forced update installation setting (privacy manual-update-only)', () => {
  beforeEach(() => {
    confirm.mockReset();
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      platform: 'darwin',
      openExternal: vi.fn(async () => ({ success: true })),
    };
  });
  afterEach(() => cleanup());

  it('omits scheduled relaunch entries from local About settings search in the privacy build', () => {
    const entries = aboutSettings as Record<string, unknown>;
    expect(entries.scheduledRelaunchLabel).toBeUndefined();
    expect(entries.scheduledRelaunchTimeLabel).toBeUndefined();
    expect(entries.scheduledRelaunchDaysLabel).toBeUndefined();
  });

  it('renders manual update source controls without auto-update or scheduled relaunch switches', () => {
    render(<AutoUpdateToggleRow />);
    expect(screen.queryByRole('switch', { name: 'settings.about.autoUpdateLabel' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'settings.about.scheduledRelaunchLabel' })).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.about.privacyUpdateSource' })).toBeTruthy();
  });
});
