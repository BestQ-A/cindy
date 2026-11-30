import type { RemoteSession } from './types';

export * from '@cindy/maker-shared/composer-palette';

export function agentKindForSession(
  session: Pick<RemoteSession, 'agentKind'>,
): 'claude-code' | 'codex' | 'pi' | 'antigravity' {
  if (session.agentKind === 'codex' || session.agentKind === 'pi' || session.agentKind === 'antigravity') {
    return session.agentKind;
  }
  return 'claude-code';
}
