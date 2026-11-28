import { buildSkillList } from './skillListProjection';
import { prepareSkillScanGrants } from './skillScanGrants';
import {
  scanClaudeCustomizations, scanCodexCustomizations, scanPiCustomizations,
} from '@cindy/maker-core/customization-scanner';
import type { CustomizationScanRequest, CustomizationScanResponse } from './customizationScanProtocol';

interface ParentPort {
  postMessage(message: CustomizationScanResponse): void;
  once(event: 'message', listener: (event: { data: CustomizationScanRequest }) => void): void;
}

// A fixed, one-shot utility entry. It has no renderer bridge, credentials,
// managed-plugin resolver or write commands; discovery semantics stay in core.
const parentPort = (process as unknown as { parentPort?: ParentPort }).parentPort;
parentPort?.once('message', async ({ data: request }) => {
  if (!request || typeof request.id !== 'string') return;
  if (request.kind === 'project' || request.kind === 'grants') {
    try {
      const result = request.kind === 'project' ? buildSkillList(request.input) : prepareSkillScanGrants(request.input);
      parentPort.postMessage({ kind: 'result', id: request.id, result });
    } catch {
      parentPort.postMessage({ kind: 'result', id: request.id, result: request.kind === 'project'
        ? { skills: [], sources: [{ kind: 'skill', scope: 'global', path: '', status: { state: 'error', message: 'Skill list projection failed' } }] }
        : { entries: [], records: [], error: 'Skill grant inspection failed' } });
    }
    return;
  }
  if (request.kind !== 'scan') return;
  const scanner =
    request.engine === 'claude-code'
      ? scanClaudeCustomizations
      : request.engine === 'codex'
        ? scanCodexCustomizations
        : request.engine === 'pi'
          ? scanPiCustomizations
          : null;
  if (!scanner) return;
  try {
    const result = await scanner(request.options);
    parentPort.postMessage({ kind: 'result', id: request.id, result });
  } catch {
    parentPort.postMessage({
      kind: 'result', id: request.id,
      result: { items: [], errors: [{ message: `[${request.engine}] Customization discovery failed` }] },
    });
  }
});
