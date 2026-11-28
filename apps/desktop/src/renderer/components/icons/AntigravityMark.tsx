/**
 * AntigravityMark —— Google Antigravity ACP agent 的身份 mark。
 *
 * 复用 @cindy/model-providers/branding 的单色四芒星 glyph，跟随 currentColor 染色，
 * 与 ClaudeMark / CodexMark / PiMark 在 13–14px 小尺寸下保持视觉重量一致。
 */

import { PROVIDER_LOGO_PATHS } from '@cindy/model-providers/branding';

interface AntigravityMarkProps {
  size?: number;
  className?: string;
  variant?: 'mono' | 'brand';
}

export function AntigravityMark({ size = 14, className }: AntigravityMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
      data-ink-icon=""
    >
      <path d={PROVIDER_LOGO_PATHS.google} fill="currentColor" />
    </svg>
  );
}
