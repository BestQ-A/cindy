// @vitest-environment jsdom

import {
  EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
  PluginUiProvider,
} from '@/cindy-brain/PluginUiContributions';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ModelLightbox', () => ({ ModelLightbox: () => null }));
vi.mock('@/components/chat/TextLightbox', () => ({ TextLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: () => null }));

import i18n from '@/i18n';
import { HandoffCallbackEventBar } from '@/components/chat/HandoffCallbackEventBar';
import { parseHandoffCallbackNotice } from '@/components/chat/handoffCallbackNotice';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import type { MessageAutomationOrigin } from '@/lib/ccAgent.types';

const NEW_WATCHDOG_CALLBACK = [
  '[HOST_HANDOFF_CALLBACK]',
  '目标会话: 前端构建校验 (sess-worker-9)',
  '状态: 结果待核验 (endedAt: 2026-12-30T09:30:00.000Z)',
  '触发原因: 下游结束但结果待核验且未向派单方回信（兜底提醒）',
  '原派单摘要: 运行渲染器单测与类型检查',
  '目标最新结果摘要:',
  '未能确认本次派单的输出，请核验目标会话的运行记录或交付物。',
  '',
  '请立即核验目标交付产物，并决定继续下一步、通知下游或直接向用户交付最终结果。',
].join('\n');

const LEGACY_ERROR_CALLBACK = [
  '[HOST_HANDOFF_CALLBACK]',
  '目标会话: 打包任务 (sess-build-7)',
  '状态: 执行异常 (endedAt: 2026-12-30T09:35:00.000Z)',
  '原派单摘要: 执行构建脚本',
  '目标最新结果摘要:',
  'Build exited with code 1',
].join('\n');

function renderUserMessage(options: {
  content: string;
  automationOrigin?: MessageAutomationOrigin;
  simplifiedBotConversation?: boolean;
  files?: Array<{ name: string; path: string }>;
}) {
  return render(
    <MemoryRouter>
      <PluginUiProvider>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content={options.content}
              workingDir=""
              sessionId="sess-dispatcher"
              messageClientId="msg-handoff-1"
              automationOrigin={options.automationOrigin}
              simplifiedBotConversation={options.simplifiedBotConversation}
              files={options.files}
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </PluginUiProvider>
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
});

afterEach(async () => {
  cleanup();
  await i18n.changeLanguage('en');
});

describe('HandoffCallbackEventBar and UserMessage callback folding', () => {
  it('renders HandoffCallbackEventBar collapsed by default and toggles full callback text on click', () => {
    const notice = parseHandoffCallbackNotice(NEW_WATCHDOG_CALLBACK)!;
    render(<HandoffCallbackEventBar notice={notice} />);

    const bar = screen.getByTestId('handoff-callback-event-bar');
    expect(bar.getAttribute('data-handoff-status')).toBe('unverified');

    const toggle = screen.getByTestId('handoff-callback-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('handoff-callback-target').textContent).toBe('前端构建校验');
    expect(screen.getByTestId('handoff-callback-status').textContent).toBe('结果待核验');
    expect(screen.getByTestId('handoff-callback-status').getAttribute('data-status')).toBe('unverified');
    expect(screen.getByTestId('handoff-callback-reason').textContent).toBe(
      '下游结束但结果待核验且未向派单方回信（兜底提醒）',
    );
    expect(screen.queryByTestId('handoff-callback-details')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const details = screen.getByTestId('handoff-callback-details');
    expect(details.textContent).toContain('[HOST_HANDOFF_CALLBACK]');
    expect(details.textContent).toContain('原派单摘要: 运行渲染器单测与类型检查');
    expect(details.textContent).toContain('未能确认本次派单的输出');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('handoff-callback-details')).toBeNull();
  });

  it('folds [HOST_HANDOFF_CALLBACK] inside UserMessage as a lightweight left-aligned event bar instead of a user bubble', () => {
    const { container } = renderUserMessage({ content: NEW_WATCHDOG_CALLBACK });

    const row = container.firstElementChild;
    expect(row?.className).toContain('justify-start');
    expect(container.querySelector('[data-plugin-appearance-speaker="user"]')).toBeNull();

    const toggle = screen.getByTestId('handoff-callback-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('handoff-callback-target').textContent).toBe('前端构建校验');
    expect(screen.getByTestId('handoff-callback-status').textContent).toBe('结果待核验');
    expect(screen.getByTestId('handoff-callback-reason').textContent).toBe(
      '下游结束但结果待核验且未向派单方回信（兜底提醒）',
    );
    expect(screen.queryByTestId('handoff-callback-details')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('handoff-callback-details').textContent).toContain(
      '请立即核验目标交付产物',
    );
  });

  it('renders legacy error callbacks without triggerReason and keeps fallback label', () => {
    renderUserMessage({ content: LEGACY_ERROR_CALLBACK });

    const bar = screen.getByTestId('handoff-callback-event-bar');
    expect(bar.getAttribute('data-handoff-status')).toBe('error');
    expect(screen.getByTestId('handoff-callback-target').textContent).toBe('打包任务');
    expect(screen.getByTestId('handoff-callback-status').textContent).toBe('执行异常');
    expect(screen.getByTestId('handoff-callback-reason').textContent).toBe('派单兜底提醒');

    fireEvent.click(screen.getByTestId('handoff-callback-toggle'));
    expect(screen.getByTestId('handoff-callback-details').textContent).toContain(
      'Build exited with code 1',
    );
  });

  it('folds callbacks in companion sessions with session automationOrigin instead of rendering a bot letter', () => {
    const { container } = renderUserMessage({
      content: NEW_WATCHDOG_CALLBACK,
      simplifiedBotConversation: true,
      automationOrigin: {
        kind: 'session',
        senderSessionId: 'sess-worker-9',
        senderSessionTitle: '前端构建校验',
      },
    });

    const row = container.firstElementChild;
    expect(row?.className).toContain('justify-start');
    expect(row?.className).toContain('pl-[38px]');
    expect(screen.getByTestId('handoff-callback-event-bar')).toBeTruthy();
  });

  it('keeps normal user messages mentioning [HOST_HANDOFF_CALLBACK] mid-sentence as normal chat bubbles', () => {
    const normalText = '请帮我排查为什么消息里出现了 [HOST_HANDOFF_CALLBACK] 回调';
    const { container } = renderUserMessage({ content: normalText });

    expect(screen.queryByTestId('handoff-callback-event-bar')).toBeNull();
    expect(container.querySelector('[data-plugin-appearance-speaker="user"]')).not.toBeNull();
    expect(screen.getByText(normalText)).toBeTruthy();
  });
});
