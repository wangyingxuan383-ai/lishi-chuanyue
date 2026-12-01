// Quick action phrases ("常用行动", R44 D2):
// Global player-saved action phrases shown when Composer is focused.
// Tapping fills Composer without sending immediately; phrases can be added,
// reordered, deleted, or populated from current suggested choices.
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { Repo } from "../../../engine/db/repo";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";

export const QUICK_ACTIONS_SETTING = "quickActions";
export const DEFAULT_QUICK_ACTIONS: readonly string[] = ["四处看看", "打听消息", "回住处歇息"];

export function normalizeQuickActions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_QUICK_ACTIONS];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().slice(0, 80);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 24) break;
  }
  return out;
}

export function useQuickActions(repo: Repo) {
  const [phrases, setPhrases] = useState<string[]>(() => [...DEFAULT_QUICK_ACTIONS]);
  const store = useMemo(() => ({
    current: [...DEFAULT_QUICK_ACTIONS],
    loaded: false,
    loading: null as Promise<unknown> | null,
    pending: [] as Array<(current: string[]) => string[]>,
    writes: Promise.resolve(),
  }), [repo]);
  const save = useCallback((next: string[]) => {
    // Keep bridge writes in order even when several clicks share one React render.
    store.writes = store.writes.then(() => repo.setSetting(QUICK_ACTIONS_SETTING, next)).catch(() => {});
  }, [repo, store]);

  useEffect(() => {
    let live = true;
    store.loading ??= repo.getSetting<unknown>(QUICK_ACTIONS_SETTING, null).catch(() => null);
    void store.loading
      .then((saved) => {
        if (!store.loaded) {
          const pending = store.pending;
          store.current = pending.reduce((current, edit) => normalizeQuickActions(edit(current)), normalizeQuickActions(saved));
          store.pending = [];
          store.loaded = true;
          if (pending.length) save(store.current);
        }
        if (live) setPhrases(store.current);
      });
    return () => {
      live = false;
    };
  }, [repo, store, save]);

  const editPhrases = useCallback((edit: (current: string[]) => string[]): boolean => {
    const next = normalizeQuickActions(edit(store.current));
    if (next.length === store.current.length && next.every((v, i) => v === store.current[i])) return false;
    store.current = next;
    setPhrases(next);
    if (store.loaded) save(next);
    else store.pending.push(edit);
    return true;
  }, [store, save]);

  const addPhrase = useCallback(
    (raw: string): boolean => {
      const clean = raw.trim().slice(0, 80);
      if (!clean) return false;
      return editPhrases((cur) => cur.includes(clean) || cur.length >= 24 ? cur : [...cur, clean]);
    },
    [editPhrases],
  );

  const removePhrase = useCallback(
    (index: number) => {
      const phrase = store.current[index];
      if (phrase !== undefined) editPhrases((cur) => cur.filter((value) => value !== phrase));
    },
    [editPhrases, store],
  );

  const movePhrase = useCallback(
    (index: number, delta: -1 | 1) => {
      const phrase = store.current[index];
      editPhrases((cur) => {
        const source = cur.indexOf(phrase);
        const target = source + delta;
        if (source < 0 || target < 0 || target >= cur.length) return cur;
        const next = [...cur];
        const [picked] = next.splice(source, 1);
        next.splice(target, 0, picked!);
        return next;
      });
    },
    [editPhrases, store],
  );

  const resetPhrases = useCallback(() => {
    editPhrases(() => [...DEFAULT_QUICK_ACTIONS]);
  }, [editPhrases]);

  return {
    phrases,
    addPhrase,
    removePhrase,
    movePhrase,
    resetPhrases,
  };
}

export const QuickPhrasesBar = memo(function QuickPhrasesBar({
  phrases,
  currentInput,
  onSelectPhrase,
  onSaveCurrent,
  onOpenManage,
}: {
  phrases: string[];
  currentInput: string;
  onSelectPhrase: (phrase: string) => void;
  onSaveCurrent: () => void;
  onOpenManage: () => void;
}) {
  const trimmed = currentInput.trim();
  const canSaveCurrent = Boolean(trimmed && trimmed.length <= 80 && !phrases.includes(trimmed));

  return (
    <div className="quick-phrases-bar" role="group" aria-label="常用行动">
      <span className="quick-phrases-label">常用</span>
      {phrases.map((phrase) => (
        <button
          key={phrase}
          type="button"
          className="quick-phrase-chip"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => onSelectPhrase(phrase)}
        >
          {phrase}
        </button>
      ))}
      {canSaveCurrent && (
        <button
          type="button"
          className="quick-phrase-chip quick-phrase-save"
          onPointerDown={(e) => e.preventDefault()}
          onClick={onSaveCurrent}
        >
          + 存为常用
        </button>
      )}
      <button
        type="button"
        className="quick-phrase-chip quick-phrase-manage"
        aria-label="管理常用行动"
        onPointerDown={(e) => e.preventDefault()}
        onClick={onOpenManage}
      >
        管理
      </button>
    </div>
  );
});

export function QuickPhrasesSheet({
  phrases,
  suggestedChoices = [],
  onAdd,
  onRemove,
  onMove,
  onReset,
  onPickToInput,
  onClose,
}: {
  phrases: string[];
  suggestedChoices?: string[];
  onAdd: (text: string) => boolean;
  onRemove: (index: number) => void;
  onMove: (index: number, delta: -1 | 1) => void;
  onReset: () => void;
  onPickToInput?: (phrase: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState("");
  const unsavedChoices = suggestedChoices
    .map((c) => c.trim())
    .filter((c) => c && c.length <= 80 && !phrases.includes(c));

  const submitAdd = () => {
    const clean = draft.trim();
    if (!clean) return;
    onAdd(clean);
    setDraft("");
  };

  return (
    <Sheet title="常用行动" onClose={onClose}>
      <div className="stack gap-2">
        <p className="muted m-0">点一下填入输入框，不直接发送；在所有故事里通用。</p>
        <div className="row gap-1">
          <input
            className="grow"
            aria-label="新增常用行动"
            value={draft}
            maxLength={80}
            placeholder="输入一句常用行动，如：盘点行囊"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submitAdd();
              }
            }}
          />
          <button type="button" className="primary" disabled={!draft.trim()} onClick={submitAdd}>
            加入
          </button>
        </div>

        {unsavedChoices.length > 0 && (
          <div className="stack gap-1">
            <small className="muted">从本段建议选项加入：</small>
            <div className="row wrap gap-1">
              {unsavedChoices.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="quick-phrase-chip quick-phrase-save"
                  onClick={() => onAdd(c)}
                >
                  + {c.length > 20 ? `${c.slice(0, 20)}…` : c}
                </button>
              ))}
            </div>
          </div>
        )}

        {phrases.length > 0 ? (
          <div className="stack gap-1">
            {phrases.map((phrase, idx) => (
              <div key={phrase} className="quick-phrase-manage-row">
                {onPickToInput ? (
                  <button
                    type="button"
                    className="ghost grow t-left"
                    onClick={() => {
                      onClose();
                      onPickToInput(phrase);
                    }}
                  >
                    {phrase}
                  </button>
                ) : (
                  <span className="grow">{phrase}</span>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`上移：${phrase}`}
                  title="上移"
                  disabled={idx === 0}
                  onClick={() => onMove(idx, -1)}
                >
                  <Icon name="chevron-up" size={17} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`下移：${phrase}`}
                  title="下移"
                  disabled={idx === phrases.length - 1}
                  onClick={() => onMove(idx, 1)}
                >
                  <Icon name="chevron-down" size={17} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`删除：${phrase}`}
                  title="删除"
                  onClick={() => onRemove(idx)}
                >
                  <Icon name="trash" size={17} />
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted m-0">还没有常用行动，在上方添加或恢复默认。</p>
        )}

        <button type="button" className="ghost" onClick={onReset}>
          恢复默认短语
        </button>
      </div>
    </Sheet>
  );
}
