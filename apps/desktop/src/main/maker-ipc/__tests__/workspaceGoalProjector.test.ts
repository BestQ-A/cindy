import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  projectWorkspaceTaskGoals,
  type BotDirectoryEntry,
} from '../workspaceGoalProjector';

describe('workspaceGoalProjector', () => {
  let tmpRoot = '';
  let botsDir = '';

  const bots: BotDirectoryEntry[] = [
    { id: 'import_ba00', displayName: '万界｜制作人（M01）', canonicalSessionId: 'sess-m01', status: 'active' },
    { id: 'import_a05', displayName: '万界｜UI / 特效（A05）', canonicalSessionId: 'sess-a05', status: 'active' },
    { id: 'import_p02', displayName: '万界｜渲染（P02）', canonicalSessionId: 'sess-p02', status: 'active' },
    { id: 'import_hb01', displayName: '万界｜工程效能（HB01）', canonicalSessionId: 'sess-hb01', status: 'active' },
    { id: 'import_a12', displayName: '万界｜画面验收（A12）', canonicalSessionId: 'sess-a12', status: 'active' },
    { id: 'import_q01', displayName: '万界｜QA 组长（Q01）', canonicalSessionId: 'sess-q01', status: 'active' },
    { id: 'import_hb04', displayName: '万界｜小游戏适配（HB04）', canonicalSessionId: 'sess-hb04', status: 'active' },
  ];

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ws-goals-'));
    botsDir = path.join(tmpRoot, 'bots');
    fs.mkdirSync(path.join(botsDir, 'import_ba00', 'workspace', 'tasks'), { recursive: true });
  });

  afterEach(() => {
    if (tmpRoot) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('projects Wave-format work orders with final-delivery-receipt PASS as completed goals', () => {
    const taskDir = path.join(botsDir, 'import_ba00', 'workspace', 'tasks', 'm07-demo');
    fs.mkdirSync(path.join(taskDir, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(taskDir, 'screenshots'), { recursive: true });

    fs.writeFileSync(
      path.join(taskDir, 'work-order.md'),
      [
        '# M0.7 执行工单：时间胶囊经济（2026-11-30）',
        '- **目标**：验证三波次流水线自动投影',
        '- **代码仓**：E:/repo/wanjie-live',
        '## 波次推进计划',
        '### Wave 1：并行定标',
        '1. **`A05`**：定标双入口坐标',
        '### Wave 2：工程实现',
        '1. **`P02`**：渲染落地',
        '2. **`HB01`**：全量单测与 5 平台出图',
        '### Wave 3A & 3B：独立双门禁与发版',
        '1. **`A12`** 与 **`Q01`** 并行独立复核',
        '2. 双 PASS 后由 **`HB04`** 出体验版 `1.0.202611302`',
      ].join('\n'),
      'utf-8',
    );
    fs.writeFileSync(path.join(taskDir, 'prompts', 'hb01-wave2.txt'), 'run', 'utf-8');
    fs.writeFileSync(path.join(taskDir, 'screenshots', '01-hub.png'), 'png', 'utf-8');
    fs.writeFileSync(path.join(taskDir, 'm07-preview-qr.html'), '<html></html>', 'utf-8');
    fs.writeFileSync(
      path.join(taskDir, 'final-delivery-receipt.md'),
      'verdict: PASS\n\n# 最终交付\n- 体验版 1.0.202611302 全链路完成。',
      'utf-8',
    );

    const goals = projectWorkspaceTaskGoals({ botsRootDir: botsDir, bots, nowMs: 1_700_000_000_000 });
    expect(goals).toHaveLength(1);
    const g = goals[0];
    expect(g.id).toBe('ws:m07-demo');
    expect(g.source).toBe('workspace_tasks');
    expect(g.status).toBe('completed');
    expect(g.pmRole).toBe('M01');
    expect(g.pmSessionId).toBe('sess-m01');
    expect(g.projectPath).toBe('E:/repo/wanjie-live');
    expect(g.previewPaths?.length).toBe(1);

    // Parallel A12 and Q01 split cleanly; HB04 split into subsequent wave
    const a12 = g.items.find((i) => i.ownerRole === 'A12');
    const q01 = g.items.find((i) => i.ownerRole === 'Q01');
    const hb04 = g.items.find((i) => i.ownerRole === 'HB04');
    expect(a12?.wave).toBe(2);
    expect(q01?.wave).toBe(2);
    expect(hb04?.wave).toBe(3);
    expect(g.items.every((i) => i.status === 'completed')).toBe(true);
  });

  it('keeps downstream Step-format items pending even when all prompts/*.txt are pre-generated', () => {
    const taskDir = path.join(botsDir, 'import_ba00', 'workspace', 'tasks', 'm08-step-demo');
    fs.mkdirSync(path.join(taskDir, 'prompts'), { recursive: true });

    fs.writeFileSync(
      path.join(taskDir, 'work-order.md'),
      [
        '# M0.8 界面美学重构工单',
        '## 执行路线（A05 → P02 → HB01 → A12+Q01 → HB04）',
        '1. **Step 1 — `A05 UI/特效`**：快速定标坐标与色板',
        '2. **Step 2 — `P02 渲染`**：实装美化与居中面板',
        '3. **Step 3 — `HB01 工程效能`**：出图与单测',
        '4. **Step 4 — `A12` + `Q01` 双签 PASS**',
        '5. **Step 5 — `HB04`**：发布体验版',
      ].join('\n'),
      'utf-8',
    );
    // All prompts pre-written upfront
    for (const f of ['a05-m08.txt', 'p02-m08.txt', 'hb01-m08.txt', 'a12-m08.txt', 'q01-m08.txt', 'hb04-m08.txt']) {
      fs.writeFileSync(path.join(taskDir, 'prompts', f), 'prompt', 'utf-8');
    }

    const goals = projectWorkspaceTaskGoals({ botsRootDir: botsDir, bots, nowMs: 1_700_000_000_000 });
    expect(goals).toHaveLength(1);
    const g = goals[0];
    expect(g.status).toBe('active');

    const step1 = g.items.find((i) => i.ownerRole === 'A05');
    const step2 = g.items.find((i) => i.ownerRole === 'P02');
    const step4A = g.items.find((i) => i.ownerRole === 'A12');
    const step4Q = g.items.find((i) => i.ownerRole === 'Q01');
    expect(step1?.status).toBe('in_progress');
    expect(step2?.status).toBe('pending');
    expect(step4A?.status).toBe('pending');
    expect(step4Q?.status).toBe('pending');
    expect(step2?.blockedBy).toEqual([step1!.id]);
  });

  it('marks items with verdict FAIL receipts as blocked with blockerReason', () => {
    const taskDir = path.join(botsDir, 'import_ba00', 'workspace', 'tasks', 'm08-fail-demo');
    fs.mkdirSync(path.join(taskDir, 'prompts'), { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, 'work-order.md'),
      [
        '# M0.8 门禁返工工单',
        '## 执行路线',
        '1. **Step 1 — `A05`**：视觉定标',
        '2. **Step 2 — `Q01`**：独立测试复核',
      ].join('\n'),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(taskDir, 'a05-spec.md'),
      '# 视觉规格\n- 协调完毕并产出全部坐标参数表。',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(taskDir, 'q01-qa-receipt.md'),
      'verdict: FAIL\n\n# 独立复核结论\n结论：暂停面板左栏文本仍被截断，需返工。',
      'utf-8',
    );

    const goals = projectWorkspaceTaskGoals({ botsRootDir: botsDir, bots });
    expect(goals).toHaveLength(1);
    const a05 = goals[0].items.find((i) => i.ownerRole === 'A05');
    const q01 = goals[0].items.find((i) => i.ownerRole === 'Q01');
    expect(a05?.status).toBe('completed');
    expect(q01?.status).toBe('blocked');
    expect(q01?.reviewVerdict).toBe('FAIL');
    expect(q01?.blockerReason).toContain('截断');
  });
});
