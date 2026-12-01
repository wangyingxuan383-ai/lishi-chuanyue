import { memo } from "react";
import { cleanNovelLine, parseNovelProseBlocks } from "../../engine/text/proseClean";
import { segmentParagraphEntities, type EntityHit, type EntityMatcher } from "../screens/play/entityMatcher";
// Narrative paragraphs; the date line of an opening is emphasised. While a
// passage streams, each sentence fades in as it starts (UX_CN 3: "writing",
// not a jittering cursor); the motion setting turns the fade off in CSS.
// R44 D1: In completed passages (!streaming), known character names/aliases
// and codex card keys (>= 2 chars, first occurrence per paragraph) can be tapped.

const DATE_LINE = (p: string) => p.length < 40 && /[载年]/.test(p) && /[时日]/.test(p) && !/[“”"]/.test(p);
const STREAM_HR_RE = /^[\s\u3000]*(?:-{3,}|\*{3,}|_{3,})[\s\u3000]*$/;

/** Splits after sentence ends (。！？…；), keeping closing quotes with their sentence. */
export function sentences(text: string): string[] {
  return text.match(/[^。！？!?…；]*(?:[。！？!?；]+|…+)[”’」』"]*|[^。！？!?…；]+$/g) ?? (text ? [text] : []);
}

function Streamed({ text }: { text: string }) {
  // Keys are sentence positions, so a sentence keeps its span while it grows
  // and only a new sentence mounts (and fades in).
  return <>{sentences(text).map((s, i) => <span key={i} className="sent">{s}</span>)}</>;
}

export const StoryText = memo(function StoryText({
  text,
  streaming = false,
  emphasizeDate = true,
  entityMatcher = null,
  onInspectEntity,
}: {
  text: string;
  streaming?: boolean;
  emphasizeDate?: boolean;
  entityMatcher?: EntityMatcher | null;
  onInspectEntity?: (hit: EntityHit) => void;
}) {
  if (!streaming) {
    const blocks = parseNovelProseBlocks(text);
    const canLookup = Boolean(entityMatcher && onInspectEntity);
    return (
      <div className="story-text">
        {blocks.map((b, i) => {
          if (b.kind === "divider") {
            return <hr key={i} className="story-divider" aria-hidden="true" />;
          }
          const p = b.text;
          const dateLine = emphasizeDate && DATE_LINE(p);
          const body = dateLine ? p.trim() : p;
          if (dateLine) {
            return <p key={i} className="date-line">{body}</p>;
          }
          if (!canLookup || !entityMatcher || !onInspectEntity) {
            return <p key={i}>{body}</p>;
          }
          const segments = segmentParagraphEntities(body, entityMatcher);
          if (segments.length === 1 && typeof segments[0] === "string") {
            return <p key={i}>{body}</p>;
          }
          return (
            <p key={i}>
              {segments.map((seg, j) =>
                typeof seg === "string" ? (
                  seg
                ) : (
                  <span
                    key={`${seg.kind}:${seg.id}:${j}`}
                    role="button"
                    tabIndex={0}
                    className="entity-term"
                    onClick={(e) => {
                      e.stopPropagation();
                      onInspectEntity(seg);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        onInspectEntity(seg);
                      }
                    }}
                  >
                    {seg.matchedText}
                  </span>
                ),
              )}
            </p>
          );
        })}
      </div>
    );
  }
  const paragraphs = text.split(/\r?\n+/).filter((p) => p.trim());
  if (paragraphs.length === 0) paragraphs.push("");
  return (
    <div className="story-text streaming">
      {paragraphs.map((raw, i) => {
        const isLast = i === paragraphs.length - 1;
        if (!isLast && STREAM_HR_RE.test(raw)) {
          return <hr key={i} className="story-divider" aria-hidden="true" />;
        }
        const p = cleanNovelLine(raw);
        if (!isLast && !p.trim()) return null;
        const dateLine = emphasizeDate && DATE_LINE(p);
        const last = isLast ? "cursor-blink" : undefined;
        // Only the active trailing paragraph needs per-sentence fade spans; earlier paragraphs are already settled (R31-P3).
        const body = isLast ? <Streamed text={dateLine ? p.trim() : p} /> : dateLine ? p.trim() : p;
        return dateLine
          ? <p key={i} className={["date-line", last].filter(Boolean).join(" ")}>{body}</p>
          : <p key={i} className={last}>{body}</p>;
      })}
    </div>
  );
});

const WAITING = {
  shop: ["掌柜抬眼…", "算盘一停…", "伙计迎上来…"],
  court: ["殿上静了一静…", "内侍低声传话…", "案上奏本翻开…"],
  road: ["风过长路…", "车辙辘辘…", "远处有人吆喝…"],
  home: ["灯下研墨…", "茶还温着…", "窗外有脚步声…"],
  night: ["挑灯…", "更鼓远远传来…", "烛花一跳…"],
  dusk: ["暮鼓将起…", "炊烟起了…", "天色向晚…"],
  day: ["研墨…", "铺纸…", "提笔蘸墨…"],
};

/**
 * A short line to show before the first character arrives, instead of a bare
 * cursor: picked from the place and the hour, always the same for the same
 * moment so it does not flicker between renders.
 */
export function waitingLine(place: string, hour?: number): string {
  const kind: keyof typeof WAITING =
    /店|铺|楼|肆|坊|行|当|馆|栈|市/.test(place) ? "shop"
    : /宫|殿|朝|衙|府|署|阁/.test(place) ? "court"
    : /道|路|驿|渡|郊|野|山|河|江|关/.test(place) ? "road"
    : hour != null && daypart(hour) === "night" ? "night"
    : hour != null && daypart(hour) === "dusk" ? "dusk"
    : /家|宅|院|房|屋|舍|居/.test(place) ? "home"
    : "day";
  const list = WAITING[kind];
  let seed = hour ?? 0;
  for (const ch of place) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  return list[seed % list.length];
}

/** The part of the in-game day the paper tint follows (UX_CN 28): 黄昏 warmer, 夜里 cooler. */
export function daypart(hour: number): "day" | "dusk" | "night" {
  return hour >= 17 && hour < 20 ? "dusk" : hour >= 20 || hour < 5 ? "night" : "day";
}
