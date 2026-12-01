// World Epilogue UI ("写完这一局", R44 D4):
// Player-initiated 列传-style epilogue written from existing chapter summaries & life data.
// Costs 1 AI request, stamps a "完" seal on the story without locking it, and can be shared
// as a 书摘卡 or withdrawn at any time.
import { useEffect, useMemo, useRef, useState } from "react";
import { eraContext } from "../../../engine/era";
import { dateText } from "../../../engine/life";
import type { World, WorldEpilogue, WorldState } from "../../../engine/types";
import { useApp } from "../../app/context";
import { buzz } from "../../app/motion";
import { CinnabarSeal } from "../../components/ChineseArt";
import { CardSheet, type CardContent } from "../../components/ShareCard";
import { Sheet } from "../../components/Sheet";
import { StoryText } from "../../components/StoryText";

export function EpilogueSheet({
  world,
  state,
  headId,
  busy = false,
  onWorldUpdated,
  onClose,
}: {
  world: World;
  state: WorldState;
  headId: string;
  busy?: boolean;
  onWorldUpdated: () => Promise<void>;
  onClose: () => void;
}) {
  const { game, toast, push } = useApp();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [generating, setGenerating] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localEpilogue, setLocalEpilogue] = useState<WorldEpilogue | null | undefined>(undefined);
  const [shareOpen, setShareOpen] = useState(false);

  const epilogue = localEpilogue !== undefined ? localEpilogue : (world.settings.epilogue ?? null);

  const generate = async () => {
    if (generating || clearing || busy) return;
    if (!game.llm) {
      onClose();
      push({ name: "setup" });
      return;
    }
    setGenerating(true);
    setError(null);
    try {
      const created = await game.concludeWorld(world.id);
      if (!mountedRef.current) return;
      setLocalEpilogue(created);
      await onWorldUpdated();
      if (!mountedRef.current) return;
      buzz(game.platform);
      toast("已写好本局结语，书架上已盖「完」印");
    } catch (err) {
      if (!mountedRef.current) return;
      const raw = err instanceof Error ? err.message.trim() : typeof err === "string" ? err.trim() : "";
      setError(raw || "这次没能写出结语，请稍后再试。");
    } finally {
      if (mountedRef.current) setGenerating(false);
    }
  };

  const clearSeal = async () => {
    if (generating || clearing || busy) return;
    setClearing(true);
    setError(null);
    try {
      await game.clearWorldEpilogue(world.id);
      if (!mountedRef.current) return;
      setLocalEpilogue(null);
      await onWorldUpdated();
      if (!mountedRef.current) return;
      toast("已撤回完结印，故事可随时继续");
    } catch (err) {
      if (!mountedRef.current) return;
      const raw = err instanceof Error ? err.message.trim() : "";
      setError(raw || "没能撤回完结印，请稍后再试。");
    } finally {
      if (mountedRef.current) setClearing(false);
    }
  };

  const cardContent = useMemo<CardContent | null>(() => {
    if (!epilogue) return null;
    const era = eraContext(world.eraId, state);
    const protagonist = state.protagonist.name.trim();
    return {
      title: world.title,
      heading: protagonist ? `${protagonist}传 · 结语` : "本局结语",
      body: epilogue.text,
      date: dateText(era.clock, state.time.elapsedMinutes),
      place: state.places.find((p) => p.id === state.placeId)?.name ?? "",
      name: protagonist,
      seal: epilogue.seal || "完",
    };
  }, [epilogue, world.eraId, world.title, state]);

  if (shareOpen && cardContent) {
    return (
      <CardSheet
        title="结语书摘卡"
        content={cardContent}
        onClose={() => setShareOpen(false)}
      />
    );
  }

  return (
    <Sheet title="写完这一局" onClose={onClose}>
      <div className="stack gap-2">
        {!epilogue ? (
          <>
            <p className="m-0">
              根据已有的章回摘要、人物行状与本局经历，请 AI 用史书列传的笔法写一篇结语，并在书架上为这本书盖一枚「完」印。
            </p>
            <p className="muted m-0">
              会请求一次 AI。盖印后故事不会锁死，随时还能继续往下玩；接着推进剧情时，「完」印会自动收起。
            </p>
            {error && (
              <div className="notice notice-bad" role="alert">
                <div className="notice-body">
                  <p>{error}</p>
                </div>
              </div>
            )}
            <button
              type="button"
              className="primary"
              disabled={generating || busy}
              onClick={() => void generate()}
            >
              {generating ? "正在执笔撰写结语…" : "请 AI 写本局结语"}
            </button>
          </>
        ) : (
          <>
            <article className="epilogue-card">
              <header className="epilogue-head">
                <div className="stack gap-1">
                  <h3>{state.protagonist.name.trim() ? `${state.protagonist.name.trim()}传` : world.title}</h3>
                  <small className="muted">
                    {epilogue.headId !== headId ? "此后故事又有新进展 · 可重新撰写" : "已盖完结印 · 导出小说时附为末章"}
                  </small>
                </div>
                <CinnabarSeal
                  text={epilogue.seal || "完"}
                  variant="yin"
                  size={48}
                  tilt={-3}
                  label={`完结印：${epilogue.seal || "完"}`}
                />
              </header>
              <div className="epilogue-prose">
                <StoryText text={epilogue.text} emphasizeDate={false} />
              </div>
            </article>
            {error && (
              <div className="notice notice-bad" role="alert">
                <div className="notice-body">
                  <p>{error}</p>
                </div>
              </div>
            )}
            <div className="stack gap-2">
              <button
                type="button"
                className="primary"
                disabled={generating || clearing}
                onClick={() => setShareOpen(true)}
              >
                做成书摘卡
              </button>
              <div className="row wrap gap-2">
                <button
                  type="button"
                  className="grow"
                  disabled={generating || clearing || busy}
                  onClick={() => void generate()}
                >
                  {generating ? "正在重写结语…" : "重新写结语"}
                </button>
                <button
                  type="button"
                  className="ghost grow"
                  disabled={generating || clearing || busy}
                  onClick={() => void clearSeal()}
                >
                  {clearing ? "正在撤回…" : "撤回完结印"}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </Sheet>
  );
}
