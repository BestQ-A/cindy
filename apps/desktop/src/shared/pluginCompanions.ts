import type { TeammateStatus } from '@cindy/maker-shared/teammate-status';

export type PluginCompanionInteractionKind = 'question' | 'permission' | 'plan' | 'other';

export interface PluginCompanionInteraction {
  ref: string;
  kind: PluginCompanionInteractionKind;
  title: string | null;
}

export type PluginCompanionInteractionDetail =
  | {
      ref: string;
      kind: 'question';
      questions: Array<{
        question: string;
        header: string | null;
        options: Array<{ label: string; description: string | null }>;
        multiSelect: boolean;
      }>;
    }
  | {
      ref: string;
      kind: 'permission';
      action: 'command' | 'file-read' | 'file-write' | 'browser' | 'plugin' | 'tool';
      tool: string;
      subject: string | null;
      preview: string;
      allowHere: boolean;
    }
  | {
      ref: string;
      kind: 'plan';
      plan: string;
      truncated: boolean;
      allowHere: boolean;
    }
  | { ref: string; kind: 'other'; title: string | null };

export type PluginCompanionAnswer =
  | { kind: 'question'; answers: Array<{ choices: string[]; text?: string }> }
  | { kind: 'permission'; decision: 'allow' | 'deny' }
  | { kind: 'plan'; decision: 'allow' | 'deny'; feedback?: string };

export interface PluginCompanion {
  id: string;
  name: string;
  description: string;
  home: { isSelf: boolean; online: boolean; deviceName: string | null };
  status: TeammateStatus | 'offline';
  activity: {
    phase: string;
    workingPhase: string | null;
    summary: string | null;
    startedAt: number | null;
    lastActivityAt: number | null;
  };
  interactions: PluginCompanionInteraction[];
  unread?: boolean;
  lastReplyAt: number | null;
  /** Optional folder id when organized in the owner's companion hierarchy; null/absent when ungrouped. */
  groupId?: string | null;
  /** Optional breadcrumb path segments from root folder to the companion's folder. */
  groupPath?: string[];
  /** Optional sort index inside the assigned folder (or root ungrouped order). */
  groupOrder?: number;
  /** Optional readable device/computer label aliases (kept compatible with `home.deviceName`). */
  computerName?: string | null;
  deviceLabel?: string | null;
  deviceId?: string | null;
}

/** Flat folder node in the owner's companion hierarchy returned alongside `list()`. */
export interface PluginCompanionFolder {
  id: string;
  name: string;
  parentId: string | null;
  depth: number;
  order: number;
  path: string[];
}

/** Recursive folder tree node in `PluginCompanionHierarchy`. */
export interface PluginCompanionFolderTreeNode extends PluginCompanionFolder {
  children: PluginCompanionFolderTreeNode[];
}

/** Multi-level folder hierarchy attached to `cindy.companions.list()` (optional for older hosts). */
export interface PluginCompanionHierarchy {
  folders: PluginCompanionFolder[];
  tree: PluginCompanionFolderTreeNode[];
  rootOrder: string[];
  updatedAt?: number;
}

import type { TaskFlowSnapshot } from './taskFlowGraph.js';

export type PluginCompanionTaskFlowSnapshot = TaskFlowSnapshot;

export interface PluginCompanionListResult {
  companions: PluginCompanion[];
  folders: PluginCompanionFolder[];
  hierarchy: PluginCompanionHierarchy;
  taskFlow?: TaskFlowSnapshot;
  observedAt: number;
}

export interface PluginCompanionAvatar {
  src: string | null;
  fallback: string;
}

export interface PluginCompanionReply {
  text: string;
  createdAt: number;
  truncated: boolean;
}

export interface PluginCompanionMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  truncated: boolean;
}

export interface PluginCompanionHistory {
  messages: PluginCompanionMessage[];
  more: boolean;
}
