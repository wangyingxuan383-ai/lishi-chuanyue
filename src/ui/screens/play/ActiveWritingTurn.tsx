// Isolated active-writing component (R44 C2): subscribes directly to
// `GenerationStreamStore` via `useSyncExternalStore` so 1s wait ticks and
// streamed prose deltas update ONLY `.writing-turn`, never re-rendering `Play`.
import { memo, useLayoutEffect, useSyncExternalStore, type MutableRefObject, type RefObject } from "react";
import { Icon } from "../../components/Icon";
import { waitingLine } from "../../components/StoryText";
import { WritingTurn } from "./StoryParts";
import type { GenerationStreamStore } from "./useGeneration";

const PHASE_DEFAULT_STATUS = {
  starting: "",
  thinking: "",
  writing: "",
  organizing: "正在整理记录…",
} as const;

export const ActiveWritingTurn = memo(function ActiveWritingTurn({
  store,
  place,
  hour,
  active = true,
  isPaged = false,
  autoScroll = false,
  followRef,
  scrollerRef,
  onAtBottomChange,
}: {
  store: GenerationStreamStore;
  place: string;
  hour: number;
  active?: boolean;
  isPaged?: boolean;
  autoScroll?: boolean;
  followRef?: MutableRefObject<boolean>;
  scrollerRef?: RefObject<HTMLDivElement | null>;
  onAtBottomChange?: (atBottom: boolean) => void;
}) {
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { gen, waited, slow, executionStatus } = snap;

  // Follow newly streamed prose in scroll mode without forcing `Play` to re-render.
  useLayoutEffect(() => {
    if (isPaged || !active || !gen) return;
    const el = scrollerRef?.current;
    if (!el) return;
    if (autoScroll && followRef?.current) {
      el.scrollTop = el.scrollHeight;
    }
    onAtBottomChange?.(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
  }, [isPaged, active, gen?.text, gen?.phase, autoScroll, followRef, scrollerRef, onAtBottomChange]);

  if (!gen && !executionStatus) return null;

  const statusText = gen ? (gen.detail || PHASE_DEFAULT_STATUS[gen.phase]) : "";
  return (
    <>
      {gen && (
        <WritingTurn
          gen={gen}
          statusText={statusText || ""}
          waitLine={waitingLine(place, hour)}
          waited={waited}
          slow={slow && !executionStatus}
        />
      )}
      {executionStatus && (
        <p className="status-line" role="status">
          {executionStatus}
        </p>
      )}
    </>
  );
});

/**
 * Returns a reactive pagination revision string ONLY when `enabled` (`isPaged`) is true.
 * In scroll mode (`enabled === false`), always returns `""` so `Object.is("", "")`
 * prevents `Play` from re-rendering on streamed text deltas!
 */
export function usePagedStreamKey(store: GenerationStreamStore, enabled: boolean): string {
  const getSnap = () => {
    if (!enabled) return "";
    const s = store.getSnapshot();
    if (!s.gen) return "";
    return `${s.gen.text.length}:${s.gen.phase}`;
  };
  return useSyncExternalStore(store.subscribe, getSnap, getSnap);
}

/**
 * Floating "back to bottom" button that subscribes only to `Boolean(gen?.text)`
 * so `.to-bottom.fresh` lights up when new words stream below the fold without
 * re-rendering `Play`.
 */
export const ToBottomButton = memo(function ToBottomButton({
  store,
  isPaged,
  onClick,
}: {
  store: GenerationStreamStore;
  isPaged: boolean;
  onClick: () => void;
}) {
  const hasStreamText = useSyncExternalStore(
    store.subscribe,
    () => Boolean(store.getSnapshot().gen?.text),
    () => false,
  );
  return (
    <button
      className={`to-bottom${hasStreamText ? " fresh" : ""}`}
      style={isPaged ? { bottom: 52 } : undefined}
      aria-label={hasStreamText ? "下面有新写的内容，回到底部" : isPaged ? "回到末页" : "回到底部 ↓"}
      onClick={onClick}
    >
      <Icon name="arrow-down" size={22} />
    </button>
  );
});
