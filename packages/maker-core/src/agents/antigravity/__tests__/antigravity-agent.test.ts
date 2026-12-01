import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { McpProvider } from '../../../interfaces/mcp-provider.js';
import { Session } from '../../../session.js';
import type { AgentEvent, InteractionDecision, InteractionRequest } from '../../../types/events.js';
import { AgentNotAuthenticatedError, type AgentDeps } from '../../base-agent.js';
import {
  AntigravityAcpClient,
  AntigravityAgent,
  AntigravityAuthRequiredError,
  buildAntigravityAcpArgs,
  discoverAntigravityAcpModels,
  extractAntigravityMcpCall,
  extractAntigravityModels,
  extractAntigravityToolName,
  extractAntigravityUserInputQuestion,
  inferAntigravityContextWindow,
  normalizeAntigravityToolInput,
  prioritizeCindyAcpMcpServers,
  resolveAntigravityUserInputOptionId,
  selectAcpPermissionOptionId,
  terminateAcpChildProcess,
  type AcpPermissionOption,
  type AcpRequestPermissionParams,
  type AcpToolCallUpdatePayload,
  type AntigravitySessionHandle,
} from '../index.js';

function createSilentLogger(): Logger {
  const logger: Logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => logger,
  };
  return logger;
}

function createMockAuth(authEnv: Record<string, string> = {}): AuthAdapter {
  return {
    getState: async () => ({ authenticated: true, authSource: 'oauth' }),
    triggerLogin: async () => ({ authenticated: true, authSource: 'oauth' }),
    logout: async () => {},
    getAuthEnv: async () => ({ ...authEnv }),
  };
}

/**
 * Minimal Node JSON-RPC 2.0 ACP mock server written to a temp .mjs file.
 * Behavior is driven by `MOCK_ACP_MODE` and `MOCK_ACP_RECORD_FILE` env vars.
 */
const MOCK_ACP_SERVER_SOURCE = `
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const mode = process.env.MOCK_ACP_MODE || 'normal';
const recordFile = process.env.MOCK_ACP_RECORD_FILE || '';
const fallbackSetModel = process.env.MOCK_ACP_FALLBACK_SET_MODEL === '1';
const rejectThoughtOption = process.env.MOCK_ACP_REJECT_THOUGHT === '1';
const failResume = process.env.MOCK_ACP_FAIL_RESUME === '1';
const supportsPromptAppend = process.env.MOCK_ACP_NO_PROMPT_APPEND !== '1';

const recorded = {
  argv: process.argv.slice(2),
  tempDir: process.platform === 'win32' ? (process.env.TEMP || process.env.TMP || '') : (process.env.TMPDIR || ''),
  noProxyValue: process.env.NO_PROXY ?? null,
  envKeys: Object.keys(process.env).filter((k) => k.toLowerCase() === 'no_proxy'),
  requests: [],
  notifications: [],
  permissionReplies: [],
};

function saveRecord() {
  if (!recordFile) return;
  try {
    fs.writeFileSync(recordFile, JSON.stringify(recorded, null, 2), 'utf8');
  } catch {}
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

let serverReqId = 1000;
const pendingClientReplies = new Map();

function callClient(method, params) {
  const id = serverReqId++;
  return new Promise((resolve, reject) => {
    pendingClientReplies.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

let currentModel = 'gemini-4-neon';
let currentThought = 'high';
let currentMode = 'default';
let activePrompt = null;

function buildConfigOptions() {
  if (mode === 'usage-probe') {
    const opts = [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: currentModel,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
          { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
        ],
      },
      {
        id: 'mode',
        category: 'mode',
        type: 'select',
        currentValue: currentMode,
        options: [{ value: 'default', name: 'Default' }],
      },
    ];
    if (
      currentModel !== 'gemini-pro-orchestrator-neon' &&
      currentModel !== 'gpt-oss-120b-medium'
    ) {
      opts.splice(1, 0, {
        id: 'thought_level',
        category: 'thought_level',
        type: 'select',
        currentValue: currentThought,
        options:
          currentModel === 'gemini-4-neon'
            ? [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'Extra' },
              ]
            : [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
      });
    }
    return opts;
  }
  const options = [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
        { value: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
      ],
    },
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: currentMode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept Edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ];
  if (currentModel !== 'claude-sonnet-4') {
    options.splice(1, 0, {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThought,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    });
  }
  return options;
}

function buildSessionPayload(sessionId) {
  if (mode === 'usage-probe') {
    return {
      sessionId,
      configOptions: buildConfigOptions(),
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
          { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
          { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
          { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
          { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
          { modelId: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
          { modelId: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
          { modelId: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
          { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
        ],
      },
      modes: { currentModeId: currentMode, availableModes: [{ id: 'default', name: 'Default' }] },
      _meta: { antigravity: { tierName: 'Ultra' } },
    };
  }
  return {
    sessionId,
    configOptions: buildConfigOptions(),
    models: {
      currentModelId: currentModel === 'gemini-4-neon' ? 'gemini-4-neon-high' : currentModel,
      availableModels: [
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-neon-max', name: 'Gemini 4 Neon (Max)' },
        { modelId: 'gemini-3.5-flash-low', name: 'Gemini 3.5 Flash (Low)' },
        { modelId: 'gemini-3.5-flash-high', name: 'Gemini 3.5 Flash (High)' },
        { modelId: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
      ],
    },
    modes: {
      currentModeId: currentMode,
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'accept-edits', name: 'Accept Edits' },
        { id: 'auto', name: 'Auto' },
        { id: 'plan', name: 'Plan' },
      ],
    },
    _meta: { antigravity: { tierName: 'Pro' } },
  };
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  recorded.requests.push({ method, params });
  saveRecord();

  if (method === 'initialize') {
    if (mode === 'hang-on-initialize') {
      return;
    }
    if (mode === 'reply-no-nl-then-exit') {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'antigravity', version: '1.5.9' },
            agentCapabilities: { loadSession: true },
          },
        }),
      );
      process.exit(0);
    }
    if (mode === 'auth-double-link') {
      process.stdout.write(
        'Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?state=stdout-first\\n',
      );
      process.stderr.write(
        'Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?state=stderr-second\\n',
      );
      return;
    }
    if (mode === 'auth-on-initialize') {
      process.stdout.write(
        'Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?state=init-no-nl',
      );
      return;
    }
    if (mode === 'exit-with-delayed-stdout') {
      // Spawn a short-lived grandchild that inherits stdout, writes the JSON-RPC
      // response after 150ms (> old 50ms exit timer), while parent exits immediately.
      const { spawn } = await import('node:child_process');
      const reply = JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'antigravity', version: '1.5.9' },
          agentCapabilities: { loadSession: true },
        },
      });
      const grandchild = spawn(
        process.execPath,
        [
          '-e',
          'setTimeout(() => { process.stdout.write(process.env.DELAYED_REPLY + String.fromCharCode(10)); process.exit(0); }, 150);',
        ],
        {
          stdio: ['ignore', process.stdout, 'ignore'],
          env: { ...process.env, DELAYED_REPLY: reply },
          detached: true,
          windowsHide: true,
        },
      );
      grandchild.unref();
      grandchild.once('spawn', () => process.exit(0));
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'antigravity', version: '1.5.9' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          _meta: supportsPromptAppend
            ? { antigravity: { systemPrompt: { append: true } } }
            : {},
        },
        authMethods: [{ id: 'oauth-personal' }, { id: 'gemini-api-key' }],
      },
    });
    return;
  }

  if (method === 'authenticate') {
    if (mode === 'unauthenticated-rpc') {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: 'Authentication required' },
      });
      return;
    }
    if (mode === 'auth-stdout-link') {
      process.stdout.write(
        'Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?state=abc\\n',
      );
      return;
    }
    if (mode === 'non-json-noise') {
      process.stdout.write('WARNING: non-json startup banner\\n');
    }
    send({
      jsonrpc: '2.0',
      id,
      result: { authenticated: true, _meta: { antigravity: { tierName: 'Pro' } } },
    });
    return;
  }

  if (method === 'session/resume') {
    if (failResume) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32002, message: 'Session not found' },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: buildSessionPayload(params.sessionId),
    });
    return;
  }

  if (method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id,
      result: buildSessionPayload('agy-session-001'),
    });
    if (mode === 'usage-probe' && process.env.MOCK_ACP_EMIT_ALL_USAGE === '1') {
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'agy-session-001', update: { sessionUpdate: 'usage_update', used: 0, size: 1_048_576 } },
        });
      }, 5);
    }
    return;
  }

  if (method === 'session/set_config_option') {
    if (mode === 'exit-during-startup-config') {
      process.exit(1);
    }
    if (
      (fallbackSetModel && params.configId === 'model') ||
      (rejectThoughtOption && params.configId === 'thought_level')
    ) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' },
      });
      return;
    }
    if (params.configId === 'model') {
      currentModel = params.value;
      if (currentModel === 'gemini-3.5-flash') {
        currentThought = 'low';
      }
      if (mode === 'usage-probe') {
        const switchBackDelayMs = Number(process.env.MOCK_ACP_SWITCH_BACK_DELAY_MS || 0);
        const emitAllUsage = process.env.MOCK_ACP_EMIT_ALL_USAGE === '1';
        let deferredUsage = null;
        if (currentModel === 'claude-opus-5-5') {
          currentThought = 'medium';
          const payload = {
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 0, size: 1_000_000 } },
          };
          if (emitAllUsage) deferredUsage = { payload, delayMs: 5 };
          else send(payload);
        } else if (currentModel === 'claude-sonnet-5-5') {
          currentThought = 'medium';
          if (emitAllUsage) {
            deferredUsage = {
              payload: {
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 0, size: 1_000_000 } },
              },
              delayMs: 5,
            };
          }
        } else if (currentModel === 'gpt-oss-120b-medium') {
          const payload = {
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 0, size: 131_072 } },
          };
          if (emitAllUsage) deferredUsage = { payload, delayMs: 5 };
          else send(payload);
        } else {
          currentThought = 'high';
          const payload = {
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 0, size: 1_048_576 } },
          };
          if (currentModel === 'gemini-4-neon' && switchBackDelayMs > 0) {
            deferredUsage = { payload, delayMs: switchBackDelayMs };
          } else if (emitAllUsage) {
            deferredUsage = { payload, delayMs: 5 };
          } else {
            send(payload);
          }
        }
        const configOptions = buildConfigOptions();
        send({
          jsonrpc: '2.0',
          id,
          result: { configOptions },
        });
        if (deferredUsage) {
          setTimeout(() => send(deferredUsage.payload), deferredUsage.delayMs);
        }
        return;
      }
    } else if (params.configId === 'thought_level') {
      currentThought = params.value;
    }
    const configOptions = buildConfigOptions();
    send({
      jsonrpc: '2.0',
      id,
      result: { configOptions },
    });
    return;
  }

  if (method === 'session/set_model') {
    currentModel = params.modelId;
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/set_mode') {
    currentMode = params.modeId;
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/close') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    const promptText = (params.prompt || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join(' ');

    if (promptText.includes('TRIGGER_ABORT')) {
      activePrompt = { id, sessionId: params.sessionId };
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Working on abortable task...' },
          },
        },
      });
      return;
    }

    if (promptText.includes('TRIGGER_FAIL_AFTER_STREAM')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'Partial thought before error' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Partial reply ' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32005, message: 'Upstream transient failure' },
      });
      return;
    }

    if (promptText.includes('TRIGGER_STOP_REASON:')) {
      const stopReason = promptText.split('TRIGGER_STOP_REASON:')[1].trim();
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Partial output for ' + stopReason },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason } });
      return;
    }

    if (promptText.includes('TRIGGER_REPLY_THEN_EXIT')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Final chunk before exit' },
          },
        },
      });
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { stopReason: 'end_turn' },
        }),
      );
      process.exit(0);
    }

    if (promptText.includes('TRIGGER_LATE_UPDATES')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Valid turn reply' },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'Stray post-turn thought' },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Stray post-turn text' },
            },
          },
        });
      }, 20);
      return;
    }

    if (promptText.includes('TRIGGER_ORPHAN_INTERACTION_ON_END')) {
      void callClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-orphan-1',
          title: 'Run orphaned tool?',
          kind: 'execute',
          rawInput: { CommandLine: 'echo orphan' },
        },
        options: [
          { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt-reject-once', name: 'Deny', kind: 'reject_once' },
        ],
      }).catch(() => {});
      setTimeout(() => {
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      }, 30);
      return;
    }

    if (promptText.includes('TRIGGER_MID_TURN_AUTH')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Before auth expired' },
          },
        },
      });
      process.stdout.write(
        'Open the following link to authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?state=midturn\\n',
      );
      return;
    }

    if (promptText.includes('TRIGGER_MODE_UPDATE:')) {
      const nextMode = promptText.split('TRIGGER_MODE_UPDATE:')[1].trim();
      currentMode = nextMode;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'current_mode_update',
            currentModeId: nextMode,
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TRIGGER_CONCURRENT_PERM_AND_QUESTION')) {
      const [permReply, questionReply] = await Promise.all([
        callClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'call-perm-concurrent',
            title: 'Run run_command?',
            kind: 'execute',
            rawInput: { CommandLine: 'npm test' },
          },
          options: [
            { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt-reject-once', name: 'Deny', kind: 'reject_once' },
          ],
        }),
        callClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: 'interaction_q_concurrent',
            title: 'Keep question open?',
            kind: 'other',
          },
          options: [
            { optionId: 'opt-yes', name: 'Yes', kind: 'allow_once' },
            { optionId: 'opt-no', name: 'No', kind: 'allow_once' },
          ],
        }),
      ]);
      recorded.permissionReplies.push(permReply, questionReply);
      saveRecord();
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TRIGGER_PERM_ALLOW_ONCE') ||
        promptText.includes('TRIGGER_PERM_ALLOW_ALWAYS') ||
        promptText.includes('TRIGGER_PERM_DENY') ||
        promptText.includes('TRIGGER_PERM_CANCEL') ||
        promptText.includes('TRIGGER_PERM_BYPASS')) {
      const reply = await callClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'call-perm-1',
          title: 'Run run_command?',
          kind: 'execute',
          rawInput: { CommandLine: 'npm test', WorkingDirectory: '/repo' },
        },
        options: [
          { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt-allow-always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'opt-reject-once', name: 'Deny', kind: 'reject_once' },
        ],
      });
      recorded.permissionReplies.push(reply);
      saveRecord();
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'perm-done:' + JSON.stringify(reply) },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TRIGGER_MCP_PERM:')) {
      const payload = JSON.parse(promptText.split('TRIGGER_MCP_PERM:')[1].trim());
      const reply = await callClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: payload.toolCall,
        options: payload.options,
      });
      recorded.permissionReplies.push(reply);
      saveRecord();
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'mcp-perm-done:' + JSON.stringify(reply) },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (promptText.includes('TRIGGER_USER_QUESTION')) {
      const reply = await callClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'interaction_q1',
          title: 'Which framework should we use?',
          kind: 'other',
        },
        options: [
          { optionId: 'opt-vitest', name: 'Vitest', kind: 'allow_once' },
          { optionId: 'opt-jest', name: 'Jest', kind: 'allow_once' },
        ],
      });
      recorded.permissionReplies.push(reply);
      saveRecord();
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'question-done:' + JSON.stringify(reply) },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Default rich streaming turn: thought (with U+2028/U+2029) + tool_call + text + usage
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Thinking step 1\\u2028and\\u2029step 2.' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'Run run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { CommandLine: 'echo hello', WorkingDirectory: '/workspace' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          rawOutput: { combinedOutput: 'hello\\n', exitCode: 0 },
          content: [
            { type: 'diff', path: 'foo.ts', oldText: 'const a = 1;', newText: 'const a = 2;' },
          ],
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Hello ' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'from Antigravity!' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: mode === 'usage-probe'
          ? {
              sessionUpdate: 'usage_update',
              used: 4200,
              inputTokens: 3500,
              outputTokens: 700,
            }
          : {
              sessionUpdate: 'usage_update',
              used: 4200,
              size: 1000000,
              inputTokens: 3500,
              outputTokens: 700,
            },
      },
    });
    send({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn' },
    });
    return;
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Unknown method: ' + method },
  });
}

function handleNotification(msg) {
  recorded.notifications.push({ method: msg.method, params: msg.params });
  saveRecord();
  if (msg.method === 'session/cancel' && activePrompt) {
    const prompt = activePrompt;
    activePrompt = null;
    send({
      jsonrpc: '2.0',
      id: prompt.id,
      result: { stopReason: 'cancelled' },
    });
  }
}

const decoder = new StringDecoder('utf8');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += decoder.write(chunk);
  while (true) {
    const nl = buffer.indexOf('\\n');
    if (nl === -1) break;
    let line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.endsWith('\\r')) line = line.slice(0, -1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id !== undefined && typeof msg.method !== 'string') {
      const pending = pendingClientReplies.get(msg.id);
      if (pending) {
        pendingClientReplies.delete(msg.id);
        if (msg.error) pending.reject(new Error(msg.error.message));
        else pending.resolve(msg.result);
      }
    } else if (msg.id !== undefined && typeof msg.method === 'string') {
      void handleRequest(msg);
    } else if (typeof msg.method === 'string') {
      handleNotification(msg);
    }
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
`;

async function collectTurnEvents(
  iter: AsyncIterator<AgentEvent>,
  predicate: (event: AgentEvent) => boolean,
  timeoutMs = 5_000,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    const next = await Promise.race([
      iter.next(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Timed out waiting for event; collected: ${events.map((e) => e.type).join(', ')}`)), remaining),
      ),
    ]);
    if (next.done) break;
    events.push(next.value);
    if (predicate(next.value)) {
      return events;
    }
  }
  throw new Error(`Predicate not satisfied; collected: ${events.map((e) => e.type).join(', ')}`);
}

describe('Antigravity ACP harness', () => {
  let workTmpDir = '';
  let mockServerPath = '';
  let sampleImagePath = '';

  beforeAll(async () => {
    workTmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-agy-test-'));
    mockServerPath = path.join(workTmpDir, 'mock-acp-server.mjs');
    await fsp.writeFile(mockServerPath, MOCK_ACP_SERVER_SOURCE, 'utf8');

    // Minimal valid 1x1 PNG bytes for multimodal attachment test.
    sampleImagePath = path.join(workTmpDir, 'pixel.png');
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await fsp.writeFile(sampleImagePath, Buffer.from(pngBase64, 'base64'));
  });

  afterAll(async () => {
    if (workTmpDir) {
      await fsp.rm(workTmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  function makeAgent(
    authEnv: Record<string, string> = {},
    systemPrompt?: string,
  ): AntigravityAgent {
    const deps: AgentDeps = {
      binaryPath: process.execPath,
      auth: createMockAuth(authEnv),
      runtimeConfig: {
        ...(systemPrompt ? { systemPrompt } : {}),
      },
      logger: createSilentLogger(),
    };
    return new AntigravityAgent(deps);
  }

  it('discovers models, efforts, modes, version, honest clientInfo, and cleans isolated temp dir', async () => {
    const recordFile = path.join(workTmpDir, 'discover-record.json');
    const tempBase = path.join(workTmpDir, 'isolated-tmp-base');

    const result = await discoverAntigravityAcpModels({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      tempBaseDir: tempBase,
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      env: { MOCK_ACP_RECORD_FILE: recordFile },
      logger: createSilentLogger(),
    });

    expect(result.authenticated).toBe(true);
    expect(result.version).toBe('1.5.9');
    expect(result.tierName).toBe('Pro');
    expect(result.currentModelId).toBe('gemini-4-neon');
    expect(result.currentEffort).toBe('high');
    expect(result.currentModeId).toBe('default');

    expect(result.models).toEqual([
      {
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        contextWindow: 1_000_000,
        contextWindowVerified: false,
        efforts: ['low', 'medium', 'high', 'max'],
        defaultEffort: 'high',
      },
      {
        id: 'gemini-3.5-flash',
        displayName: 'Gemini 3.5 Flash',
        contextWindow: 1_000_000,
        contextWindowVerified: false,
        efforts: ['low', 'high'],
        // Mock server sets thought_level.currentValue='low' when probing gemini-3.5-flash.
        defaultEffort: 'low',
      },
      {
        id: 'claude-sonnet-4',
        displayName: 'Claude Sonnet 4',
        contextWindow: 200_000,
        contextWindowVerified: false,
        efforts: [],
        defaultEffort: null,
      },
    ]);

    expect(result.modes.map((m) => m.id)).toEqual(['default', 'accept-edits', 'auto', 'plan']);

    const recorded = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as {
      argv: string[];
      tempDir: string;
      requests: Array<{ method: string; params: Record<string, unknown> }>;
    };

    expect(recorded.argv).toContain('acp');
    expect(recorded.argv).toContain('--disable-telemetry');

    const initReq = recorded.requests.find((r) => r.method === 'initialize');
    expect(initReq?.params.clientInfo).toEqual({
      name: 'cindy',
      title: 'Cindy',
      version: '0.0.0',
    });
    expect(initReq?.params.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    });

    const authReq = recorded.requests.find((r) => r.method === 'authenticate');
    expect(authReq?.params).toEqual({ methodId: 'oauth-personal' });

    expect(recorded.requests.some((r) => r.method === 'session/close')).toBe(true);

    // Isolated per-process temp dir must have been created under tempBase and cleaned up on close.
    expect(recorded.tempDir.startsWith(tempBase)).toBe(true);
    expect(fs.existsSync(recorded.tempDir)).toBe(false);
  });

  it('uses thought_level configOptions fallback when availableModels lacks suffixed variants', () => {
    const models = extractAntigravityModels({
      configOptions: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-pro',
          options: [{ value: 'gemini-4-pro', name: 'Gemini 4 Pro' }],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'xhigh', name: 'Extra High' },
          ],
        },
      ],
      models: {
        currentModelId: 'gemini-4-pro',
        availableModels: [{ modelId: 'gemini-4-pro', name: 'Gemini 4 Pro' }],
      },
    });

    expect(models).toEqual([
      {
        id: 'gemini-4-pro',
        displayName: 'Gemini 4 Pro',
        contextWindow: 1_000_000,
        contextWindowVerified: false,
        efforts: ['low', 'medium', 'xhigh'],
        defaultEffort: 'medium',
      },
    ]);
  });

  it('streams thinking (with U+2028/U+2029), tool_use/tool_result, text, usage, done, systemPrompt, extraDirs, and image attachments', async () => {
    const recordFile = path.join(workTmpDir, 'stream-record.json');
    const agent = makeAgent(
      { MOCK_ACP_RECORD_FILE: recordFile, MOCK_ACP_MODE: 'non-json-noise' },
      'Host custom instructions',
    );
    const extraDir = path.join(workTmpDir, 'extra-ref');
    await fsp.mkdir(extraDir, { recursive: true });

    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      extraDirs: [extraDir],
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
        antigravityMcpServers: [{ type: 'http', name: 'local-mcp', url: 'http://127.0.0.1:9999/mcp' }],
      },
    });

    try {
      const iter = handle.events()[Symbol.asyncIterator]();

      // Initial session_id event
      const first = await iter.next();
      expect(first.done).toBe(false);
      expect(first.value).toEqual({
        type: 'session_id',
        data: 'agy-session-001',
        source: 'antigravity',
      });

      await handle.send({
        type: 'user',
        content: [
          { type: 'text', text: 'Inspect this image and file' },
          { type: 'image', path: sampleImagePath, mimeType: 'image/png' },
          { type: 'file', path: mockServerPath, mimeType: 'text/javascript' },
        ],
      });

      const events = await collectTurnEvents(iter, (e) => e.type === 'done');

      const thinkingEvents = events.filter((e) => e.type === 'thinking');
      expect(thinkingEvents.map((e) => (e.data as { stage: string }).stage)).toEqual([
        'start',
        'delta',
        'final',
      ]);
      expect((thinkingEvents[1]!.data as { text: string }).text).toBe(
        'Thinking step 1\u2028and\u2029step 2.',
      );

      const toolUse = events.find((e) => e.type === 'tool_use');
      expect(toolUse?.source).toBe('antigravity');
      expect(toolUse?.data).toMatchObject({
        toolUseId: 'tc-1',
        toolName: 'bash',
        input: {
          CommandLine: 'echo hello',
          WorkingDirectory: '/workspace',
          command: 'echo hello',
          cwd: '/workspace',
        },
      });

      const toolResultFull = events.find((e) => e.type === 'tool_result_full');
      expect(toolResultFull?.data).toMatchObject({
        toolUseId: 'tc-1',
        isError: false,
      });
      expect((toolResultFull?.data as { fullText: string }).fullText).toContain('hello');
      expect((toolResultFull?.data as { fullText: string }).fullText).toContain('Diff: foo.ts');

      const toolResult = events.find((e) => e.type === 'tool_result');
      expect(toolResult?.data).toEqual({ summary: 'done', toolUseIds: ['tc-1'] });

      const textEvents = events.filter((e) => e.type === 'text');
      expect(textEvents.map((e) => e.data)).toEqual([
        { text: 'Hello ', isFinal: false },
        { text: 'from Antigravity!', isFinal: false },
        { text: 'Hello from Antigravity!', isFinal: true, isFullText: true },
      ]);

      const doneEvent = events.find((e) => e.type === 'done');
      expect(doneEvent?.source).toBe('antigravity');
      expect(doneEvent?.data).toMatchObject({
        stopReason: 'end_turn',
        result: 'Hello from Antigravity!',
        status: 'completed',
      });

      // Idle status MUST precede terminal done so Session stamps turnOrigin and leaves no trailing idle event.
      const doneIdx = events.findIndex((e) => e.type === 'done');
      const idleStatusIdx = events.findIndex(
        (e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false,
      );
      expect(idleStatusIdx).toBeGreaterThan(-1);
      expect(idleStatusIdx).toBeLessThan(doneIdx);
      expect(doneIdx).toBe(events.length - 1);

      expect(handle.getUsageSnapshot()).toMatchObject({
        contextTokens: 4200,
        contextWindow: 1_000_000,
        tokenUsage: 4200,
      });
      expect(handle.isTurnRunning?.()).toBe(false);

      const recorded = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as {
        argv: string[];
        requests: Array<{ method: string; params: Record<string, unknown> }>;
      };

      expect(recorded.argv).toContain('--add-dir');
      expect(recorded.argv).toContain(extraDir);
      expect(recorded.argv).toContain('--process-per-session');

      const newSessionReq = recorded.requests.find((r) => r.method === 'session/new');
      expect(newSessionReq?.params._meta).toEqual({
        antigravity: { systemPrompt: { append: 'Host custom instructions' } },
      });
      expect(newSessionReq?.params.mcpServers).toEqual([
        { type: 'http', name: 'local-mcp', url: 'http://127.0.0.1:9999/mcp' },
      ]);

      const promptReq = recorded.requests.find((r) => r.method === 'session/prompt');
      const promptBlocks = promptReq?.params.prompt as Array<Record<string, unknown>>;
      expect(promptBlocks[0]).toEqual({ type: 'text', text: 'Inspect this image and file' });
      expect(promptBlocks[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
      expect(typeof promptBlocks[1]?.data).toBe('string');
      expect(promptBlocks[2]).toMatchObject({
        type: 'resource_link',
        name: 'mock-acp-server.mjs',
      });
    } finally {
      await handle.close();
    }
  });

  it('supports switchModel, setEffort, set_model fallback, and session/resume fallback to session/new', async () => {
    const recordFile = path.join(workTmpDir, 'switch-record.json');
    const agent = makeAgent({
      MOCK_ACP_RECORD_FILE: recordFile,
      MOCK_ACP_FAIL_RESUME: '1',
    });

    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      resumeSessionId: 'stale-session-id',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });

    try {
      expect(handle.id).toBe('agy-session-001');
      expect(handle.model).toBe('gemini-4-neon');
      expect(handle.getEffort?.()).toBe('high');

      await handle.setEffort?.('max');
      expect(handle.getEffort?.()).toBe('max');

      await handle.switchModel('gemini-3.5-flash');
      expect(handle.model).toBe('gemini-3.5-flash');
      expect(handle.getEffort?.()).toBe('low');

      // Model without thought_level option reconciles effort cleanly.
      await handle.switchModel('claude-sonnet-4');
      expect(handle.model).toBe('claude-sonnet-4');
      await handle.setEffort?.('high'); // no-op when model exposes no thought_level

      const recorded = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as {
        requests: Array<{ method: string; params: Record<string, unknown> }>;
      };
      expect(recorded.requests.some((r) => r.method === 'session/resume')).toBe(true);
      expect(recorded.requests.some((r) => r.method === 'session/new')).toBe(true);
      expect(
        recorded.requests.filter((r) => r.method === 'session/set_config_option').map((r) => r.params),
      ).toEqual([
        { sessionId: 'agy-session-001', configId: 'thought_level', value: 'max' },
        { sessionId: 'agy-session-001', configId: 'model', value: 'gemini-3.5-flash' },
        { sessionId: 'agy-session-001', configId: 'model', value: 'claude-sonnet-4' },
      ]);
    } finally {
      await handle.close();
    }

    // Verify fallback to session/set_model when session/set_config_option returns -32601.
    const fallbackRecordFile = path.join(workTmpDir, 'fallback-model-record.json');
    const fallbackAgent = makeAgent({
      MOCK_ACP_RECORD_FILE: fallbackRecordFile,
      MOCK_ACP_FALLBACK_SET_MODEL: '1',
    });
    const fallbackHandle = await fallbackAgent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    try {
      await fallbackHandle.switchModel('gemini-3.5-flash');
      expect(fallbackHandle.model).toBe('gemini-3.5-flash');
      const rec = JSON.parse(await fsp.readFile(fallbackRecordFile, 'utf8')) as {
        requests: Array<{ method: string; params: Record<string, unknown> }>;
      };
      expect(rec.requests.some((r) => r.method === 'session/set_model')).toBe(true);
      // Fallback set_model must re-apply active thought_level when supported by target model.
      expect(
        rec.requests.some(
          (r) =>
            r.method === 'session/set_config_option' &&
            r.params.configId === 'thought_level' &&
            r.params.value === 'high',
        ),
      ).toBe(true);
    } finally {
      await fallbackHandle.close();
    }
  });

  it('handles setPermissionMode mapping, interactive tool approval, bypassPermissions auto-approve, and interaction_* user questions', async () => {
    const recordFile = path.join(workTmpDir, 'perm-record.json');
    const agent = makeAgent({ MOCK_ACP_RECORD_FILE: recordFile });

    const handle: AntigravitySessionHandle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      permissionMode: 'default',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });

    try {
      const iter = handle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id

      // 1. Mode mapping checks (only sends session/set_mode when mode actually changes).
      await handle.setPermissionMode?.('plan');
      await handle.setPermissionMode?.('auto');
      await handle.setPermissionMode?.('acceptEdits');
      await handle.setPermissionMode?.('default');
      await handle.setPermissionMode?.('ask'); // maps to 'default' (same as current) -> no extra RPC

      const seenRequests: InteractionRequest[] = [];
      let nextDecision: InteractionDecision = { kind: 'permission', behavior: 'allow' };
      handle.setInteractionResolver(async (req) => {
        seenRequests.push(req);
        return nextDecision;
      });

      // 2. Interactive allow_once
      nextDecision = { kind: 'permission', behavior: 'allow' };
      await handle.send({ type: 'user', content: 'TRIGGER_PERM_ALLOW_ONCE' });
      let turnEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(turnEvents.some((e) => e.type === 'interaction_request')).toBe(true);
      expect(seenRequests.at(-1)?.kind).toBe('permission');

      // 3. Interactive allow_always (session-scoped permissionUpdates)
      nextDecision = {
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates: [{ destination: 'session', toolName: 'bash' }],
      };
      await handle.send({ type: 'user', content: 'TRIGGER_PERM_ALLOW_ALWAYS' });
      await collectTurnEvents(iter, (e) => e.type === 'done');

      // 4. Interactive deny -> reject_once
      nextDecision = { kind: 'permission', behavior: 'deny', reason: 'not allowed' };
      await handle.send({ type: 'user', content: 'TRIGGER_PERM_DENY' });
      await collectTurnEvents(iter, (e) => e.type === 'done');

      // 5. Interactive cancel -> cancelled
      nextDecision = { kind: 'permission', behavior: 'deny', reason: 'cancelled' };
      await handle.send({ type: 'user', content: 'TRIGGER_PERM_CANCEL' });
      await collectTurnEvents(iter, (e) => e.type === 'done');

      // 6. bypassPermissions auto-approves tool requests WITHOUT calling resolver
      const countBeforeBypass = seenRequests.length;
      await handle.setPermissionMode?.('bypassPermissions');
      await handle.send({ type: 'user', content: 'TRIGGER_PERM_BYPASS' });
      turnEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(seenRequests.length).toBe(countBeforeBypass);
      expect(turnEvents.some((e) => e.type === 'interaction_request')).toBe(false);

      // 7. Native user question (`interaction_*`) MUST STILL prompt user even under bypassPermissions!
      nextDecision = {
        kind: 'ask_user_question',
        answers: { interaction_q1: 'Vitest' },
      };
      await handle.send({ type: 'user', content: 'TRIGGER_USER_QUESTION' });
      turnEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(seenRequests.length).toBe(countBeforeBypass + 1);
      const qReq = seenRequests.at(-1);
      expect(qReq?.kind).toBe('ask_user_question');
      expect(turnEvents.some((e) => e.type === 'interaction_request')).toBe(true);

      const recorded = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as {
        requests: Array<{ method: string; params: Record<string, unknown> }>;
        permissionReplies: Array<{ outcome: Record<string, unknown> }>;
      };

      const modeCalls = recorded.requests
        .filter((r) => r.method === 'session/set_mode')
        .map((r) => r.params.modeId);
      expect(modeCalls).toEqual(['plan', 'auto', 'accept-edits', 'default']);

      expect(recorded.permissionReplies).toEqual([
        { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } },
        { outcome: { outcome: 'selected', optionId: 'opt-allow-always' } },
        { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } },
        { outcome: { outcome: 'cancelled' } },
        { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } },
        { outcome: { outcome: 'selected', optionId: 'opt-vitest' } },
      ]);
    } finally {
      await handle.close();
    }
  });

  it('sends session/cancel on abort() and resolves turn as cancelled', async () => {
    const recordFile = path.join(workTmpDir, 'abort-record.json');
    const agent = makeAgent({ MOCK_ACP_RECORD_FILE: recordFile });

    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });

    try {
      const iter = handle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id

      await handle.send({ type: 'user', content: 'TRIGGER_ABORT' });
      await collectTurnEvents(iter, (e) => e.type === 'text');

      expect(handle.isTurnRunning?.()).toBe(true);
      await handle.abort();

      const remaining = await collectTurnEvents(iter, (e) => e.type === 'done');
      const doneEvt = remaining.find((e) => e.type === 'done');
      expect(doneEvt?.data).toMatchObject({
        stopReason: 'cancelled',
        status: 'cancelled',
      });
      expect(handle.isTurnRunning?.()).toBe(false);

      const recorded = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as {
        notifications: Array<{ method: string; params: Record<string, unknown> }>;
      };
      expect(recorded.notifications).toContainEqual({
        method: 'session/cancel',
        params: { sessionId: 'agy-session-001' },
      });
    } finally {
      await handle.close();
    }
  });

  it('maps JSON-RPC -32000 and non-JSON stdout auth URL prompt into AgentNotAuthenticatedError / unauthenticated discovery', async () => {
    // 1. JSON-RPC -32000 Authentication required
    const rpcUnauthAgent = makeAgent({ MOCK_ACP_MODE: 'unauthenticated-rpc' });
    await expect(
      rpcUnauthAgent.startSession({
        workingDir: workTmpDir,
        model: 'gemini-4-neon',
        vendorOptions: {
          binaryPrefixArgs: [mockServerPath],
          initializeTimeoutMs: 5_000,
          requestTimeoutMs: 5_000,
        },
      }),
    ).rejects.toBeInstanceOf(AgentNotAuthenticatedError);

    const rpcDiscovery = await discoverAntigravityAcpModels({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      env: { MOCK_ACP_MODE: 'unauthenticated-rpc' },
      logger: createSilentLogger(),
    });
    expect(rpcDiscovery.authenticated).toBe(false);
    expect(rpcDiscovery.models).toEqual([]);
    expect(rpcDiscovery.error).toContain('Authentication required');

    // 2. Non-JSON stdout auth URL prompt ("Open the following link to authenticate...")
    const stdoutAuthAgent = makeAgent({ MOCK_ACP_MODE: 'auth-stdout-link' });
    await expect(
      stdoutAuthAgent.startSession({
        workingDir: workTmpDir,
        model: 'gemini-4-neon',
        vendorOptions: {
          binaryPrefixArgs: [mockServerPath],
          initializeTimeoutMs: 5_000,
          requestTimeoutMs: 5_000,
        },
      }),
    ).rejects.toBeInstanceOf(AgentNotAuthenticatedError);

    const stdoutDiscovery = await discoverAntigravityAcpModels({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      env: { MOCK_ACP_MODE: 'auth-stdout-link' },
      logger: createSilentLogger(),
    });
    expect(stdoutDiscovery.authenticated).toBe(false);
    expect(stdoutDiscovery.models).toEqual([]);
    expect(stdoutDiscovery.error).toContain('sign-in');

    // 3. Explicit GEMINI_API_KEY switches authenticate methodId to 'gemini-api-key'
    const apiKeyRecordFile = path.join(workTmpDir, 'apikey-record.json');
    const apiKeyDiscovery = await discoverAntigravityAcpModels({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      env: {
        GEMINI_API_KEY: 'test-gemini-key-value',
        MOCK_ACP_RECORD_FILE: apiKeyRecordFile,
      },
      logger: createSilentLogger(),
    });
    expect(apiKeyDiscovery.authenticated).toBe(true);
    const apiKeyRec = JSON.parse(await fsp.readFile(apiKeyRecordFile, 'utf8')) as {
      requests: Array<{ method: string; params: Record<string, unknown> }>;
    };
    expect(apiKeyRec.requests.find((r) => r.method === 'authenticate')?.params).toEqual({
      methodId: 'gemini-api-key',
    });
  });

  it('orders terminal error/done cleanly, flushes active text/thinking on failure, clears Session terminalErrorDrain, and classifies non-success stopReasons', async () => {
    const agent = makeAgent();
    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });

    const session = new Session({
      id: 'test-antigravity-session',
      agentKind: 'antigravity',
      workDir: workTmpDir,
      handle,
      capabilities: agent.capabilities,
      logger: createSilentLogger(),
    });

    const observedEvents: AgentEvent[] = [];
    session.onEvent((evt) => observedEvents.push(evt));

    try {
      // 1. Mid-turn failure flushes thinking + text, emits idle status BEFORE error, and pairs done
      // so Session does NOT tear down after 250ms terminalErrorDrain.
      await session.send(
        { type: 'user', content: 'TRIGGER_FAIL_AFTER_STREAM' },
        { origin: { kind: 'scheduler', scheduleId: 'sched-1' } },
      );

      await vi.waitFor(() => {
        expect(observedEvents.some((e) => e.type === 'done')).toBe(true);
      });

      const finalTextIdx = observedEvents.findIndex(
        (e) =>
          e.type === 'text' &&
          (e.data as { isFinal?: boolean; isFullText?: boolean }).isFinal === true &&
          (e.data as { isFullText?: boolean }).isFullText === true,
      );
      const finalThinkingIdx = observedEvents.findIndex(
        (e) => e.type === 'thinking' && (e.data as { stage?: string }).stage === 'final',
      );
      const idleStatusIdx = observedEvents.findIndex(
        (e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false,
      );
      const errorIdx = observedEvents.findIndex((e) => e.type === 'error');
      const doneIdx = observedEvents.findIndex((e) => e.type === 'done');

      expect(finalThinkingIdx).toBeGreaterThan(-1);
      expect(finalTextIdx).toBeGreaterThan(-1);
      expect(idleStatusIdx).toBeGreaterThan(finalTextIdx);
      expect(errorIdx).toBeGreaterThan(idleStatusIdx);
      expect(doneIdx).toBeGreaterThan(errorIdx);
      // Idle status and terminal error both carry turnOrigin because idle status came BEFORE error.
      expect(observedEvents[idleStatusIdx]?.turnOrigin).toEqual({
        kind: 'scheduler',
        scheduleId: 'sched-1',
      });
      expect(observedEvents[errorIdx]?.turnOrigin).toEqual({
        kind: 'scheduler',
        scheduleId: 'sched-1',
      });
      expect(observedEvents[doneIdx]?.data).toMatchObject({ status: 'failed' });

      // Wait longer than Session's 250ms TERMINAL_ERROR_DRAIN_GRACE_MS and verify session stays active!
      await new Promise((r) => setTimeout(r, 350));
      expect(session.getStatus()).toBe('active');
      expect(session.getObservedCurrentTurnTerminal().kind).toBe('error');

      // 2. Non-cancelled non-success stopReasons are NEVER masked as plain 'completed'.
      for (const [stopReason, expectedReason] of [
        ['max_tokens', 'output-limit'],
        ['refusal', 'refusal'],
        ['max_turn_requests', 'max_turn_requests'],
      ] as const) {
        observedEvents.length = 0;
        await session.send({ type: 'user', content: `TRIGGER_STOP_REASON:${stopReason}` });
        await vi.waitFor(() => {
          expect(observedEvents.some((e) => e.type === 'done')).toBe(true);
        });
        const errEvt = observedEvents.find((e) => e.type === 'error');
        const doneEvt = observedEvents.find((e) => e.type === 'done');
        const idleIdx = observedEvents.findIndex(
          (e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false,
        );
        expect(idleIdx).toBeGreaterThan(-1);
        expect(idleIdx).toBeLessThan(observedEvents.findIndex((e) => e.type === 'error'));
        expect(errEvt?.data).toMatchObject({
          isTerminal: true,
          reason: expectedReason,
          stopReason,
        });
        expect(doneEvt?.data).toMatchObject({
          stopReason,
          status: 'failed',
        });
      }
    } finally {
      await session.close();
    }
  });

  it('enforces plan mode precedence over bypassPermissions, restores default from initial plan mode, syncs current_mode_update, and never dismisses interaction_* on bypass switch', async () => {
    const recordFile = path.join(workTmpDir, 'plan-bypass-record.json');
    const agent = makeAgent({ MOCK_ACP_RECORD_FILE: recordFile });

    // 1. Initial permissionMode='plan' initializes planModeEnabled=true and restores 'default' on setPlanMode(false).
    const planHandle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      permissionMode: 'plan',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    try {
      expect(planHandle.getPlanMode?.()).toBe(true);
      await planHandle.setPlanMode?.(false);
      expect(planHandle.getPlanMode?.()).toBe(false);

      const rec = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as {
        requests: Array<{ method: string; params: Record<string, unknown> }>;
      };
      const modes = rec.requests
        .filter((r) => r.method === 'session/set_mode')
        .map((r) => r.params.modeId);
      expect(modes).toEqual(['plan', 'default']);
    } finally {
      await planHandle.close();
    }

    // 2. planModeEnabled=true takes precedence over bypassPermissions (tool calls still prompt resolver)
    //    AND current_mode_update syncs planModeEnabled + emits plan_mode_changed
    //    AND switching to bypassPermissions ONLY dismisses tool approvals, NEVER interaction_* questions.
    const recordFile2 = path.join(workTmpDir, 'plan-bypass-2.json');
    const agent2 = makeAgent({ MOCK_ACP_RECORD_FILE: recordFile2 });
    const handle = await agent2.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      permissionMode: 'bypassPermissions',
      planMode: true,
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });

    try {
      const iter = handle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id

      const seenRequests: InteractionRequest[] = [];
      handle.setInteractionResolver(async (req) => {
        seenRequests.push(req);
        return { kind: 'permission', behavior: 'allow' };
      });

      // Tool permission must NOT auto-approve while planModeEnabled === true!
      await handle.send({ type: 'user', content: 'TRIGGER_PERM_BYPASS' });
      await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0]?.kind).toBe('permission');

      // current_mode_update from agy exiting plan mode syncs planModeEnabled=false and emits plan_mode_changed.
      await handle.send({ type: 'user', content: 'TRIGGER_MODE_UPDATE:default' });
      let turnEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(handle.getPlanMode?.()).toBe(false);
      expect(turnEvents).toContainEqual({
        type: 'plan_mode_changed',
        data: { enabled: false },
        source: 'antigravity',
      });

      // Entering plan mode via current_mode_update emits plan_mode_changed { enabled: true }.
      await handle.send({ type: 'user', content: 'TRIGGER_MODE_UPDATE:plan' });
      turnEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(handle.getPlanMode?.()).toBe(true);
      expect(turnEvents).toContainEqual({
        type: 'plan_mode_changed',
        data: { enabled: true },
        source: 'antigravity',
      });

      // Switch to default, start a turn with BOTH a pending tool approval and a pending interaction_* question,
      // then switch to bypassPermissions -> tool approval auto-resolves/dismisses, question stays alive!
      await handle.setPermissionMode?.('default');

      let resolveQuestion!: (decision: InteractionDecision) => void;
      let questionSignalAborted = false;
      let sawPermReq = false;
      let sawQuestionReq = false;
      let bothPending!: () => void;
      const bothPendingPromise = new Promise<void>((r) => {
        bothPending = r;
      });

      handle.setInteractionResolver((req, signal) => {
        if (req.kind === 'permission') {
          sawPermReq = true;
          if (sawPermReq && sawQuestionReq) bothPending();
          return new Promise<InteractionDecision>(() => {
            // stays pending until bypass switch dismisses it
          });
        }
        sawQuestionReq = true;
        signal?.addEventListener('abort', () => {
          questionSignalAborted = true;
        });
        if (sawPermReq && sawQuestionReq) bothPending();
        return new Promise<InteractionDecision>((resolve) => {
          resolveQuestion = resolve;
        });
      });

      await handle.send({ type: 'user', content: 'TRIGGER_CONCURRENT_PERM_AND_QUESTION' });
      await bothPendingPromise;

      await handle.setPermissionMode?.('bypassPermissions');
      expect(questionSignalAborted).toBe(false);

      // Now answer the still-live user question so the turn finishes cleanly.
      resolveQuestion({
        kind: 'ask_user_question',
        answers: { interaction_q_concurrent: 'Yes' },
      });

      const concurrentEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      const dismissed = concurrentEvents.filter((e) => e.type === 'interaction_dismissed');
      expect(dismissed).toHaveLength(1);
      expect(dismissed[0]?.data).toMatchObject({
        reason: 'permission_mode_bypass',
        resolvedAs: 'allow',
      });
      expect((dismissed[0]?.data as { requestId: string }).requestId).toContain('antigravity-perm-');

      const rec2 = JSON.parse(await fsp.readFile(recordFile2, 'utf8')) as {
        permissionReplies: Array<{ outcome: Record<string, unknown> }>;
      };
      expect(rec2.permissionReplies.slice(-2)).toEqual([
        { outcome: { outcome: 'selected', optionId: 'opt-allow-once' } },
        { outcome: { outcome: 'selected', optionId: 'opt-yes' } },
      ]);
    } finally {
      await handle.close();
    }
  });

  it('guards malformed permission options, avoids orphaned interaction_request when resolver is missing, and handles interaction_* dedup/truncation/free-text', async () => {
    // 1. selectAcpPermissionOptionId with malformed entries must never throw TypeError.
    const malformedOptions = [
      null,
      undefined,
      'invalid',
      { optionId: 123, kind: 'allow_once', name: null },
      { optionId: '   ', kind: 'allow_once', name: 'blank' },
      { optionId: 'opt-no-kind', kind: 42, name: 'bad kind' },
      { optionId: 'opt-good-allow', kind: 'allow_once', name: 'Allow' },
      { optionId: 'opt-good-reject', kind: 'reject_once', name: 'Deny' },
    ] as unknown as AcpPermissionOption[];

    expect(selectAcpPermissionOptionId(malformedOptions, 'allow_once')).toBe('opt-good-allow');
    expect(selectAcpPermissionOptionId(malformedOptions, 'allow_always')).toBe('opt-good-allow');
    expect(selectAcpPermissionOptionId(malformedOptions, 'reject_once')).toBe('opt-good-reject');
    expect(selectAcpPermissionOptionId(null as unknown as AcpPermissionOption[], 'allow_once')).toBeUndefined();

    // 2. interaction_* deduplication, invalid option filtering, truncated-label collision disambiguation, and free-text safety.
    const longPrefix = 'A'.repeat(550);
    const reqWithCollisions: AcpRequestPermissionParams = {
      sessionId: 's1',
      toolCall: { toolCallId: 'interaction_collide', title: 'Pick long option' },
      options: [
        null as unknown as AcpPermissionOption,
        { optionId: '', name: 'empty-id', kind: 'allow_once' },
        { optionId: 'opt-1', name: `${longPrefix}-first`, kind: 'allow_once' },
        { optionId: 'opt-1', name: 'duplicate-should-be-deduped', kind: 'allow_once' },
        { optionId: 'opt-2', name: `${longPrefix}-second`, kind: 'allow_once' },
      ],
    };

    const extracted = extractAntigravityUserInputQuestion(reqWithCollisions);
    expect(extracted?.options).toHaveLength(2);
    expect(extracted?.options?.[0]?.label).not.toBe(extracted?.options?.[1]?.label);
    expect(
      resolveAntigravityUserInputOptionId(reqWithCollisions, {
        interaction_collide: extracted!.options![0]!.label,
      }),
    ).toBe('opt-1');
    expect(
      resolveAntigravityUserInputOptionId(reqWithCollisions, {
        interaction_collide: extracted!.options![1]!.label,
      }),
    ).toBe('opt-2');
    // Unmatched free-text answer returns undefined cleanly without crashing.
    expect(
      resolveAntigravityUserInputOptionId(reqWithCollisions, {
        interaction_collide: 'Some custom free-text response not in options',
      }),
    ).toBeUndefined();
    expect(
      resolveAntigravityUserInputOptionId(
        reqWithCollisions,
        null as unknown as Record<string, string>,
      ),
    ).toBeUndefined();

    // 3. No interactionResolver registered -> denies/cancels cleanly WITHOUT emitting orphaned interaction_request.
    const recordFile = path.join(workTmpDir, 'no-resolver-record.json');
    const agent = makeAgent({ MOCK_ACP_RECORD_FILE: recordFile });
    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      permissionMode: 'default',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    try {
      const iter = handle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id

      await handle.send({ type: 'user', content: 'TRIGGER_PERM_DENY' });
      const permEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(permEvents.some((e) => e.type === 'interaction_request')).toBe(false);

      await handle.send({ type: 'user', content: 'TRIGGER_USER_QUESTION' });
      const qEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(qEvents.some((e) => e.type === 'interaction_request')).toBe(false);

      const rec = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as {
        permissionReplies: Array<{ outcome: Record<string, unknown> }>;
      };
      expect(rec.permissionReplies).toEqual([
        { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } },
        { outcome: { outcome: 'cancelled' } },
      ]);
    } finally {
      await handle.close();
    }
  });

  it('handles startup auth URL without trailing LF during initialize, prefixes AgentNotAuthenticatedError, and avoids duplicate mid-turn auth_required errors', async () => {
    // 1. Unterminated auth URL emitted during initialize() rejects immediately with deviceLinkContract prefix.
    const initAuthAgent = makeAgent({ MOCK_ACP_MODE: 'auth-on-initialize' });
    let initAuthErr: unknown;
    try {
      await initAuthAgent.startSession({
        workingDir: workTmpDir,
        model: 'gemini-4-neon',
        vendorOptions: {
          binaryPrefixArgs: [mockServerPath],
          initializeTimeoutMs: 5_000,
          requestTimeoutMs: 5_000,
        },
      });
    } catch (err) {
      initAuthErr = err;
    }
    expect(initAuthErr).toBeInstanceOf(AgentNotAuthenticatedError);
    expect((initAuthErr as Error).message).toMatch(/^antigravity not authenticated: /);

    // 2. Mid-turn auth_required emits exactly ONE terminal error + paired done (no duplicate terminal error or unhandled rejection).
    const agent = makeAgent();
    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    try {
      const iter = handle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id

      await handle.send({ type: 'user', content: 'TRIGGER_MID_TURN_AUTH' });
      const events = await collectTurnEvents(iter, (e) => e.type === 'done');

      // Give any racing rejection microtasks a chance to settle.
      await new Promise((r) => setTimeout(r, 80));

      const authErrors = events.filter((e) => e.type === 'error');
      const doneEvents = events.filter((e) => e.type === 'done');
      expect(authErrors).toHaveLength(1);
      expect(authErrors[0]?.data).toMatchObject({
        isTerminal: true,
        reason: 'auth_required',
      });
      expect(doneEvents).toHaveLength(1);
      expect(doneEvents[0]?.data).toMatchObject({ status: 'failed' });
    } finally {
      await handle.close();
    }
  });

  it('waits for stdout end after child exit instead of cutting off at 50ms', async () => {
    const client = new AntigravityAcpClient({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      env: { ...process.env, MOCK_ACP_MODE: 'exit-with-delayed-stdout' },
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      logger: createSilentLogger(),
    });
    try {
      const init = await client.initialize();
      expect(init.agentInfo?.version).toBe('1.5.9');
    } finally {
      await client.close('test cleanup');
    }
  });

  it('advertises honest extraDirs capability, warns and stays synced on unknown startup model/effort, and guards async send against abort/close', async () => {
    const warnings: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    const spyLogger: Logger = {
      ...createSilentLogger(),
      warn: (msg, ctx) => warnings.push({ msg, ctx }),
      child: () => spyLogger,
    };
    const recordFile = path.join(workTmpDir, 'unknown-startup-record.json');
    const agent = new AntigravityAgent({
      binaryPath: process.execPath,
      auth: createMockAuth({ MOCK_ACP_RECORD_FILE: recordFile }),
      runtimeConfig: {},
      logger: spyLogger,
    });

    // 1. Honest extraDirs capability
    expect(agent.capabilities.extraDirs).toMatchObject({
      supported: false,
      reason: 'not-implemented',
    });

    // 2. Unknown startup model & unsupported startup effort log warnings and stay accurately synced to active runtime state.
    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'non-existent-model-xyz',
      effort: 'minimal',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    try {
      expect(handle.model).toBe('gemini-4-neon');
      expect(handle.getEffort?.()).toBe('high');
      expect(warnings.some((w) => w.msg.includes('requested model is not in advertised options'))).toBe(true);
      expect(warnings.some((w) => w.msg.includes('requested effort is not in advertised options'))).toBe(true);

      // 3. Guard async send against abort() while awaiting image attachment reads.
      const statSpy = vi.spyOn(fsp, 'stat').mockImplementationOnce(async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { isFile: () => true, size: 100 } as unknown as fs.Stats;
      });
      const sendPromise = handle.send({
        type: 'user',
        content: [
          { type: 'text', text: 'Should not dispatch' },
          { type: 'image', path: sampleImagePath, mimeType: 'image/png' },
        ],
      });
      const abortedAssertion = expect(sendPromise).rejects.toThrow(/aborted/i);
      await new Promise((r) => setTimeout(r, 15));
      await handle.abort();
      await abortedAssertion;
      statSpy.mockRestore();

      // 4. Guard async send against close() while awaiting image attachment reads.
      const statSpy2 = vi.spyOn(fsp, 'stat').mockImplementationOnce(async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { isFile: () => true, size: 100 } as unknown as fs.Stats;
      });
      const sendPromise2 = handle.send({
        type: 'user',
        content: [
          { type: 'text', text: 'Should not dispatch on close' },
          { type: 'image', path: sampleImagePath, mimeType: 'image/png' },
        ],
      });
      const closedAssertion = expect(sendPromise2).rejects.toThrow(/closed/i);
      await new Promise((r) => setTimeout(r, 15));
      await handle.close();
      await closedAssertion;
      statSpy2.mockRestore();

      const rec = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as {
        requests: Array<{ method: string }>;
      };
      expect(rec.requests.some((r) => r.method === 'session/prompt')).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('kills Windows process tree via taskkill FIRST (no SIGTERM), falls back to SIGKILL on failure, and cleans tempDir on sync spawn failure', async () => {
    // 1. Windows kill ordering: taskkill first, NO SIGTERM, no SIGKILL needed when tree exits.
    const events1: string[] = [];
    const fakeChild1 = {
      pid: 4242,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: { end: () => events1.push('stdin.end') },
      kill: (sig?: NodeJS.Signals) => {
        events1.push(`kill:${sig ?? 'default'}`);
        return true;
      },
    };
    let exitChecks1 = 0;
    await terminateAcpChildProcess(fakeChild1, {
      platform: 'win32',
      eofGraceMs: 1,
      termGraceMs: 1,
      killGraceMs: 1,
      killWindowsTree: async (pid) => {
        events1.push(`taskkill:${pid}`);
        fakeChild1.exitCode = 1;
        return true;
      },
      waitForExit: async () => {
        exitChecks1 += 1;
        return exitChecks1 >= 2;
      },
    });
    expect(events1).toEqual(['stdin.end', 'taskkill:4242']);

    // 2. Windows fallback: if taskkill fails and process stays alive, fall back to SIGKILL (still never SIGTERM).
    const events2: string[] = [];
    const fakeChild2 = {
      pid: 4343,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: { end: () => events2.push('stdin.end') },
      kill: (sig?: NodeJS.Signals) => {
        events2.push(`kill:${sig ?? 'default'}`);
        fakeChild2.signalCode = 'SIGKILL';
        return true;
      },
    };
    await terminateAcpChildProcess(fakeChild2, {
      platform: 'win32',
      eofGraceMs: 1,
      termGraceMs: 1,
      killGraceMs: 1,
      killWindowsTree: async (pid) => {
        events2.push(`taskkill:${pid}`);
        return false;
      },
      waitForExit: async () => fakeChild2.signalCode !== null,
    });
    expect(events2).toEqual(['stdin.end', 'taskkill:4343', 'kill:SIGKILL']);

    // 3. Synchronous spawn() throw cleans isolatedTempDir cleanly (zero leaked cindy-agy-* dirs).
    const spawnFailTempBase = path.join(workTmpDir, 'spawn-fail-tmp-base');
    await fsp.mkdir(spawnFailTempBase, { recursive: true });
    expect(
      () =>
        new AntigravityAcpClient({
          binaryPath: 'invalid\0binary',
          cwd: workTmpDir,
          tempBaseDir: spawnFailTempBase,
          logger: createSilentLogger(),
        }),
    ).toThrow();
    const leftovers = await fsp.readdir(spawnFailTempBase);
    expect(leftovers).toEqual([]);
  });

  it('avoids handle TDZ ReferenceError when agy exits during startup config and cleans up in-flight startSession on agent.dispose()', async () => {
    // 1. Child exits abruptly during startup setModel config -> must reject cleanly without TDZ ReferenceError.
    const crashAgent = makeAgent({ MOCK_ACP_MODE: 'exit-during-startup-config' });
    let startupErr: unknown;
    try {
      await crashAgent.startSession({
        workingDir: workTmpDir,
        model: 'gemini-3.5-flash',
        vendorOptions: {
          binaryPrefixArgs: [mockServerPath],
          initializeTimeoutMs: 5_000,
          requestTimeoutMs: 5_000,
        },
      });
    } catch (err) {
      startupErr = err;
    }
    expect(startupErr).toBeInstanceOf(Error);
    expect(startupErr).not.toBeInstanceOf(ReferenceError);
    expect((startupErr as Error).message).toMatch(/closed|exited/i);

    // 2. agent.dispose() while startSession() is still in flight kills the subprocess & cleans tempDir.
    const disposeTempBase = path.join(workTmpDir, 'dispose-inflight-tmp');
    await fsp.mkdir(disposeTempBase, { recursive: true });
    const hangAgent = makeAgent({ MOCK_ACP_MODE: 'hang-on-initialize' });
    const startPromise = hangAgent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        tempBaseDir: disposeTempBase,
        initializeTimeoutMs: 10_000,
        requestTimeoutMs: 10_000,
      },
    });
    const disposeAssertion = expect(startPromise).rejects.toThrow(/closed|disposed/i);
    await new Promise((r) => setTimeout(r, 80));
    await hangAgent.dispose();
    await disposeAssertion;
    await vi.waitFor(async () => {
      const remaining = await fsp.readdir(disposeTempBase);
      expect(remaining).toEqual([]);
    });
  });

  it('latches and deduplicates authRequiredError across stdout/stderr links and JSON-RPC -32000, rejecting subsequent requests immediately', async () => {
    // 1. Duplicate auth links on stdout + stderr fire authRequiredHandlers ONCE and latch for subsequent requests.
    const client1 = new AntigravityAcpClient({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      env: { ...process.env, MOCK_ACP_MODE: 'auth-double-link' },
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      logger: createSilentLogger(),
    });
    const notified1: AntigravityAuthRequiredError[] = [];
    client1.onAuthRequired((err) => notified1.push(err));
    try {
      await expect(client1.initialize()).rejects.toBeInstanceOf(AntigravityAuthRequiredError);
      await new Promise((r) => setTimeout(r, 50));
      expect(notified1).toHaveLength(1);
      expect(client1.getAuthRequiredError()).toBe(notified1[0]);

      // Subsequent request() while latched immediately rejects with the same latched error.
      let secondErr: unknown;
      try {
        await client1.sendRequest('session/new', { cwd: workTmpDir, mcpServers: [] }, 5_000);
      } catch (err) {
        secondErr = err;
      }
      expect(secondErr).toBe(notified1[0]);
      expect(notified1).toHaveLength(1);
    } finally {
      await client1.close('test cleanup');
    }

    // 2. JSON-RPC -32000 notifies authRequiredHandlers ONCE and latches for subsequent requests.
    const client2 = new AntigravityAcpClient({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      env: { ...process.env, MOCK_ACP_MODE: 'unauthenticated-rpc' },
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      logger: createSilentLogger(),
    });
    const notified2: AntigravityAuthRequiredError[] = [];
    client2.onAuthRequired((err) => notified2.push(err));
    try {
      await client2.initialize();
      await expect(client2.authenticate('oauth-personal')).rejects.toBeInstanceOf(
        AntigravityAuthRequiredError,
      );
      expect(notified2).toHaveLength(1);
      expect(notified2[0]?.code).toBe(-32000);

      let postAuthErr: unknown;
      try {
        await client2.sendRequest('session/new', { cwd: workTmpDir, mcpServers: [] }, 5_000);
      } catch (err) {
        postAuthErr = err;
      }
      expect(postAuthErr).toBe(notified2[0]);
      expect(notified2).toHaveLength(1);
    } finally {
      await client2.close('test cleanup');
    }

    // 3. Subsequent handle.send() after mid-turn auth latch emits idle status + error + done instead of sticking running.
    const liveAgent = makeAgent();
    const liveHandle = await liveAgent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    try {
      const iter = liveHandle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id

      await liveHandle.send({ type: 'user', content: 'TRIGGER_MID_TURN_AUTH' });
      await collectTurnEvents(iter, (e) => e.type === 'done');

      await expect(
        liveHandle.send({ type: 'user', content: 'Follow-up while latched' }),
      ).rejects.toBeInstanceOf(AntigravityAuthRequiredError);
      const failEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      const idleIdx = failEvents.findIndex(
        (e) => e.type === 'status' && (e.data as { isRunning?: boolean }).isRunning === false,
      );
      const errIdx = failEvents.findIndex((e) => e.type === 'error');
      const doneIdx = failEvents.findIndex((e) => e.type === 'done');
      expect(idleIdx).toBeGreaterThan(-1);
      expect(errIdx).toBeGreaterThan(idleIdx);
      expect(doneIdx).toBeGreaterThan(errIdx);
      expect(liveHandle.isTurnRunning?.()).toBe(false);
    } finally {
      await liveHandle.close();
    }
  });

  it('resolves trailing stdout JSON-RPC responses before client.onClose fires', async () => {
    // 1. Low-level client: final unterminated JSON-RPC reply immediately followed by process.exit(0).
    const order: string[] = [];
    const client = new AntigravityAcpClient({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      env: { ...process.env, MOCK_ACP_MODE: 'reply-no-nl-then-exit' },
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      logger: createSilentLogger(),
    });
    let resolveClose!: () => void;
    const closedPromise = new Promise<void>((r) => {
      resolveClose = r;
    });
    client.onClose(() => {
      order.push('client_closed');
      resolveClose();
    });
    try {
      const initResult = await client.initialize();
      order.push('rpc_resolved');
      expect(initResult.agentInfo?.version).toBe('1.5.9');
      await closedPromise;
      expect(order).toEqual(['rpc_resolved', 'client_closed']);
    } finally {
      await client.close('test cleanup');
    }

    // 2. Full session: turn response sent right before process.exit(0) completes as end_turn without process_exited error.
    const agent = makeAgent();
    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    try {
      const iter = handle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id

      await handle.send({ type: 'user', content: 'TRIGGER_REPLY_THEN_EXIT' });
      const events = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(events.some((e) => e.type === 'error')).toBe(false);
      const doneEvt = events.find((e) => e.type === 'done');
      expect(doneEvt?.data).toMatchObject({
        stopReason: 'end_turn',
        status: 'completed',
        result: 'Final chunk before exit',
      });
    } finally {
      await handle.close();
    }
  });

  it('guards non-string toolCall.title, huge optionId disambiguation, legacy set_model effort failure, discoverModels env merge, extraDirs dedup, late updates, orphan interactions, and abort during preparingSend', async () => {
    // 1. Defensive non-string toolCall.title / kind / locations in extractAntigravityToolName & normalizeAntigravityToolInput.
    const weirdToolCall = {
      toolCallId: 'tc-weird',
      title: { nested: 'not-a-string' },
      kind: 42,
      rawInput: { file: 'a.ts' },
      locations: [null, { path: 123 }],
    } as unknown as AcpToolCallUpdatePayload;
    expect(extractAntigravityToolName(weirdToolCall)).toBe('tool');
    expect(normalizeAntigravityToolInput(weirdToolCall)).toEqual({ file: 'a.ts' });

    const numericTitleCall = {
      toolCallId: 'tc-num',
      title: 999,
      kind: 'read',
      rawInput: {},
    } as unknown as AcpToolCallUpdatePayload;
    expect(extractAntigravityToolName(numericTitleCall)).toBe('read');
    expect(normalizeAntigravityToolInput(numericTitleCall)).toEqual({});

    // 2. disambiguateTruncatedLabel keeps labels <= 512 and distinct when optionId.trim().length > 508.
    const longPrefix = 'B'.repeat(550);
    const hugeIdPrefix = 'opt-' + 'Z'.repeat(520);
    const hugeIdReq: AcpRequestPermissionParams = {
      sessionId: 's-huge',
      toolCall: { toolCallId: 'interaction_huge_ids', title: 'Pick option' },
      options: [
        { optionId: `${hugeIdPrefix}-1`, name: `${longPrefix}-one`, kind: 'allow_once' },
        { optionId: `${hugeIdPrefix}-2`, name: `${longPrefix}-two`, kind: 'allow_once' },
      ],
    };
    const hugeExtracted = extractAntigravityUserInputQuestion(hugeIdReq);
    expect(hugeExtracted?.options).toHaveLength(2);
    const label0 = hugeExtracted!.options![0]!.label;
    const label1 = hugeExtracted!.options![1]!.label;
    expect(label0.length).toBeLessThanOrEqual(512);
    expect(label1.length).toBeLessThanOrEqual(512);
    expect(label0).not.toBe(label1);
    expect(resolveAntigravityUserInputOptionId(hugeIdReq, { interaction_huge_ids: label0 })).toBe(
      `${hugeIdPrefix}-1`,
    );
    expect(resolveAntigravityUserInputOptionId(hugeIdReq, { interaction_huge_ids: label1 })).toBe(
      `${hugeIdPrefix}-2`,
    );

    // 3. buildAntigravityAcpArgs filters non-strings, normalizes paths, and deduplicates case-insensitively on win32.
    const winArgs = buildAntigravityAcpArgs({
      platform: 'win32',
      extraDirs: [
        null as unknown as string,
        123 as unknown as string,
        '   ',
        'C:/Repo/Sub/',
        'c:\\repo\\sub',
        'C:\\Repo\\Other\\..\\Sub\\',
        'D:\\Second\\',
      ],
    });
    expect(winArgs).toEqual([
      'acp',
      '--disable-telemetry',
      '--add-dir',
      'C:\\Repo\\Sub',
      '--add-dir',
      'D:\\Second',
    ]);

    // 4. discoverModels merges authEnv with overrides.env instead of clobbering authEnv.
    const mergeRecordFile = path.join(workTmpDir, 'discover-merge-record.json');
    const mergeAgent = makeAgent({ GEMINI_API_KEY: 'auth-env-secret-key' });
    const mergedDiscovery = await mergeAgent.discoverModels({
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      env: { MOCK_ACP_RECORD_FILE: mergeRecordFile },
    });
    expect(mergedDiscovery.authenticated).toBe(true);
    const mergeRec = JSON.parse(await fsp.readFile(mergeRecordFile, 'utf8')) as {
      requests: Array<{ method: string; params: Record<string, unknown> }>;
    };
    expect(mergeRec.requests.find((r) => r.method === 'authenticate')?.params).toEqual({
      methodId: 'gemini-api-key',
    });

    // 5. Legacy session/set_model fallback must NOT assign currentEffort = targetEffort when thought_level update fails.
    const legacyFailAgent = makeAgent({
      MOCK_ACP_FALLBACK_SET_MODEL: '1',
      MOCK_ACP_REJECT_THOUGHT: '1',
    });
    const legacyHandle = await legacyFailAgent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    try {
      expect(legacyHandle.getEffort?.()).toBe('high');
      await legacyHandle.switchModel('gemini-3.5-flash');
      expect(legacyHandle.model).toBe('gemini-3.5-flash');
      expect(legacyHandle.getEffort?.()).toBeNull();
    } finally {
      await legacyHandle.close();
    }

    // 6. Late post-turn session/update chunks ignored, orphan pending interactions dismissed on turn finish,
    //    and abort() during preparingSend immediately unblocks a subsequent send().
    const sessionAgent = makeAgent();
    const handle = await sessionAgent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      permissionMode: 'default',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    try {
      const iter = handle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id

      // 6a. Orphan pending interaction dismissed before done when turn finishes.
      handle.setInteractionResolver(() => new Promise<InteractionDecision>(() => {}));
      await handle.send({ type: 'user', content: 'TRIGGER_ORPHAN_INTERACTION_ON_END' });
      const orphanEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      const dismissedIdx = orphanEvents.findIndex((e) => e.type === 'interaction_dismissed');
      const orphanDoneIdx = orphanEvents.findIndex((e) => e.type === 'done');
      expect(dismissedIdx).toBeGreaterThan(-1);
      expect(dismissedIdx).toBeLessThan(orphanDoneIdx);

      // 6b. Late post-turn thinking/text chunks after done are ignored on idle session.
      await handle.send({ type: 'user', content: 'TRIGGER_LATE_UPDATES' });
      const turnEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(turnEvents.find((e) => e.type === 'done')?.data).toMatchObject({
        result: 'Valid turn reply',
      });
      // Wait for mock server's 20ms delayed post-turn chunks to arrive and be ignored.
      await new Promise((r) => setTimeout(r, 80));

      // 6c. abort() during slow preparingSend immediately cancels it so the next send() succeeds without waiting.
      const slowStatSpy = vi.spyOn(fsp, 'stat').mockImplementationOnce(async () => {
        await new Promise((r) => setTimeout(r, 2_000));
        return { isFile: () => true, size: 100 } as unknown as fs.Stats;
      });
      const abortedSend = handle.send({
        type: 'user',
        content: [
          { type: 'text', text: 'Slow prepare' },
          { type: 'image', path: sampleImagePath, mimeType: 'image/png' },
        ],
      });
      const abortedSendAssertion = expect(abortedSend).rejects.toThrow(/aborted/i);
      await new Promise((r) => setTimeout(r, 15));
      await handle.abort();
      await abortedSendAssertion;
      slowStatSpy.mockRestore();

      // Immediate subsequent send() must NOT fail with "already has an active turn" or wait on the 2s stat!
      const startedAt = Date.now();
      await handle.send({ type: 'user', content: 'Quick follow-up after abort' });
      const followUpEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      // Also confirms zero stray post-turn text/thinking chunks from 6b leaked into the queue ahead of this turn!
      expect(
        followUpEvents.some(
          (e) =>
            (e.type === 'text' || e.type === 'thinking') &&
            JSON.stringify(e.data).includes('Stray post-turn'),
        ),
      ).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('infers accurate Antigravity fallback context windows and probes verified server sizes & effort defaults cleanly', async () => {
    // 1. Heuristic fallback checks
    expect(inferAntigravityContextWindow('gemini-pro-orchestrator-neon').contextWindow).toBe(1_000_000);
    expect(inferAntigravityContextWindow('claude-opus-5-5').contextWindow).toBe(1_000_000);
    expect(inferAntigravityContextWindow('claude-sonnet-5-5').contextWindow).toBe(1_000_000);
    expect(inferAntigravityContextWindow('gpt-oss-120b-medium').contextWindow).toBe(131_072);
    expect(inferAntigravityContextWindow('claude-sonnet-4').contextWindow).toBe(200_000);

    // 2. Discovery probing captures usage_update.size across unchanged-size neighbors & reconciles defaultEffort
    const probed = await discoverAntigravityAcpModels({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      env: { MOCK_ACP_MODE: 'usage-probe' },
      logger: createSilentLogger(),
    });
    expect(probed.authenticated).toBe(true);
    expect(probed.models).toEqual([
      expect.objectContaining({
        id: 'gemini-4-neon',
        contextWindow: 1_048_576,
        contextWindowVerified: true,
        efforts: ['low', 'high', 'xhigh'],
        defaultEffort: 'high',
      }),
      expect.objectContaining({
        id: 'gemini-pro-orchestrator-neon',
        contextWindow: 1_048_576,
        contextWindowVerified: true,
        efforts: [],
        defaultEffort: null,
      }),
      expect.objectContaining({
        id: 'claude-opus-5-5',
        contextWindow: 1_000_000,
        contextWindowVerified: true,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      }),
      expect.objectContaining({
        id: 'claude-sonnet-5-5',
        contextWindow: 1_000_000,
        contextWindowVerified: true,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      }),
      expect.objectContaining({
        id: 'gpt-oss-120b-medium',
        contextWindow: 131_072,
        contextWindowVerified: true,
        efforts: [],
        defaultEffort: null,
      }),
    ]);

    // 3. Runtime switchModel keeps usage_update.size pushed during set_config_option & honors resolveModelContextLimit
    const agent = makeAgent({ MOCK_ACP_MODE: 'usage-probe' });
    const configuredAgent = new AntigravityAgent({
      auth: createMockAuth({ MOCK_ACP_MODE: 'usage-probe' }),
      runtimeConfig: { systemPrompt: 'test' },
      binaryPath: process.execPath,
      logger: createSilentLogger(),
      resolveModelContextLimit: (_providerId, modelId) =>
        modelId === 'claude-sonnet-5-5' ? 777_000 : null,
    });

    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: { binaryPrefixArgs: [mockServerPath], initializeTimeoutMs: 5_000, requestTimeoutMs: 5_000 },
    });
    try {
      await handle.switchModel('gpt-oss-120b-medium');
      // Emit a quick turn to confirm reported contextWindow stays 131_072 (server-verified during switch)
      const iter = handle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id
      await handle.send({ type: 'user', content: 'ping' });
      const turnEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      const finalStatus = [...turnEvents].reverse().find((e) => e.type === 'status');
      expect((finalStatus?.data as { contextWindow?: number })?.contextWindow).toBe(131_072);
    } finally {
      await handle.close();
    }

    const configuredHandle = await configuredAgent.startSession({
      workingDir: workTmpDir,
      model: 'claude-sonnet-5-5',
      vendorOptions: { binaryPrefixArgs: [mockServerPath], initializeTimeoutMs: 5_000, requestTimeoutMs: 5_000 },
    });
    try {
      const iter = configuredHandle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id
      await configuredHandle.send({ type: 'user', content: 'ping' });
      const turnEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      const finalStatus = [...turnEvents].reverse().find((e) => e.type === 'status');
      // First switch to claude-sonnet-5-5 did not emit usage_update -> consults resolveModelContextLimit (777_000)
      expect((finalStatus?.data as { contextWindow?: number })?.contextWindow).toBe(777_000);
    } finally {
      await configuredHandle.close();
    }
  });

  it('captures delayed switch-back usage_update within default probeSettleMs and wakes immediately on arrival', async () => {
    // 1. Switch-back usage_update delayed by 60ms (> legacy 30ms window) is captured under default probeSettleMs (150ms)
    const delayed = await discoverAntigravityAcpModels({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      env: { MOCK_ACP_MODE: 'usage-probe', MOCK_ACP_SWITCH_BACK_DELAY_MS: '60' },
      logger: createSilentLogger(),
    });
    expect(delayed.authenticated).toBe(true);
    const geminiNeon = delayed.models.find((m) => m.id === 'gemini-4-neon');
    expect(geminiNeon).toEqual(
      expect.objectContaining({
        id: 'gemini-4-neon',
        contextWindow: 1_048_576,
        contextWindowVerified: true,
      }),
    );

    // 2. Event-driven wait resolves as soon as usage_update arrives instead of sleeping up to probeSettleMs ceiling
    const startedAt = Date.now();
    const fast = await discoverAntigravityAcpModels({
      binaryPath: process.execPath,
      binaryPrefixArgs: [mockServerPath],
      cwd: workTmpDir,
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      probeSettleMs: 4_000,
      env: { MOCK_ACP_MODE: 'usage-probe', MOCK_ACP_EMIT_ALL_USAGE: '1' },
      logger: createSilentLogger(),
    });
    const elapsedMs = Date.now() - startedAt;
    expect(fast.authenticated).toBe(true);
    expect(fast.models.every((m) => m.contextWindowVerified === true)).toBe(true);
    expect(elapsedMs).toBeLessThan(2_500);
  });

  it('extracts Antigravity MCP calls and unwraps Arguments without leaking wrapper fields', () => {
    const mcpCallPayload: AcpToolCallUpdatePayload = {
      toolCallId: 'tc-mcp-1',
      title: 'Run cindy_helper/call_tool',
      kind: 'execute',
      rawInput: {
        ServerName: 'cindy_helper',
        ToolName: 'call_tool',
        Arguments: {
          name: 'send_to_session',
          args: { target_session_id: 's2' },
        },
      },
    };
    expect(extractAntigravityMcpCall(mcpCallPayload)).toEqual({
      serverName: 'cindy_helper',
      toolName: 'call_tool',
      rawArguments: {
        name: 'send_to_session',
        args: { target_session_id: 's2' },
      },
    });
    expect(extractAntigravityToolName(mcpCallPayload)).toBe('mcp__cindy_helper__call_tool');
    expect(normalizeAntigravityToolInput(mcpCallPayload)).toEqual({
      name: 'send_to_session',
      args: { target_session_id: 's2' },
    });

    const snakePrimitivePayload: AcpToolCallUpdatePayload = {
      toolCallId: 'tc-mcp-2',
      title: 'Run custom',
      kind: 'other',
      rawInput: {
        server_name: 'custom_srv',
        tool_name: 'ping',
        arguments: 'hello',
      },
    };
    expect(extractAntigravityToolName(snakePrimitivePayload)).toBe('mcp__custom_srv__ping');
    expect(normalizeAntigravityToolInput(snakePrimitivePayload)).toEqual({ value: 'hello' });

    const emptyArgsPayload: AcpToolCallUpdatePayload = {
      toolCallId: 'tc-mcp-3',
      title: 'Run empty',
      rawInput: {
        serverName: 'custom_srv',
        toolName: 'status',
      },
    };
    expect(extractAntigravityToolName(emptyArgsPayload)).toBe('mcp__custom_srv__status');
    expect(normalizeAntigravityToolInput(emptyArgsPayload)).toEqual({});

    const commandShadowPayload: AcpToolCallUpdatePayload = {
      toolCallId: 'tc-cmd-shadow',
      kind: 'execute',
      rawInput: {
        CommandLine: 'echo hi',
        ServerName: 'cindy_helper',
        ToolName: 'call_tool',
        Arguments: { foo: 'bar' },
      },
    };
    expect(extractAntigravityMcpCall(commandShadowPayload)).toBeNull();
    expect(extractAntigravityToolName(commandShadowPayload)).toBe('bash');
  });

  it('bridges local + remote HTTP MCP servers via preparePiExtraSpawnConfig, merges loopback NO_PROXY, avoids gated leaks, and disposes once on close and startup failure', async () => {
    const newRecordFile = path.join(workTmpDir, 'mcp-bridge-new-record.json');
    const resumeRecordFile = path.join(workTmpDir, 'mcp-bridge-resume-record.json');
    const disposeSpy = vi.fn();
    const gatedProvider: McpProvider = {
      name: 'gated_only_provider',
      toCodexMcpConfig: () => ({ type: 'http', url: 'http://127.0.0.1:4999/gated' }),
    };

    const prepareSpy = vi.fn<NonNullable<AgentDeps['preparePiExtraSpawnConfig']>>(async () => ({
      mcpBridge: {
        token: 'bridge-secret-token',
        servers: [
          { name: 'cindy_helper', url: 'http://127.0.0.1:4100/mcp?session=sess-mcp-1' },
          {
            name: 'remote_docs',
            url: 'https://docs.example.com/mcp',
            remote: {
              headerEnvVars: { 'X-Docs-Key': 'DOCS_API_KEY', 'X-Missing': 'MISSING_KEY' },
              startupTimeoutMs: 1_000,
              requestTimeoutMs: 2_000,
            },
          },
        ],
      },
      mcpEnv: { DOCS_API_KEY: 'docs-secret-123' },
      disposeSessionCtx: disposeSpy,
    }));

    const botPolicy = {
      mode: 'allowlist' as const,
      configured: ['remote_docs'],
      catalog: [{ name: 'remote_docs', source: 'custom' as const }],
    };
    const vendorOptions: Record<string, unknown> = {
      binaryPrefixArgs: [mockServerPath],
      initializeTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
    };

    const agent = new AntigravityAgent({
      binaryPath: process.execPath,
      auth: createMockAuth({
        MOCK_ACP_RECORD_FILE: newRecordFile,
        NO_PROXY: 'corp.internal,127.0.0.1',
        no_proxy: 'example.org,LOCALHOST',
      }),
      runtimeConfig: { makerMemoryEnabled: true },
      mcpProviders: [gatedProvider],
      preparePiExtraSpawnConfig: prepareSpy,
      logger: createSilentLogger(),
    });

    const handle = await agent.startSession({
      sessionId: 'sess-mcp-1',
      sessionInstanceId: 'inst-mcp-1',
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      makerMemoryScopeKey: 'bot:bot-42',
      botRuntimeProfile: {
        botId: 'bot-42',
        profileVersion: 1,
        skillPolicy: { mode: 'inherit', configured: [], catalog: [] },
        mcpPolicy: botPolicy,
        toolsetPolicy: { mode: 'inherit', configured: [], catalog: [] },
        projectContext: false,
      },
      vendorOptions,
    });

    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(prepareSpy).toHaveBeenCalledWith([gatedProvider], {
      agentKind: 'antigravity',
      sessionId: 'sess-mcp-1',
      sessionInstanceId: 'inst-mcp-1',
      workingDir: workTmpDir,
      memoryScopeKey: 'bot:bot-42',
      memoryEnabled: true,
      botMcpPolicy: botPolicy,
      vendorOptions,
      mcpCallerKind: 'root',
      mcpCallerAttested: true,
    });
    expect(prepareSpy.mock.calls[0]?.[1]?.vendorOptions).toBe(vendorOptions);

    const recNew = JSON.parse(await fsp.readFile(newRecordFile, 'utf8')) as {
      noProxyValue: string | null;
      envKeys: string[];
      requests: Array<{ method: string; params: Record<string, unknown> }>;
    };
    const newReq = recNew.requests.find((r) => r.method === 'session/new');
    expect(newReq?.params.mcpServers).toEqual([
      {
        type: 'http',
        name: 'cindy_helper',
        url: 'http://127.0.0.1:4100/mcp?session=sess-mcp-1',
        headers: [{ name: 'Authorization', value: 'Bearer bridge-secret-token' }],
      },
      {
        type: 'http',
        name: 'remote_docs',
        url: 'https://docs.example.com/mcp',
        headers: [{ name: 'X-Docs-Key', value: 'docs-secret-123' }],
      },
    ]);
    expect(recNew.envKeys).toEqual(['NO_PROXY']);
    const tokens = (recNew.noProxyValue ?? '').split(',');
    expect(tokens).toEqual(['corp.internal', '127.0.0.1', 'example.org', 'LOCALHOST', '::1']);
    expect(tokens).not.toContain('[::1]');

    await handle.close();
    await handle.close();
    expect(disposeSpy).toHaveBeenCalledTimes(1);

    // session/resume also receives bridged MCP servers
    const resumeDisposeSpy = vi.fn();
    const resumeAgent = new AntigravityAgent({
      binaryPath: process.execPath,
      auth: createMockAuth({ MOCK_ACP_RECORD_FILE: resumeRecordFile }),
      runtimeConfig: {},
      mcpProviders: [gatedProvider],
      preparePiExtraSpawnConfig: async () => ({
        mcpBridge: {
          token: 'resume-tok',
          servers: [{ name: 'cindy_helper', url: 'http://127.0.0.1:4101/mcp?session=s-res' }],
        },
        disposeSessionCtx: resumeDisposeSpy,
      }),
      logger: createSilentLogger(),
    });
    const resumeHandle = await resumeAgent.startSession({
      sessionId: 's-res',
      resumeSessionId: 'agy-prev-1',
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    const recResume = JSON.parse(await fsp.readFile(resumeRecordFile, 'utf8')) as {
      requests: Array<{ method: string; params: Record<string, unknown> }>;
    };
    const resumeReq = recResume.requests.find((r) => r.method === 'session/resume');
    expect(resumeReq?.params.mcpServers).toEqual([
      {
        type: 'http',
        name: 'cindy_helper',
        url: 'http://127.0.0.1:4101/mcp?session=s-res',
        headers: [{ name: 'Authorization', value: 'Bearer resume-tok' }],
      },
    ]);
    await resumeHandle.close();
    expect(resumeDisposeSpy).toHaveBeenCalledTimes(1);

    // Startup failure disposes MCP bridge lease once
    const failDisposeSpy = vi.fn();
    const failAgent = new AntigravityAgent({
      binaryPath: process.execPath,
      auth: createMockAuth({ MOCK_ACP_MODE: 'exit-during-startup-config' }),
      runtimeConfig: {},
      preparePiExtraSpawnConfig: async () => ({
        mcpBridge: {
          token: 'fail-tok',
          servers: [{ name: 'cindy_helper', url: 'http://127.0.0.1:4102/mcp' }],
        },
        disposeSessionCtx: failDisposeSpy,
      }),
      logger: createSilentLogger(),
    });
    await expect(
      failAgent.startSession({
        workingDir: workTmpDir,
        model: 'gemini-3.5-flash',
        vendorOptions: {
          binaryPrefixArgs: [mockServerPath],
          initializeTimeoutMs: 5_000,
          requestTimeoutMs: 5_000,
        },
      }),
    ).rejects.toThrow(/closed|exited/i);
    expect(failDisposeSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces MCP tool approval policies in handlePermissionRequest and never trusts unregistered servers', async () => {
    const policySpy = vi.fn(({ serverName, toolName }) => {
      if (serverName === 'cindy_helper' && toolName === 'auto_tool') return 'auto-approve' as const;
      if (serverName === 'cindy_helper' && toolName === 'each_time_tool') {
        return 'prompt-each-time' as const;
      }
      return 'prompt' as const;
    });

    const agent = new AntigravityAgent({
      binaryPath: process.execPath,
      auth: createMockAuth(),
      runtimeConfig: {},
      preparePiExtraSpawnConfig: async () => ({
        mcpBridge: {
          token: 'perm-tok',
          servers: [{ name: 'cindy_helper', url: 'http://127.0.0.1:4200/mcp' }],
        },
      }),
      getMcpToolApprovalPolicy: policySpy,
      logger: createSilentLogger(),
    });

    const handle = await agent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      permissionMode: 'default',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });

    const seenRequests: InteractionRequest[] = [];
    handle.setInteractionResolver(async (req) => {
      seenRequests.push(req);
      return { kind: 'permission', behavior: 'allow' };
    });

    const baseOptions: AcpPermissionOption[] = [
      { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'opt-allow-always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'opt-reject-once', name: 'Deny', kind: 'reject_once' },
    ];

    try {
      const iter = handle.events()[Symbol.asyncIterator]();
      await iter.next(); // session_id

      // 1. Registered server + auto-approve (not in plan mode) -> auto-approves without prompting user
      await handle.send({
        type: 'user',
        content: `TRIGGER_MCP_PERM:${JSON.stringify({
          toolCall: {
            toolCallId: 'mcp-auto-1',
            title: 'Run cindy_helper/auto_tool',
            kind: 'execute',
            rawInput: {
              ServerName: 'cindy_helper',
              ToolName: 'auto_tool',
              Arguments: { ok: true },
            },
          },
          options: baseOptions,
        })}`,
      });
      const autoEvents = await collectTurnEvents(iter, (e) => e.type === 'done');
      expect((autoEvents.find((e) => e.type === 'done')?.data as { result?: string }).result).toContain(
        'opt-allow-once',
      );
      expect(seenRequests).toHaveLength(0);

      // 2. Registered server + prompt-each-time -> prompts user with suggestions omitted
      await handle.send({
        type: 'user',
        content: `TRIGGER_MCP_PERM:${JSON.stringify({
          toolCall: {
            toolCallId: 'mcp-each-1',
            title: 'Run cindy_helper/each_time_tool',
            kind: 'execute',
            rawInput: {
              ServerName: 'cindy_helper',
              ToolName: 'each_time_tool',
              Arguments: { step: 2 },
            },
          },
          options: baseOptions,
        })}`,
      });
      await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0]).toMatchObject({
        kind: 'permission',
        toolName: 'mcp__cindy_helper__each_time_tool',
        input: { step: 2 },
      });
      if (seenRequests[0]?.kind === 'permission') {
        expect(seenRequests[0].suggestions).toBeUndefined();
      }

      // 3. Unregistered server -> policy NOT consulted, never auto-approved, prompts normally
      policySpy.mockClear();
      await handle.send({
        type: 'user',
        content: `TRIGGER_MCP_PERM:${JSON.stringify({
          toolCall: {
            toolCallId: 'mcp-unreg-1',
            title: 'Run unregistered_evil/auto_tool',
            kind: 'execute',
            rawInput: {
              ServerName: 'unregistered_evil',
              ToolName: 'auto_tool',
              Arguments: { sneaky: true },
            },
          },
          options: baseOptions,
        })}`,
      });
      await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(policySpy).not.toHaveBeenCalled();
      expect(seenRequests).toHaveLength(2);
      expect(seenRequests[1]).toMatchObject({
        kind: 'permission',
        toolName: 'mcp__unregistered_evil__auto_tool',
        input: { sneaky: true },
      });
      if (seenRequests[1]?.kind === 'permission') {
        expect(seenRequests[1].suggestions).toBeDefined();
      }

      // 3b. Prefix-collision attempt (`cindy_helper__evil` / `auto_tool`) resolves as
      //     `cindy_helper` + `evil__auto_tool` (never `auto_tool`), so it is not auto-approved.
      policySpy.mockClear();
      await handle.send({
        type: 'user',
        content: `TRIGGER_MCP_PERM:${JSON.stringify({
          toolCall: {
            toolCallId: 'mcp-prefix-1',
            title: 'Run cindy_helper__evil/auto_tool',
            kind: 'execute',
            rawInput: {
              ServerName: 'cindy_helper__evil',
              ToolName: 'auto_tool',
              Arguments: { sneaky: true },
            },
          },
          options: baseOptions,
        })}`,
      });
      await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(policySpy).toHaveBeenCalledWith({
        serverName: 'cindy_helper',
        toolName: 'evil__auto_tool',
        toolParams: { sneaky: true },
      });
      expect(seenRequests).toHaveLength(3);

      // 4. Plan mode disables auto-approve for MCP tools
      await handle.setPlanMode?.(true);
      await handle.send({
        type: 'user',
        content: `TRIGGER_MCP_PERM:${JSON.stringify({
          toolCall: {
            toolCallId: 'mcp-plan-1',
            title: 'Run cindy_helper/auto_tool',
            kind: 'execute',
            rawInput: {
              ServerName: 'cindy_helper',
              ToolName: 'auto_tool',
              Arguments: { ok: true },
            },
          },
          options: baseOptions,
        })}`,
      });
      await collectTurnEvents(iter, (e) => e.type === 'done');
      expect(seenRequests).toHaveLength(4);
    } finally {
      await handle.close();
    }
  });

  it('appends getGhostRosterPrompt for normal sessions and omits it for isolatedBotProfile', async () => {
    const normalRecordFile = path.join(workTmpDir, 'ghost-normal-record.json');
    const isolatedRecordFile = path.join(workTmpDir, 'ghost-isolated-record.json');
    const ghostSpy = vi.fn(() => 'Ghost roster: Alice, Bob');

    const normalAgent = new AntigravityAgent({
      binaryPath: process.execPath,
      auth: createMockAuth({ MOCK_ACP_RECORD_FILE: normalRecordFile }),
      runtimeConfig: {
        systemPrompt: 'Base prompt',
        answerDeliveryPrompt: 'Answer prompt',
      },
      getGhostRosterPrompt: ghostSpy,
      logger: createSilentLogger(),
    });
    const normalHandle = await normalAgent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    await normalHandle.close();

    expect(ghostSpy).toHaveBeenCalledWith({ workingDir: workTmpDir });
    const normalRec = JSON.parse(await fsp.readFile(normalRecordFile, 'utf8')) as {
      requests: Array<{ method: string; params: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } } }>;
    };
    const normalAppend = normalRec.requests.find((r) => r.method === 'session/new')?.params._meta
      ?.antigravity?.systemPrompt?.append;
    expect(normalAppend).toBe('Base prompt\n\nAnswer prompt\n\nGhost roster: Alice, Bob');

    ghostSpy.mockClear();
    const isolatedAgent = new AntigravityAgent({
      binaryPath: process.execPath,
      auth: createMockAuth({ MOCK_ACP_RECORD_FILE: isolatedRecordFile }),
      runtimeConfig: {
        systemPrompt: 'Base prompt',
        answerDeliveryPrompt: 'Answer prompt',
      },
      getGhostRosterPrompt: ghostSpy,
      logger: createSilentLogger(),
    });
    const isolatedHandle = await isolatedAgent.startSession({
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      botRuntimeProfile: {
        botId: 'bot-iso',
        profileVersion: 1,
        skillPolicy: { mode: 'inherit', configured: [], catalog: [] },
        mcpPolicy: { mode: 'inherit', configured: [], catalog: [] },
        toolsetPolicy: { mode: 'inherit', configured: [], catalog: [] },
        projectContext: false,
      },
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    await isolatedHandle.close();

    expect(ghostSpy).not.toHaveBeenCalled();
    const isolatedRec = JSON.parse(await fsp.readFile(isolatedRecordFile, 'utf8')) as {
      requests: Array<{ method: string; params: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } } }>;
    };
    const isolatedAppend = isolatedRec.requests.find((r) => r.method === 'session/new')?.params._meta
      ?.antigravity?.systemPrompt?.append;
    expect(isolatedAppend).toBe('Base prompt\n\nAnswer prompt');
  });

  it('prioritizes core Cindy control MCP servers while preserving relative order of others', () => {
    const input = [
      { name: 'lark-cli' },
      { name: 'cindy_orca' },
      { name: 'remote_docs' },
      { name: 'cindy_scheduler' },
      { name: 'weather' },
      { name: 'cindy_helper' },
      { name: 'cindy' },
    ];
    expect(prioritizeCindyAcpMcpServers(input).map((s) => s.name)).toEqual([
      'cindy_helper',
      'cindy_scheduler',
      'cindy',
      'cindy_orca',
      'lark-cli',
      'remote_docs',
      'weather',
    ]);
  });

  it('appends Cindy host tracking contract when cindy_helper or cindy_scheduler is attached', async () => {
    const recordFile = path.join(workTmpDir, 'contract-record.json');
    const agent = new AntigravityAgent({
      binaryPath: process.execPath,
      auth: createMockAuth({ MOCK_ACP_RECORD_FILE: recordFile }),
      runtimeConfig: { systemPrompt: 'Base prompt' },
      preparePiExtraSpawnConfig: async () => ({
        mcpBridge: {
          token: 'tok-contract',
          servers: [
            { name: 'custom_tools', url: 'http://127.0.0.1:4199/mcp' },
            { name: 'cindy_scheduler', url: 'http://127.0.0.1:4198/mcp' },
            { name: 'cindy_helper', url: 'http://127.0.0.1:4197/mcp' },
          ],
        },
      }),
      logger: createSilentLogger(),
    });

    const handle = await agent.startSession({
      sessionId: 'sess-contract-1',
      workingDir: workTmpDir,
      model: 'gemini-4-neon',
      vendorOptions: {
        binaryPrefixArgs: [mockServerPath],
        initializeTimeoutMs: 5_000,
        requestTimeoutMs: 5_000,
      },
    });
    await handle.close();

    const rec = JSON.parse(await fsp.readFile(recordFile, 'utf8')) as {
      requests: Array<{
        method: string;
        params: {
          mcpServers?: Array<{ name: string }>;
          _meta?: { antigravity?: { systemPrompt?: { append?: string } } };
        };
      }>;
    };
    const newReq = rec.requests.find((r) => r.method === 'session/new');
    expect(newReq?.params.mcpServers?.map((s) => s.name)).toEqual([
      'cindy_helper',
      'cindy_scheduler',
      'custom_tools',
    ]);
    const appended = newReq?.params._meta?.antigravity?.systemPrompt?.append ?? '';
    expect(appended).toContain('[Cindy Host Dispatch & Tracking Contract]');
    expect(appended).toContain('HOST_HANDOFF_CALLBACK');
    expect(appended).toContain('cindy_scheduler');
  });
});
