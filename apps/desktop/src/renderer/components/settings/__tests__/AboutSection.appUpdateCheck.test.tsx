// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({
  info: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

const requestUpdateBannerReveal = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string) => key,
  }),
}));

vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('@/hooks/useUpdateBannerDismiss', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/hooks/useUpdateBannerDismiss')>(),
  requestUpdateBannerReveal,
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));
vi.mock('@/features/bots/chatInviteQueue', () => ({ requestPublicGroup: vi.fn() }));
vi.mock('@/hooks/useAutoUpdateSettings', () => ({
  useAutoUpdateSettings: () => ({ state: { loading: false } }),
}));
vi.mock('@/hooks/useAnalyticsSettings', () => ({
  useAnalyticsSettings: () => ({ state: { loading: false } }),
}));
vi.mock('@/hooks/useLogUploadSettings', () => ({
  useLogUploadSettings: () => ({ state: { loading: false } }),
}));
vi.mock('@/hooks/useExperimentalFeatures', () => ({
  useExperimentalFlag: () => ({ enabled: false, setEnabled: vi.fn() }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/components/log-support/LogSupportActions', () => ({
  OpenLogsRow: () => null,
  UploadLogsRow: () => null,
}));
vi.mock('../PiKernelVersionRow', () => ({ PiKernelVersionRow: () => null }));

import { checkForUpdateWithToast } from '@/lib/checkForUpdateWithToast';
import { AboutSection } from '../AboutSection';

describe('AboutSection app version check-for-updates control (privacy manual-update-only)', () => {
  let checkForUpdate: ReturnType<typeof vi.fn>;
  let getUpdateStatus: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    checkForUpdate = vi.fn().mockResolvedValue({ result: 'manual_download' });
    getUpdateStatus = vi.fn().mockResolvedValue({ status: 'idle' });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      appVersion: '0.1.212',
      appDisplayVersion: '0.1.212',
      appDisplayVersionDetail: '0.1.212',
      hostClientMode: false,
      checkForUpdate,
      relaunchToUpdate: vi.fn(),
      getUpdateStatus,
      onUpdateStatus: () => () => {},
      onAppUpdateProgress: () => () => {},
      openExternal: vi.fn().mockResolvedValue({ success: true }),
      maker: { agent: { getBinaryVersion: async () => ({ version: '1.0.0' }) } },
    };
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('shows app version and manual update source without rendering the check-for-updates button', () => {
    render(<AboutSection />);

    expect(screen.getByText('0.1.212')).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'settings.about.checkForUpdates.button' }),
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: 'settings.about.privacyUpdateSource' }),
    ).toBeTruthy();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });

  it('displays the manual-download warning toast when checkForUpdateWithToast is invoked directly', async () => {
    await checkForUpdateWithToast((key) => key);

    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('titleBar.updateCheckToast.manualDownload');
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(requestUpdateBannerReveal).not.toHaveBeenCalled();
  });
});
