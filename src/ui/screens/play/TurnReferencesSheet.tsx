// Turn reference transparency (R44 F3):
// Shows which chapter summaries, people, codex cards, player pins/essentials,
// canon notes, and original book passages were referenced when writing a turn.
// Old passages without `contextReport` / `contextReports` / `contextUsage` show nothing.
import { huimu } from "../../../engine/book";
import type { Chapter, Pin, StoryNode, World, WorldState } from "../../../engine/types";
import { Icon, type IconName } from "../../components/Icon";
import type { Tab } from "../../components/Panel";
import { Sheet } from "../../components/Sheet";

export interface TurnReferences {
  chapters: string[];
  people: string[];
  cards: string[];
  pins: string[];
  notes: string[];
  passages: string[];
  total: number;
}

export interface TurnReferenceFallbackContext {
  world?: World | null;
  state?: WorldState | null;
  chapters?: Chapter[];
  pins?: Pin[];
  nodes?: StoryNode[];
}

function uniqClean(items: Iterable<string>, max = 20): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const s = String(raw ?? "").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

function readNamedArray(val: unknown, keys: string[] = ["title", "name", "label", "text"]): string[] {
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === "string") {
      if (item.trim()) out.push(item.trim());
      continue;
    }
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      for (const k of keys) {
        if (typeof rec[k] === "string" && (rec[k] as string).trim()) {
          out.push((rec[k] as string).trim());
          break;
        }
      }
    }
  }
  return out;
}

function formatPassageLabel(item: unknown): string {
  if (typeof item === "string") return item.trim();
  if (!item || typeof item !== "object") return "";
  const p = item as Record<string, unknown>;
  const title = typeof p.title === "string" ? p.title.trim() : "";
  const chunk = typeof p.chunk === "number" && Number.isFinite(p.chunk) ? p.chunk + 1 : null;
  const sec = typeof p.section === "number" && Number.isFinite(p.section) ? p.section + 1 : null;
  if (title && chunk !== null) return `${title}（片段 ${chunk}）`;
  if (title) return title;
  if (sec !== null && chunk !== null) return `第 ${sec} 节 · 片段 ${chunk}`;
  if (sec !== null) return `第 ${sec} 节`;
  return "";
}

function hasContextReportMarker(meta: Record<string, unknown>): boolean {
  if (meta.contextReport && typeof meta.contextReport === "object") return true;
  if (meta.contextUsage && typeof meta.contextUsage === "object") return true;
  if (meta.contextReports && typeof meta.contextReports === "object") {
    return Object.keys(meta.contextReports as Record<string, unknown>).length > 0;
  }
  return false;
}

function collectReportObjects(meta: Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (meta.contextReport && typeof meta.contextReport === "object") {
    out.push(meta.contextReport as Record<string, unknown>);
  }
  if (meta.contextUsage && typeof meta.contextUsage === "object") {
    out.push(meta.contextUsage as Record<string, unknown>);
  }
  if (meta.contextReports && typeof meta.contextReports === "object") {
    const map = meta.contextReports as Record<string, unknown>;
    if (map["writing:0"] && typeof map["writing:0"] === "object") {
      out.push(map["writing:0"] as Record<string, unknown>);
    }
    for (const [k, v] of Object.entries(map)) {
      if (k !== "writing:0" && k.startsWith("writing") && v && typeof v === "object") {
        out.push(v as Record<string, unknown>);
      }
    }
  }
  return out;
}

function parseFromLayers(layers: unknown): Partial<Omit<TurnReferences, "total">> {
  if (!Array.isArray(layers)) return {};
  const chapters: string[] = [];
  const cards: string[] = [];
  const pins: string[] = [];
  const passages: string[] = [];

  for (const raw of layers) {
    if (!raw || typeof raw !== "object") continue;
    const l = raw as Record<string, unknown>;
    const key = typeof l.key === "string" ? l.key : "";
    const content = typeof l.content === "string" ? l.content : "";
    if (!content.trim()) continue;
    if (key === "recap") {
      for (const line of content.split(/\r?\n/)) {
        const clean = line.replace(/^较早相关章节：/, "").trim();
        const head = clean.split("：")[0]?.trim();
        if (head && !head.startsWith("【")) chapters.push(head);
      }
    } else if (key === "cards") {
      for (const m of content.matchAll(/【(?:势力|物品|设定|地点)】([^：\n]+)：/g)) {
        if (m[1]?.trim()) cards.push(m[1].trim());
      }
    } else if (key === "essentials") {
      for (const line of content.split(/\r?\n/)) {
        const clean = line.replace(/^[-•·\s]+/, "").trim();
        if (clean && !clean.startsWith("【")) pins.push(clean.length > 36 ? `${clean.slice(0, 36)}…` : clean);
      }
    } else if (key === "reference") {
      for (const m of content.matchAll(/\[原著·([^·\]\n]+)·片段(\d+)/g)) {
        if (m[1]?.trim()) passages.push(`${m[1].trim()}（片段 ${m[2]}）`);
      }
    }
  }
  return { chapters, cards, pins, passages };
}

/**
 * Extracts referenced items for `node`. Returns `null` when `node` has no context report
 * (preserving Plan F3: old passages without context reports show nothing) or when 0 items matched.
 */
export function extractTurnReferences(
  node: StoryNode,
  ctx?: TurnReferenceFallbackContext,
): TurnReferences | null {
  if (node.kind === "edit") return null;
  const meta = (node.meta ?? {}) as Record<string, unknown>;
  if (!hasContextReportMarker(meta)) return null;

  const reports = collectReportObjects(meta);
  const rawChapters: string[] = [];
  const rawPeople: string[] = [];
  const rawCards: string[] = [];
  const rawPins: string[] = [];
  const rawNotes: string[] = [];
  const rawPassages: string[] = [];

  let hasExplicitStructuredLists = false;

  for (const rep of reports) {
    for (const k of ["chapters", "chapterSummaries", "recapChapters"]) {
      if (Array.isArray(rep[k])) {
        hasExplicitStructuredLists = true;
        rawChapters.push(...readNamedArray(rep[k]));
      }
    }
    for (const k of ["people", "characters", "peopleUsed"]) {
      if (Array.isArray(rep[k])) {
        hasExplicitStructuredLists = true;
        rawPeople.push(...readNamedArray(rep[k]));
      }
    }
    for (const k of ["cards", "codexCards", "worldCards", "cardsUsed", "pinnedCards", "matchedCards", "places"]) {
      if (Array.isArray(rep[k])) {
        hasExplicitStructuredLists = true;
        rawCards.push(...readNamedArray(rep[k]));
      }
    }
    for (const k of ["pins", "essentials", "pinsUsed"]) {
      if (Array.isArray(rep[k])) {
        hasExplicitStructuredLists = true;
        rawPins.push(...readNamedArray(rep[k]));
      }
    }
    for (const k of ["notes", "notesUsed", "canonNotes"]) {
      if (Array.isArray(rep[k])) {
        hasExplicitStructuredLists = true;
        rawNotes.push(...readNamedArray(rep[k]));
      }
    }
    for (const k of ["passages", "bookPassages", "referencePassages"]) {
      if (Array.isArray(rep[k])) {
        hasExplicitStructuredLists = true;
        for (const p of rep[k] as unknown[]) {
          const formatted = formatPassageLabel(p);
          if (formatted) rawPassages.push(formatted);
        }
      }
    }
    if (Array.isArray(rep.items)) {
      hasExplicitStructuredLists = true;
      for (const it of rep.items as unknown[]) {
        if (!it || typeof it !== "object") continue;
        const r = it as Record<string, unknown>;
        const cat = String(r.kind ?? r.category ?? "").toLowerCase();
        const name = String(r.name ?? r.title ?? r.label ?? r.text ?? "").trim();
        if (!name) continue;
        if (cat.includes("chap") || cat === "章回") rawChapters.push(name);
        else if (cat.includes("peop") || cat.includes("char") || cat === "人物") rawPeople.push(name);
        else if (cat.includes("card") || cat.includes("place") || cat === "设定" || cat === "地点") rawCards.push(name);
        else if (cat.includes("pin") || cat.includes("essential") || cat === "要点") rawPins.push(name);
        else if (cat.includes("note") || cat === "札记") rawNotes.push(name);
        else if (cat.includes("pass") || cat.includes("ref") || cat === "原著") rawPassages.push(name);
      }
    }
    if (Array.isArray(rep.layers)) {
      hasExplicitStructuredLists = true;
      const fromLayers = parseFromLayers(rep.layers);
      if (fromLayers.chapters) rawChapters.push(...fromLayers.chapters);
      if (fromLayers.cards) rawCards.push(...fromLayers.cards);
      if (fromLayers.pins) rawPins.push(...fromLayers.pins);
      if (fromLayers.passages) rawPassages.push(...fromLayers.passages);
    }
  }

  // Always merge node-level notesUsed & reference.passages recorded by runtime.rs / game.ts
  if (Array.isArray(meta.notesUsed)) {
    rawNotes.push(...readNamedArray(meta.notesUsed));
  }
  const refObj = meta.reference && typeof meta.reference === "object" ? (meta.reference as Record<string, unknown>) : null;
  if (refObj && Array.isArray(refObj.passages)) {
    for (const p of refObj.passages) {
      const formatted = formatPassageLabel(p);
      if (formatted) rawPassages.push(formatted);
    }
  }

  // When runtime.rs wrote a `stage-context-1` report (`chars > 0`) without explicit entity arrays,
  // derive the active context entities for this turn from the world's chapters/state/pins on path.
  const hasNonZeroStageReport = reports.some(
    (r) => typeof r.chars === "number" && r.chars > 0,
  );
  if (!hasExplicitStructuredLists && hasNonZeroStageReport && ctx) {
    const nodes = ctx.nodes ?? [];
    const nodeIdx = nodes.findIndex((n) => n.id === node.id);
    const windowNodes =
      nodeIdx >= 0
        ? nodes.slice(Math.max(0, nodeIdx - 3), nodeIdx + 1)
        : [node];
    const recentProse = windowNodes
      .map((n) => `${n.actionText ?? ""}\n${n.narrative ?? ""}`)
      .join("\n");

    // 1. Recent summarized chapters before this turn (up to 3, matching writing_context.rs)
    if (ctx.chapters?.length && nodes.length > 0 && nodeIdx >= 0) {
      const earlierIds = new Set(nodes.slice(0, nodeIdx).map((n) => n.id));
      const priorChapters = ctx.chapters
        .map((c, idx) => ({ c, num: idx + 1 }))
        .filter(({ c }) => earlierIds.has(c.lastNodeId) || !nodes.some((n) => n.id === c.lastNodeId))
        .slice(-3);
      for (const { c, num } of priorChapters) {
        rawChapters.push(huimu(num, c.title?.trim() || undefined));
      }
    }

    // 2. Mentioned or newly-recorded people
    if (ctx.state?.people?.length) {
      for (const p of ctx.state.people) {
        const terms = [p.name, ...(p.aliases ?? [])].map((s) => s.trim()).filter((s) => s.length >= 2);
        if (terms.some((t) => recentProse.includes(t))) {
          rawPeople.push(p.name);
        }
      }
    }

    // 3. Pinned cards, protagonist ability card, current place, and mentioned codex cards
    if (ctx.state?.cards?.length) {
      const me = ctx.state.protagonist?.name?.trim() || "主角";
      for (const c of ctx.state.cards) {
        if (c.kind === "时代") continue;
        const isAbility = c.name === `${me}的本事` || c.name === "主角的本事";
        const terms = [c.name, ...(c.keys ?? [])].map((s) => s.trim()).filter((s) => s.length >= 2);
        if (c.pinned || isAbility || terms.some((t) => recentProse.includes(t))) {
          rawCards.push(c.name);
        }
      }
    }
    if (ctx.state?.placeId && ctx.state.places?.length) {
      const curPlace = ctx.state.places.find((p) => p.id === ctx.state!.placeId);
      if (curPlace?.name?.trim()) rawCards.push(curPlace.name.trim());
    }

    // 4. Essentials & pins up to this turn
    if (ctx.world?.settings.essentials?.trim()) {
      for (const line of ctx.world.settings.essentials.split(/\r?\n/)) {
        const clean = line.trim();
        if (clean) rawPins.push(clean.length > 32 ? `${clean.slice(0, 32)}…` : clean);
      }
    }
    if (ctx.pins?.length) {
      const allowedOrigins =
        nodeIdx >= 0 ? new Set(nodes.slice(0, nodeIdx + 1).map((n) => n.id)) : null;
      for (const pin of ctx.pins) {
        if (allowedOrigins && nodes.some((n) => n.id === pin.originNodeId) && !allowedOrigins.has(pin.originNodeId)) {
          continue;
        }
        const clean = pin.text.trim();
        if (clean) rawPins.push(clean.length > 32 ? `${clean.slice(0, 32)}…` : clean);
      }
    }
  }

  const chapters = uniqClean(rawChapters);
  const people = uniqClean(rawPeople);
  const cards = uniqClean(rawCards);
  const pins = uniqClean(rawPins);
  const notes = uniqClean(rawNotes);
  const passages = uniqClean(rawPassages);
  const total =
    chapters.length +
    people.length +
    cards.length +
    pins.length +
    notes.length +
    passages.length;

  if (total === 0) return null;
  return { chapters, people, cards, pins, notes, passages, total };
}

export function TurnReferencesSheet({
  refs,
  onOpenPanel,
  onOpenNotes,
  onOpenStory,
  onOpenToc,
  onClose,
}: {
  refs: TurnReferences;
  onOpenPanel?: (tab: Tab) => void;
  onOpenNotes?: () => void;
  onOpenStory?: () => void;
  onOpenToc?: () => void;
  onClose: () => void;
}) {
  const allSections: {
    key: string;
    title: string;
    icon: IconName;
    items: string[];
    jumpLabel?: string;
    onJump?: () => void;
  }[] = [
    {
      key: "chapters",
      title: "前情章回摘要",
      icon: "toc",
      items: refs.chapters,
      jumpLabel: onOpenToc ? "去目录 ›" : undefined,
      onJump: onOpenToc,
    },
    {
      key: "people",
      title: "相关人物",
      icon: "people",
      items: refs.people,
      jumpLabel: onOpenPanel ? "去人物 ›" : undefined,
      onJump: onOpenPanel ? () => onOpenPanel("人物") : undefined,
    },
    {
      key: "cards",
      title: "设定集与地点",
      icon: "book",
      items: refs.cards,
      jumpLabel: onOpenPanel ? "去设定 ›" : undefined,
      onJump: onOpenPanel ? () => onOpenPanel("设定") : undefined,
    },
    {
      key: "pins",
      title: "故事要点",
      icon: "pushpin",
      items: refs.pins,
      jumpLabel: onOpenStory ? "去要点 ›" : undefined,
      onJump: onOpenStory,
    },
    {
      key: "notes",
      title: "参考札记",
      icon: "memo",
      items: refs.notes,
      jumpLabel: onOpenNotes ? "去札记 ›" : undefined,
      onJump: onOpenNotes,
    },
    {
      key: "passages",
      title: "原著片段",
      icon: "scroll",
      items: refs.passages,
    },
  ];
  const sections = allSections.filter((s) => s.items.length > 0);

  return (
    <Sheet title={`这段参考了 ${refs.total} 项资料`} onClose={onClose}>
      <div className="stack gap-2">
        <p className="muted m-0">AI 写这一段时带入的记忆与参考；若某处写得不对，可以点对应入口去修改。</p>
        {sections.map((sec) => (
          <section key={sec.key} className="turn-refs-group">
            <div className="row between">
              <h3>
                <Icon name={sec.icon} size={17} />
                {sec.title}（{sec.items.length}）
              </h3>
              {sec.jumpLabel && sec.onJump && (
                <button
                  type="button"
                  className="ghost small changes-jump"
                  onClick={() => {
                    onClose();
                    sec.onJump!();
                  }}
                >
                  {sec.jumpLabel}
                </button>
              )}
            </div>
            <div className="turn-refs-tags">
              {sec.items.map((item, idx) => (
                <span key={idx} className="turn-ref-pill">
                  {item}
                </span>
              ))}
            </div>
          </section>
        ))}
      </div>
    </Sheet>
  );
}
