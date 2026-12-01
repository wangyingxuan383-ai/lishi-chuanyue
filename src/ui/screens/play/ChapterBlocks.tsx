// In-stream chapter headings (R44 B1) and chapter-end summary cards (R44 B2):
// Makes a long game read like a real chaptered novel ("第三回　西市谋生" + "第三回 · 完"),
// using existing summarized chapters and turn change chips with zero extra AI calls.
import { memo, useState } from "react";
import { cnNumber, huimu } from "../../../engine/book";
import type { Chip } from "../../../engine/state/apply";
import type { Chapter, StoryNode } from "../../../engine/types";
import { ChapterOrnament } from "../../components/ChineseArt";
import { Sheet } from "../../components/Sheet";
import { chipLabel } from "./TurnChanges";

export interface ChapterStreamItem {
  chapter: Chapter;
  chapterNumber: number;
  points: string[];
  gainsLosses: Chip[];
}

export interface ChapterStreamMap {
  beforeFirstNode: Map<string, ChapterStreamItem>;
  afterLastNode: Map<string, ChapterStreamItem>;
}

/** Extracts up to 3 concise key points from `chapter.gist` and `chapter.summary`. */
export function extractChapterKeyPoints(chapter: Chapter): string[] {
  const points: string[] = [];
  const seen = new Set<string>();
  const addSentence = (raw: string) => {
    const clean = raw
      .replace(/^[\s\-•·\d.、）)]+/, "")
      .replace(/[。；;！!？?]+$/, "")
      .trim();
    if (clean.length < 4) return;
    const clipped = clean.length > 68 ? `${clean.slice(0, 68)}…` : clean;
    if (seen.has(clipped)) return;
    // Avoid near-duplicate substring points
    for (const existing of seen) {
      if (existing.includes(clean) || clean.includes(existing)) return;
    }
    seen.add(clipped);
    points.push(clipped);
  };

  const splitClauses = (text: string) =>
    text
      .split(/[\r\n。！？!?；;]+/)
      .map((s) => s.trim())
      .filter(Boolean);

  if (chapter.summary?.trim()) {
    for (const part of splitClauses(chapter.summary)) {
      addSentence(part);
      if (points.length >= 3) return points;
    }
  }
  if (chapter.gist?.trim() && points.length < 3) {
    for (const part of splitClauses(chapter.gist)) {
      addSentence(part);
      if (points.length >= 3) return points;
    }
  }
  return points;
}

const GAIN_LOSS_RE =
  /^(结识|告别|钱\s*[+\-−]|得\s+|失\s+|收下\s+|用掉\s+|丢了?\s+|交出\s+|完成|失败|达成|新主线|新支线|主线目标|📜|史载)|：(友善|亲近|生死之交|仇视|敌意|冷淡)/;

/** Aggregates key gains, losses, met characters, and completed/failed goals from a chapter's turns. */
export function summarizeChapterGainsLosses(chapterNodes: StoryNode[]): Chip[] {
  const out: Chip[] = [];
  const seen = new Set<string>();
  for (const node of chapterNodes) {
    if (node.kind === "edit") continue;
    const chips = (node.meta.chips as Chip[] | undefined) ?? [];
    for (const c of chips) {
      if (!c?.text) continue;
      if (!GAIN_LOSS_RE.test(c.text)) continue;
      const label = chipLabel(c.text).trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      out.push({ text: label, tone: c.tone });
      if (out.length >= 6) return out;
    }
  }
  return out;
}

/**
 * Indexes summarized chapters by `firstNodeId` and `lastNodeId`.
 * Unsummarized chapters (no title and no summary) are skipped per Plan B1.
 */
export function buildChapterStreamMap(chapters: Chapter[], visibleNodes: StoryNode[]): ChapterStreamMap {
  const beforeFirstNode = new Map<string, ChapterStreamItem>();
  const afterLastNode = new Map<string, ChapterStreamItem>();
  if (!chapters.length) return { beforeFirstNode, afterLastNode };

  const nodeIndexById = new Map<string, number>();
  visibleNodes.forEach((n, idx) => nodeIndexById.set(n.id, idx));

  chapters.forEach((chapter, idx) => {
    const hasTitle = Boolean(chapter.title?.trim());
    const hasSummary = Boolean(chapter.summary?.trim() || chapter.gist?.trim());
    if (!hasTitle && !hasSummary) return;

    const chapterNumber = idx + 1;
    const firstIdx = nodeIndexById.get(chapter.firstNodeId);
    const lastIdx = nodeIndexById.get(chapter.lastNodeId);
    let slice: StoryNode[] = [];
    if (firstIdx !== undefined && lastIdx !== undefined && lastIdx >= firstIdx) {
      slice = visibleNodes.slice(firstIdx, lastIdx + 1);
    } else if (lastIdx !== undefined) {
      slice = visibleNodes.slice(0, lastIdx + 1);
    }

    const item: ChapterStreamItem = {
      chapter,
      chapterNumber,
      points: extractChapterKeyPoints(chapter),
      gainsLosses: summarizeChapterGainsLosses(slice),
    };
    beforeFirstNode.set(chapter.firstNodeId, item);
    afterLastNode.set(chapter.lastNodeId, item);
  });

  return { beforeFirstNode, afterLastNode };
}

export const ChapterHeading = memo(function ChapterHeading({
  item,
  onSelect,
}: {
  item: ChapterStreamItem;
  onSelect: (item: ChapterStreamItem) => void;
}) {
  const { chapter, chapterNumber } = item;
  const headingText = huimu(chapterNumber, chapter.title?.trim() || undefined);
  return (
    <header className="chapter-heading" data-chapter-id={chapter.id}>
      <ChapterOrnament variant="cloud" />
      <button
        type="button"
        className="chapter-heading-btn"
        aria-label={`查看章回摘要：${headingText}`}
        onClick={() => onSelect(item)}
      >
        <span className="chapter-heading-title">
          <span>{headingText}</span>
          {chapter.stale && <span className="chapter-stale-tag">待重整</span>}
        </span>
        {chapter.gist?.trim() && <p className="chapter-heading-gist">{chapter.gist.trim()}</p>}
      </button>
    </header>
  );
});

export const ChapterEndCard = memo(function ChapterEndCard({
  item,
}: {
  item: ChapterStreamItem;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const { chapter, chapterNumber, points, gainsLosses } = item;
  if (points.length === 0 && gainsLosses.length === 0) return null;
  const endLabel = `第${cnNumber(chapterNumber)}回 · 完`;

  return (
    <aside className="chapter-end-card" aria-label={`${endLabel}小结`}>
      <div className="chapter-end-head">
        <span className="chapter-end-title">
          <span>{endLabel}</span>
          {chapter.stale && <span className="chapter-stale-tag">待重整</span>}
        </span>
        <button
          type="button"
          className="ghost small chapter-end-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
        >
          {collapsed ? "展开" : "收起"}
        </button>
      </div>
      {!collapsed && (
        <div className="chapter-end-body">
          {points.length > 0 && (
            <ul className="chapter-end-points">
              {points.map((pt, i) => (
                <li key={i}>{pt}</li>
              ))}
            </ul>
          )}
          {gainsLosses.length > 0 && (
            <div className="chapter-end-gains">
              <span className="chapter-end-gains-label">本回得失</span>
              {gainsLosses.map((c, i) => (
                <span key={i} className={`chapter-end-pill ${c.tone}`}>
                  {c.text}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </aside>
  );
});

export function ChapterDetailSheet({
  item,
  onOpenToc,
  onClose,
}: {
  item: ChapterStreamItem;
  onOpenToc: () => void;
  onClose: () => void;
}) {
  const { chapter, chapterNumber } = item;
  const headingText = huimu(chapterNumber, chapter.title?.trim() || undefined);
  const paragraphs = (chapter.summary?.trim() || chapter.gist?.trim() || "")
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  return (
    <Sheet title={headingText} onClose={onClose}>
      <div className="stack gap-2">
        {chapter.stale && (
          <p className="muted m-0">这一回有段落刚修改过，继续推进时会自动重整摘要。</p>
        )}
        {chapter.gist?.trim() && chapter.summary?.trim() && (
          <p className="muted m-0">{chapter.gist.trim()}</p>
        )}
        {paragraphs.length > 0 ? (
          <div className="entity-sheet-prose">
            {paragraphs.map((p, i) => (
              <p key={i} className={i === paragraphs.length - 1 ? "m-0" : "mt-0"}>
                {p}
              </p>
            ))}
          </div>
        ) : (
          <p className="muted m-0">这一回还没有详细摘要。</p>
        )}
        <button
          type="button"
          className="primary"
          onClick={() => {
            onClose();
            onOpenToc();
          }}
        >
          在目录里看
        </button>
      </div>
    </Sheet>
  );
}
