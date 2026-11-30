import fs from 'node:fs';
import path from 'node:path';

import {
  recomputeGoalGraph,
  sanitizeGoalSummaryText,
  type GoalRecord,
  type GoalStatus,
  type GoalWorkItem,
  type GoalWorkItemStatus,
} from '../../shared/goalBoard.js';

export interface BotDirectoryEntry {
  id: string;
  displayName: string;
  canonicalSessionId?: string | null;
  status?: string;
}

export interface ProjectWorkspaceGoalsOptions {
  botsRootDir: string;
  bots?: readonly BotDirectoryEntry[];
  nowMs?: number;
  maxGoals?: number;
}

interface RoleBinding {
  code: string;
  roleLabel: string;
  botId?: string;
  sessionId?: string;
}

interface ParsedStageEntry {
  waveIndex: number;
  stageLabel: string;
  roles: string[];
  title: string;
  acceptanceCriteria?: string;
  reviewerRoles: string[];
}

interface TaskFileInventory {
  rootMarkdownFiles: Array<{ name: string; fullPath: string; mtimeMs: number }>;
  promptFiles: Array<{ name: string; fullPath: string; mtimeMs: number }>;
  screenshotFiles: Array<{ name: string; fullPath: string; mtimeMs: number }>;
  previewFiles: Array<{ name: string; fullPath: string; mtimeMs: number }>;
  latestMtimeMs: number;
  oldestMtimeMs: number;
}

const KNOWN_ROLE_TOKEN_RE =
  /(?<![A-Za-z0-9_])(P04_CORE|P06_TOPO|SECRETARY|CINDY|HB\d{2}|AU\d{2}|BD\d{2}|DA\d{2}|FN\d{2}|LG\d{2}|MR\d{2}|OP\d{2}|H0\d|M01|[DAPQ]0\d|[DAPQM]1\d)(?![A-Za-z0-9_])/gi;

const REVIEWER_ONLY_ROLES = new Set(['A12', 'Q01']);

function normalizeRoleCode(raw: string): string {
  const upper = raw.trim().toUpperCase();
  if (upper === 'P04') return 'P04_CORE';
  if (upper === 'P06') return 'P06_TOPO';
  return upper;
}

function extractRoleCodeFromDisplayName(displayName: string, botId: string): string | null {
  if (botId === 'cindy-default' || /^cindy\b/i.test(displayName.trim())) {
    return 'CINDY';
  }
  const parenMatch = displayName.match(/[（(]([A-Za-z0-9_]+)[）)]/);
  if (parenMatch?.[1]) {
    return normalizeRoleCode(parenMatch[1]);
  }
  const tokenMatch = displayName.match(KNOWN_ROLE_TOKEN_RE);
  return tokenMatch?.[0] ? normalizeRoleCode(tokenMatch[0]) : null;
}

function buildRoleIndex(bots: readonly BotDirectoryEntry[]): Map<string, RoleBinding> {
  const map = new Map<string, RoleBinding>();
  for (const bot of bots) {
    if (bot.status === 'archived' || bot.status === 'deleting') continue;
    const code = extractRoleCodeFromDisplayName(bot.displayName, bot.id);
    if (!code) continue;
    const binding: RoleBinding = {
      code,
      roleLabel: code === 'CINDY' ? 'Cindy' : code,
      botId: bot.id,
      ...(bot.canonicalSessionId ? { sessionId: bot.canonicalSessionId } : {}),
    };
    map.set(code, binding);
    if (code === 'P04_CORE' && !map.has('P04')) map.set('P04', binding);
    if (code === 'P06_TOPO' && !map.has('P06')) map.set('P06', binding);
  }
  return map;
}

function safeReaddir(dirPath: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function safeStatMtimeMs(filePath: string, fallback: number): number {
  try {
    return fs.statSync(filePath).mtimeMs || fallback;
  } catch {
    return fallback;
  }
}

function safeReadUtf8Slice(filePath: string, maxBytes = 16_384): string {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, bytesRead).toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function toForwardSlash(p: string): string {
  return p.replace(/\\/g, '/');
}

function collectTaskFileInventory(taskDir: string, nowMs: number): TaskFileInventory {
  const rootEntries = safeReaddir(taskDir);
  const rootMarkdownFiles: TaskFileInventory['rootMarkdownFiles'] = [];
  const previewFiles: TaskFileInventory['previewFiles'] = [];
  let latestMtimeMs = safeStatMtimeMs(taskDir, nowMs);
  let oldestMtimeMs = latestMtimeMs;

  const trackMtime = (ms: number) => {
    if (ms > latestMtimeMs) latestMtimeMs = ms;
    if (ms > 0 && ms < oldestMtimeMs) oldestMtimeMs = ms;
  };

  for (const entry of rootEntries) {
    if (!entry.isFile()) continue;
    const fullPath = toForwardSlash(path.join(taskDir, entry.name));
    const mtimeMs = safeStatMtimeMs(fullPath, latestMtimeMs);
    trackMtime(mtimeMs);
    const lower = entry.name.toLowerCase();
    if (lower.endsWith('.md')) {
      rootMarkdownFiles.push({ name: entry.name, fullPath, mtimeMs });
    }
    if (
      (lower.endsWith('.html') && lower.includes('preview')) ||
      (lower.endsWith('.png') && lower.includes('preview-qr'))
    ) {
      previewFiles.push({ name: entry.name, fullPath, mtimeMs });
    }
  }

  const promptFiles: TaskFileInventory['promptFiles'] = [];
  const promptsDir = path.join(taskDir, 'prompts');
  for (const entry of safeReaddir(promptsDir)) {
    if (!entry.isFile()) continue;
    const fullPath = toForwardSlash(path.join(promptsDir, entry.name));
    const mtimeMs = safeStatMtimeMs(fullPath, latestMtimeMs);
    trackMtime(mtimeMs);
    promptFiles.push({ name: entry.name, fullPath, mtimeMs });
  }

  const screenshotFiles: TaskFileInventory['screenshotFiles'] = [];
  const screenshotsDir = path.join(taskDir, 'screenshots');
  for (const entry of safeReaddir(screenshotsDir)) {
    if (!entry.isFile()) continue;
    if (!/\.(png|jpe?g|webp)$/i.test(entry.name)) continue;
    const fullPath = toForwardSlash(path.join(screenshotsDir, entry.name));
    const mtimeMs = safeStatMtimeMs(fullPath, latestMtimeMs);
    trackMtime(mtimeMs);
    screenshotFiles.push({ name: entry.name, fullPath, mtimeMs });
  }

  return {
    rootMarkdownFiles,
    promptFiles,
    screenshotFiles,
    previewFiles,
    latestMtimeMs,
    oldestMtimeMs,
  };
}

function stripMarkdownDecorators(raw: string): string {
  return raw
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]*)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractRoleCodesInText(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const matches = text.matchAll(KNOWN_ROLE_TOKEN_RE);
  for (const match of matches) {
    const code = normalizeRoleCode(match[1]);
    if (!seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

function roleFilePrefixes(roleCode: string): string[] {
  const lower = roleCode.toLowerCase();
  if (lower === 'p04_core') return ['p04-', 'p04_core-', 'p04_'];
  if (lower === 'p06_topo') return ['p06-', 'p06_topo-', 'p06_'];
  return [`${lower}-`, `${lower}_`];
}

function matchesRoleFile(fileName: string, roleCode: string): boolean {
  const lower = fileName.toLowerCase();
  return roleFilePrefixes(roleCode).some((prefix) => lower.startsWith(prefix));
}

function parseMarkdownReceiptSummary(filePath: string): {
  verdict: 'PASS' | 'FAIL' | null;
  summary: string | undefined;
} {
  const text = safeReadUtf8Slice(filePath, 6144);
  if (!text) return { verdict: null, summary: undefined };

  let verdict: 'PASS' | 'FAIL' | null = null;
  const verdictMatch = text.match(/\bverdict\s*[:：]\s*(PASS|FAIL)\b/i);
  if (verdictMatch?.[1]) {
    verdict = verdictMatch[1].toUpperCase() === 'PASS' ? 'PASS' : 'FAIL';
  }

  const lines = text.split(/\r?\n/);
  const candidates: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === '---') continue;
    if (/^verdict\s*[:：]/i.test(line)) continue;
    if (line.startsWith('#')) {
      const heading = stripMarkdownDecorators(line.replace(/^#+\s*/, ''));
      if (heading && !/^(结论|一、|二、|三、)/.test(heading)) {
        candidates.push(heading);
      }
      continue;
    }
    const clean = stripMarkdownDecorators(line.replace(/^[-*]\s*/, ''));
    if (!clean) continue;
    if (/^(最终结论|结论|关键交付与裁定|硬判|摘要)[:：]/.test(clean)) {
      candidates.unshift(clean);
      break;
    }
    if (clean.length >= 12) {
      candidates.push(clean);
      if (candidates.length >= 3) break;
    }
  }

  const best = candidates[0];
  return {
    verdict,
    summary: sanitizeGoalSummaryText(best, 200),
  };
}

function parseWorkOrderStages(markdown: string): {
  title?: string;
  objective?: string;
  projectPath?: string;
  exitCriteria: string[];
  stages: ParsedStageEntry[];
} {
  const lines = markdown.split(/\r?\n/);
  let title: string | undefined;
  let objective: string | undefined;
  let projectPath: string | undefined;
  const exitCriteria: string[] = [];
  const stages: ParsedStageEntry[] = [];

  let currentWaveIdx = -1;
  let currentStageLabel = '';
  let inExecutionSection = false;
  let seenWaveHeadings = false;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (!title && /^#\s+/.test(trimmed)) {
      title = stripMarkdownDecorators(trimmed.replace(/^#\s+/, ''));
      continue;
    }

    if (!projectPath) {
      const repoMatch = trimmed.match(/([A-Za-z]:[/\\][A-Za-z0-9_.\-/\\]+?(?:wanjie-live|wanjie-2d|cindy))/i);
      if (repoMatch?.[1] && !/tasks[/\\]/i.test(repoMatch[1])) {
        projectPath = toForwardSlash(repoMatch[1]);
      }
    }

    if (!objective && /^[-*]\s*\*\*(?:目标|授权来源|总负责执行官)\*\*/.test(trimmed)) {
      const cleaned = stripMarkdownDecorators(trimmed.replace(/^[-*]\s*/, ''));
      if (cleaned && !/[:：]\s*$/.test(cleaned)) {
        objective = sanitizeGoalSummaryText(cleaned, 240);
      }
    }

    // Track main execution sections
    const h2Match = trimmed.match(/^##\s+(.+)$/);
    if (h2Match) {
      const heading = stripMarkdownDecorators(h2Match[1]);
      if (!objective && heading.includes('执行路线')) {
        objective = sanitizeGoalSummaryText(heading, 240);
      }
      inExecutionSection = /(波次|执行路线|分工|计划|Step)/i.test(heading);
      continue;
    }

    const waveHeadingMatch = trimmed.match(/^###\s+(Wave\s+.+)$/i);
    if (waveHeadingMatch) {
      seenWaveHeadings = true;
      inExecutionSection = true;
      currentWaveIdx += 1;
      currentStageLabel = stripMarkdownDecorators(waveHeadingMatch[1]);
      continue;
    }

    if (!inExecutionSection && !seenWaveHeadings) continue;

    // Parse top-level ordered/unordered items (leading indent < 2 spaces)
    const leadingSpaces = rawLine.length - rawLine.trimStart().length;
    if (leadingSpaces >= 2) continue;

    const itemMatch = trimmed.match(/^(?:(\d+)\.|[-*])\s+(.+)$/);
    if (!itemMatch) continue;

    const body = itemMatch[2];
    const cleanBody = stripMarkdownDecorators(body);

    // Step-format or inline Wave-format work order: "Step 1 — A05（...）：..." / "Wave 1 — A05（...）：..."
    const stepMatch = cleanBody.match(/^(Step|Wave)\s*(\d+)\s*[—–\-:：]\s*(.+)$/i);
    if (stepMatch) {
      const prefixWord = stepMatch[1];
      const stepNum = Number(stepMatch[2]);
      const stepBody = stepMatch[3];
      currentWaveIdx = Math.max(currentWaveIdx + 1, stepNum - 1);
      const colonPos = stepBody.search(/[：:]/);
      const headerPart = colonPos >= 0 ? stepBody.slice(0, colonPos) : stepBody;
      const tailPart = colonPos >= 0 ? stepBody.slice(colonPos + 1).trim() : '';
      const roles = extractRoleCodesInText(headerPart);
      const cleanHeader = headerPart.replace(/[（(][^）)]+[）)]/g, '').trim();
      const stageLabel = `${prefixWord} ${stepNum} · ${sanitizeGoalSummaryText(cleanHeader || headerPart, 56) ?? ''}`;

      let effectiveDetail = tailPart;
      if (!effectiveDetail) {
        // Peek first indented child bullet under this Step if colon tail is empty
        for (let k = i + 1; k < lines.length; k += 1) {
          const nextRaw = lines[k];
          if (!nextRaw.trim()) continue;
          const nextIndent = nextRaw.length - nextRaw.trimStart().length;
          if (nextIndent < 2) break;
          const subClean = stripMarkdownDecorators(nextRaw.trim().replace(/^[-*]\s*/, ''));
          if (subClean) {
            effectiveDetail = subClean;
            break;
          }
        }
      }

      const stepTitle = sanitizeGoalSummaryText(effectiveDetail || cleanHeader || stepBody, 140) ?? stageLabel;
      if (roles.length > 0) {
        stages.push({
          waveIndex: currentWaveIdx,
          stageLabel,
          roles,
          title: stepTitle,
          reviewerRoles: [],
        });
      }
      if (exitCriteria.length < 5) {
        const summaryCriterion = sanitizeGoalSummaryText(`${roles.join('+')}：${stepTitle}`, 80);
        if (summaryCriterion) exitCriteria.push(summaryCriterion);
      }
      continue;
    }

    // Wave-format bullet item
    const waveIdxToUse = currentWaveIdx >= 0 ? currentWaveIdx : 0;
    const colonIdx = body.search(/[：:]/);
    const arrowIdx = body.indexOf('→');
    const headerSlice =
      colonIdx > 0
        ? body.slice(0, colonIdx)
        : arrowIdx > 0
          ? body.slice(0, arrowIdx)
          : body.slice(0, 80);
    const rolesInHeader = extractRoleCodesInText(stripMarkdownDecorators(headerSlice));
    if (rolesInHeader.length === 0) continue;

    // Split merged release wave (e.g., "Wave 3A & 3B": item 1 = A12 + Q01 gate, item 2 = HB04 release)
    let resolvedWaveIdx = waveIdxToUse;
    let resolvedStageLabel = currentStageLabel || `Wave ${waveIdxToUse + 1}`;
    const prevStageSameWave = stages.some(
      (s) =>
        s.waveIndex === waveIdxToUse &&
        s.roles.some((r) => REVIEWER_ONLY_ROLES.has(r)),
    );
    if (
      prevStageSameWave &&
      !rolesInHeader.every((r) => REVIEWER_ONLY_ROLES.has(r)) &&
      /(?:PASS\s*后|双\s*PASS|出码|体验版|发布)/i.test(cleanBody)
    ) {
      resolvedWaveIdx = waveIdxToUse + 1;
      currentWaveIdx = resolvedWaveIdx;
      resolvedStageLabel = `Wave ${resolvedWaveIdx + 1} · 发版出码`;
    }

    const tailText =
      colonIdx > 0
        ? cleanBody.slice(cleanBody.indexOf(':') >= 0 ? cleanBody.indexOf(':') + 1 : cleanBody.indexOf('：') + 1).trim()
        : arrowIdx > 0
          ? cleanBody.slice(cleanBody.indexOf('→') + 1).trim()
          : cleanBody;

    const itemTitle = sanitizeGoalSummaryText(tailText || cleanBody, 140) ?? cleanBody;
    stages.push({
      waveIndex: resolvedWaveIdx,
      stageLabel: resolvedStageLabel,
      roles: rolesInHeader,
      title: itemTitle,
      reviewerRoles: rolesInHeader.filter((r) => REVIEWER_ONLY_ROLES.has(r)),
    });
    if (exitCriteria.length < 5) {
      const criterion = sanitizeGoalSummaryText(`${rolesInHeader.join('+')}：${itemTitle}`, 90);
      if (criterion) exitCriteria.push(criterion);
    }
  }

  return {
    title,
    objective,
    projectPath,
    exitCriteria,
    stages,
  };
}

function findBestRoleReceipt(
  roleCode: string,
  inventory: TaskFileInventory,
): {
  receipts: TaskFileInventory['rootMarkdownFiles'];
  latest: TaskFileInventory['rootMarkdownFiles'][number] | null;
} {
  const matched = inventory.rootMarkdownFiles
    .filter((f) => {
      const lower = f.name.toLowerCase();
      if (lower === 'work-order.md') return false;
      if (matchesRoleFile(lower, roleCode)) return true;
      if (roleCode === 'M01' && lower === 'final-delivery-receipt.md') return true;
      return false;
    })
    .sort((a, b) => {
      const aRework = /rework/i.test(a.name) ? 1 : 0;
      const bRework = /rework/i.test(b.name) ? 1 : 0;
      if (aRework !== bRework) return bRework - aRework;
      const aReceipt = /receipt/i.test(a.name) ? 1 : 0;
      const bReceipt = /receipt/i.test(b.name) ? 1 : 0;
      if (aReceipt !== bReceipt) return bReceipt - aReceipt;
      return b.mtimeMs - a.mtimeMs;
    });
  return {
    receipts: matched,
    latest: matched[0] ?? null,
  };
}

function findRolePrompts(
  roleCode: string,
  inventory: TaskFileInventory,
): TaskFileInventory['promptFiles'] {
  return inventory.promptFiles
    .filter((f) => matchesRoleFile(f.name, roleCode))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function buildGoalFromTaskDir(
  taskDir: string,
  taskSlug: string,
  pmBot: BotDirectoryEntry | null,
  roleIndex: Map<string, RoleBinding>,
  nowMs: number,
): GoalRecord | null {
  const inventory = collectTaskFileInventory(taskDir, nowMs);
  const workOrderFile = inventory.rootMarkdownFiles.find((f) => f.name.toLowerCase() === 'work-order.md');
  if (!workOrderFile && inventory.promptFiles.length === 0 && inventory.rootMarkdownFiles.length === 0) {
    return null;
  }

  const workOrderMd = workOrderFile ? safeReadUtf8Slice(workOrderFile.fullPath, 32_768) : '';
  const parsed = workOrderMd ? parseWorkOrderStages(workOrderMd) : { exitCriteria: [], stages: [] };

  const finalReceiptFile = inventory.rootMarkdownFiles.find(
    (f) => f.name.toLowerCase() === 'final-delivery-receipt.md',
  );
  const finalReceiptMeta = finalReceiptFile ? parseMarkdownReceiptSummary(finalReceiptFile.fullPath) : null;
  const isGoalCompleted = Boolean(finalReceiptFile && finalReceiptMeta?.verdict !== 'FAIL');

  const pmCode = pmBot ? extractRoleCodeFromDisplayName(pmBot.displayName, pmBot.id) : null;
  const pmBinding = pmCode ? roleIndex.get(pmCode) : undefined;

  // Fallback stage synthesis when work-order.md has no parsed role stages
  let stages = parsed.stages;
  if (stages.length === 0) {
    const fallbackRoles = new Set<string>();
    for (const f of [...inventory.promptFiles, ...inventory.rootMarkdownFiles]) {
      const codes = extractRoleCodesInText(f.name.replace(/[-_]/g, ' '));
      for (const c of codes) fallbackRoles.add(c);
    }
    if (fallbackRoles.size === 0 && pmCode) fallbackRoles.add(pmCode);
    stages = Array.from(fallbackRoles).map((role, idx) => ({
      waveIndex: idx,
      stageLabel: `任务交付 · ${role}`,
      roles: [role],
      title: `${role} 交付与回执`,
      reviewerRoles: [],
    }));
  }

    if (stages.length === 0) return null;

  // Filter out unknown tokens when live bot directory is supplied (avoids milestone tokens like M05..M08)
  if (roleIndex.size > 0) {
    stages = stages
      .map((s) => ({
        ...s,
        roles: s.roles.filter((r) => roleIndex.has(r)),
      }))
      .filter((s) => s.roles.length > 0);
  }
  if (stages.length === 0) return null;

  const stageLabels: Record<number, string> = {};
  const waveItemIds = new Map<number, string[]>();
  const usedIds = new Set<string>();
  const rawItems: Array<{
    waveIndex: number;
    roleCode: string;
    item: GoalWorkItem;
  }> = [];

  for (const stage of stages) {
    if (!stageLabels[stage.waveIndex]) {
      stageLabels[stage.waveIndex] = stage.stageLabel;
    }
    for (const roleCode of stage.roles) {
      const baseId = `${roleCode}-W${stage.waveIndex + 1}`;
      let itemId = baseId;
      let suffix = 2;
      while (usedIds.has(itemId)) {
        itemId = `${baseId}-${suffix++}`;
      }
      usedIds.add(itemId);

      const binding = roleIndex.get(roleCode);
      const { receipts, latest: latestReceipt } = findBestRoleReceipt(roleCode, inventory);
      const prompts = findRolePrompts(roleCode, inventory);
      const receiptMeta = latestReceipt ? parseMarkdownReceiptSummary(latestReceipt.fullPath) : null;

      let status: GoalWorkItemStatus = 'pending';
      let reviewVerdict: 'PASS' | 'FAIL' | null = null;
      let blockerReason: string | undefined;

      if (isGoalCompleted) {
        status = 'completed';
        if (receiptMeta?.verdict) reviewVerdict = receiptMeta.verdict;
      } else if (latestReceipt) {
        if (receiptMeta?.verdict === 'FAIL') {
          status = 'blocked';
          reviewVerdict = 'FAIL';
          blockerReason = receiptMeta.summary ?? '独立复核未通过，待返工';
        } else {
          status = 'completed';
          if (receiptMeta?.verdict) reviewVerdict = receiptMeta.verdict;
        }
      }

      const artifactPaths: string[] = [];
      for (const r of receipts) artifactPaths.push(r.fullPath);
      if (prompts[0]) artifactPaths.push(prompts[0].fullPath);
      if (roleCode === 'HB01' || roleCode === 'A12') {
        for (const shot of inventory.screenshotFiles.slice(0, 6)) {
          artifactPaths.push(shot.fullPath);
        }
      }
      if (roleCode === 'HB04') {
        for (const prev of inventory.previewFiles) {
          artifactPaths.push(prev.fullPath);
        }
      }

      const reviewerCode =
        !REVIEWER_ONLY_ROLES.has(roleCode) && roleCode !== 'HB04'
          ? stages.some((s) => s.roles.includes('Q01'))
            ? 'Q01'
            : undefined
          : undefined;
      const reviewerBinding = reviewerCode ? roleIndex.get(reviewerCode) : undefined;

      const evidenceSummary =
        receiptMeta?.summary ??
        (isGoalCompleted ? finalReceiptMeta?.summary : undefined);

      const liveNote = latestReceipt
        ? `已落盘 ${latestReceipt.name}`
        : prompts[0]
          ? `已生成派单 ${prompts[0].name}`
          : undefined;

      const updatedAtMs = Math.max(
        latestReceipt?.mtimeMs ?? 0,
        prompts[0]?.mtimeMs ?? 0,
        workOrderFile?.mtimeMs ?? 0,
        inventory.latestMtimeMs,
      );

      const list = waveItemIds.get(stage.waveIndex) ?? [];
      list.push(itemId);
      waveItemIds.set(stage.waveIndex, list);

      rawItems.push({
        waveIndex: stage.waveIndex,
        roleCode,
        item: {
          id: itemId,
          title:
            stage.roles.length > 1
              ? `${roleCode} · ${stage.title}`
              : stage.title,
          status,
          blockedBy: [],
          ownerRole: binding?.roleLabel ?? roleCode,
          ...(binding?.botId ? { ownerBotId: binding.botId } : {}),
          ...(binding?.sessionId ? { ownerSessionId: binding.sessionId } : {}),
          ...(reviewerBinding
            ? {
                reviewerRole: reviewerBinding.roleLabel,
                ...(reviewerBinding.botId ? { reviewerBotId: reviewerBinding.botId } : {}),
                ...(reviewerBinding.sessionId ? { reviewerSessionId: reviewerBinding.sessionId } : {}),
              }
            : {}),
          artifactPaths: Array.from(new Set(artifactPaths)),
          ...(evidenceSummary ? { evidenceSummary } : {}),
          ...(blockerReason ? { blockerReason } : {}),
          ...(reviewVerdict ? { reviewVerdict } : {}),
          wave: stage.waveIndex,
          stageLabel: stage.stageLabel,
          ...(latestReceipt ? { receiptPath: latestReceipt.fullPath } : {}),
          ...(prompts[0] ? { promptPath: prompts[0].fullPath } : {}),
          ...(liveNote ? { liveNote } : {}),
          updatedAtMs,
        },
      });
    }
  }

  // Wire sequential dependencies between wave indices so recomputeGoalGraph aligns readiness
  const sortedWaveIndices = Array.from(waveItemIds.keys()).sort((a, b) => a - b);
  const prevWaveByIndex = new Map<number, string[]>();
  for (let i = 1; i < sortedWaveIndices.length; i += 1) {
    prevWaveByIndex.set(sortedWaveIndices[i], waveItemIds.get(sortedWaveIndices[i - 1]) ?? []);
  }

  const items: GoalWorkItem[] = rawItems.map(({ waveIndex, item }) => ({
    ...item,
    blockedBy: [...(prevWaveByIndex.get(waveIndex) ?? [])],
  }));

  // Mark head wave items as in_progress if prompt already dispatched and no blocking upstream remains
  const preliminary = recomputeGoalGraph({
    id: `ws:${taskSlug}`,
    title: parsed.title || taskSlug,
    objective:
      parsed.objective ||
      finalReceiptMeta?.summary ||
      `${parsed.title || taskSlug}（来自 ${taskSlug}）`,
    source: 'workspace_tasks',
    sourceDir: toForwardSlash(taskDir),
    ...(parsed.projectPath ? { projectPath: parsed.projectPath } : {}),
    ...(pmBinding ? { pmRole: pmBinding.roleLabel, pmBotId: pmBinding.botId, pmSessionId: pmBinding.sessionId } : {}),
    status: isGoalCompleted ? 'completed' : 'active',
    exitCriteria: parsed.exitCriteria,
    stageLabels,
    ...(inventory.previewFiles.length > 0
      ? { previewPaths: inventory.previewFiles.map((p) => p.fullPath) }
      : {}),
    items,
    createdAtMs: inventory.oldestMtimeMs,
    updatedAtMs: inventory.latestMtimeMs,
  });

  if (!isGoalCompleted) {
    const promotedItems = preliminary.items.map((item) => {
      if (item.status === 'ready' && item.promptPath) {
        return { ...item, status: 'in_progress' as GoalWorkItemStatus };
      }
      return item;
    });
    const hasIncomplete = promotedItems.some((item) => item.status !== 'completed');
    const isStaleHistorical = nowMs - inventory.latestMtimeMs > 36 * 3_600_000;
    const goalStatus: GoalStatus = !hasIncomplete
      ? 'completed'
      : isStaleHistorical
        ? 'archived'
        : 'active';
    return recomputeGoalGraph({
      ...preliminary,
      status: goalStatus,
      items: promotedItems,
    });
  }

  return preliminary;
}

export function projectWorkspaceTaskGoals(opts: ProjectWorkspaceGoalsOptions): GoalRecord[] {
  const nowMs = opts.nowMs ?? Date.now();
  const maxGoals = opts.maxGoals ?? 16;
  const roleIndex = buildRoleIndex(opts.bots ?? []);
  const botById = new Map((opts.bots ?? []).map((b) => [b.id, b]));

  const botDirs = safeReaddir(opts.botsRootDir).filter((d) => d.isDirectory());
  const candidates: Array<{
    taskDir: string;
    taskSlug: string;
    pmBot: BotDirectoryEntry | null;
    mtimeMs: number;
  }> = [];

  for (const botDir of botDirs) {
    const tasksRoot = path.join(opts.botsRootDir, botDir.name, 'workspace', 'tasks');
    const taskDirs = safeReaddir(tasksRoot).filter((d) => d.isDirectory());
    if (taskDirs.length === 0) continue;
    const pmBot = botById.get(botDir.name) ?? null;
    for (const taskEntry of taskDirs) {
      const taskDir = path.join(tasksRoot, taskEntry.name);
      const workOrderPath = path.join(taskDir, 'work-order.md');
      const mtimeMs = Math.max(
        safeStatMtimeMs(taskDir, 0),
        safeStatMtimeMs(workOrderPath, 0),
      );
      candidates.push({
        taskDir,
        taskSlug: taskEntry.name,
        pmBot,
        mtimeMs,
      });
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const projected: GoalRecord[] = [];
  const seenIds = new Set<string>();

  for (const candidate of candidates) {
    if (projected.length >= maxGoals) break;
    const goal = buildGoalFromTaskDir(
      candidate.taskDir,
      candidate.taskSlug,
      candidate.pmBot,
      roleIndex,
      nowMs,
    );
    if (!goal || seenIds.has(goal.id)) continue;
    seenIds.add(goal.id);
    projected.push(goal);
  }

  return projected;
}
