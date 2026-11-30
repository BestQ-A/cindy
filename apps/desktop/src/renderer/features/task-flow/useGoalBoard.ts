import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  computeGoalNextActions,
  createEmptyGoalBoardConfig,
  type GoalBoardConfigV1,
  type GoalItemTransitionInput,
  type GoalNextActionsSummary,
  type GoalRecord,
  type GoalStatus,
} from '../../../shared/goalBoard';

export interface UseGoalBoardResult {
  config: GoalBoardConfigV1;
  activeGoal: GoalRecord | null;
  nextActions: GoalNextActionsSummary | null;
  loading: boolean;
  error: string | null;
  selectedGoalId: string | null;
  selectGoalId: (goalId: string) => void;
  refreshGoalBoard: () => Promise<void>;
  transitionItem: (
    input: { goalId: string } & GoalItemTransitionInput,
  ) => Promise<{ ok: boolean; message?: string }>;
  setGoalStatus: (
    goal: GoalRecord,
    status: GoalStatus,
  ) => Promise<{ ok: boolean; message?: string }>;
}

export function useGoalBoard(): UseGoalBoardResult {
  const [config, setConfig] = useState<GoalBoardConfigV1>(() => createEmptyGoalBoardConfig());
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchBoard = useCallback(async (silent = false) => {
    const getApi = window.electronAPI?.localDb?.goalBoard?.get;
    if (typeof getApi !== 'function') {
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    try {
      const snapshot = await getApi();
      if (snapshot?.config) {
        setConfig(snapshot.config);
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchBoard(false);
  }, [fetchBoard]);

  useEffect(() => {
    const onChanged = window.electronAPI?.localDb?.goalBoard?.onChanged;
    if (typeof onChanged !== 'function') return;
    return onChanged((snapshot) => {
      if (snapshot?.config) {
        setConfig(snapshot.config);
        setError(null);
      }
    });
  }, []);

  // Refresh projected workspace goals every 10s while visible
  useEffect(() => {
    if (typeof window.electronAPI?.localDb?.goalBoard?.get !== 'function') return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void fetchBoard(true);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [fetchBoard]);

  const activeGoal = useMemo(() => {
    if (config.goals.length === 0) return null;
    if (selectedGoalId) {
      const matched = config.goals.find((g) => g.id === selectedGoalId);
      if (matched) return matched;
    }
    return config.goals.find((g) => g.status === 'active') ?? config.goals[0] ?? null;
  }, [config.goals, selectedGoalId]);

  const nextActions = useMemo(
    () => (activeGoal ? computeGoalNextActions(activeGoal) : null),
    [activeGoal],
  );

  const refreshGoalBoard = useCallback(async () => {
    await fetchBoard(false);
  }, [fetchBoard]);

  const transitionItem = useCallback(
    async (input: { goalId: string } & GoalItemTransitionInput): Promise<{ ok: boolean; message?: string }> => {
      const api = window.electronAPI?.localDb?.goalBoard?.transitionItem;
      if (typeof api !== 'function') {
        return { ok: false, message: 'Goal board IPC unavailable' };
      }
      try {
        const res = await api(input);
        if (res.ok) {
          setConfig(res.config);
          setError(null);
          return { ok: true };
        }
        setError(res.message);
        return { ok: false, message: res.message };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        return { ok: false, message: msg };
      }
    },
    [],
  );

  const setGoalStatus = useCallback(
    async (goal: GoalRecord, status: GoalStatus): Promise<{ ok: boolean; message?: string }> => {
      if (goal.source === 'workspace_tasks') {
        return { ok: false, message: '自动投影工单按真实交付文件自动归档，无需手工改写状态' };
      }
      const upsertApi = window.electronAPI?.localDb?.goalBoard?.upsert;
      if (typeof upsertApi !== 'function') {
        return { ok: false, message: 'Goal board upsert IPC unavailable' };
      }
      try {
        await upsertApi({
          id: goal.id,
          title: goal.title,
          objective: goal.objective,
          ...(goal.projectPath ? { projectPath: goal.projectPath } : {}),
          ...(goal.pmRole ? { pmRole: goal.pmRole } : {}),
          ...(goal.pmBotId ? { pmBotId: goal.pmBotId } : {}),
          ...(goal.pmSessionId ? { pmSessionId: goal.pmSessionId } : {}),
          status,
          exitCriteria: goal.exitCriteria,
        });
        await fetchBoard(true);
        return { ok: true };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        return { ok: false, message: msg };
      }
    },
    [fetchBoard],
  );

  return {
    config,
    activeGoal,
    nextActions,
    loading,
    error,
    selectedGoalId,
    selectGoalId: setSelectedGoalId,
    refreshGoalBoard,
    transitionItem,
    setGoalStatus,
  };
}
