// 写完这一局 (R44 D4): player-triggered 列传 / 卷末结语 prompt.
// Summarizes the protagonist's journey from existing chapter summaries, `lifeSummary`,
// and recent uncovered turns into a 300–600 char literary epilogue + 2-char cinnabar seal,
// without forcing death or locking future play.
import { stripInlineThink, type ChatMessage } from "../llm/chat";
import { eraContext } from "../era";
import { dateText, lifeSummary } from "../life";
import type { Chapter, StoryNode, World, WorldState } from "../types";

export const EPILOGUE_PROMPT_VERSION = "epilogue-1";

export interface EpiloguePromptInput {
  world: Pick<World, "title" | "eraId" | "settings">;
  state: WorldState;
  chapters: Chapter[];
  recentNodes?: Pick<StoryNode, "id" | "kind" | "narrative">[];
}

function cleanProseBody(raw: string): string {
  return raw
    .replace(/<record\b[^>]*>[\s\S]*?(?:<\/record>|$)/gi, "")
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("```"))
    .map((line) =>
      line
        .replace(/^\s*#{1,6}\s+/, "")
        .replace(/\*\*\s*([^*]+?)\s*\*\*/g, "$1"),
    )
    .join("\n")
    .replace(/^(?:【?(?:结语|本局结语|终章|卷末结语)】?\s*\n+)/, "")
    .trim();
}

function normalizeSeal(raw: string | undefined, fallback = "完"): string {
  if (!raw) return fallback;
  const chars = Array.from(raw.replace(/[^\p{Script=Han}]/gu, ""));
  if (chars.length === 1 || chars.length === 2) return chars.join("");
  if (chars.length > 2) return chars.slice(0, 2).join("");
  return fallback;
}

export function epilogueMessages({
  world,
  state,
  chapters,
  recentNodes = [],
}: EpiloguePromptInput): ChatMessage[] {
  const free = (state.era.mode ?? world.settings.mode) === "free";
  const dead = state.protagonist.stats.health <= 0 && world.settings.difficulty !== "宽松";
  const era = eraContext(world.eraId, state);
  const life = lifeSummary({
    state,
    clock: era.clock,
    currency: era.currency,
    eraTitle: era.title,
    dead,
  });
  const me = state.protagonist;
  const name = me.name.trim() || "主角";
  const nowDate = dateText(era.clock, state.time.elapsedMinutes);
  const place = state.places.find((p) => p.id === state.placeId)?.name ?? "";

  const chapterLines = chapters.slice(-24).map((c, idx) => {
    const body = (c.summary?.trim() || c.gist?.trim() || "").slice(0, 220);
    return `- 第 ${idx + 1} 章《${c.title}》：${body}`;
  });

  const lastChapNodeId = chapters.at(-1)?.lastNodeId;
  let uncovered = recentNodes.filter((n) => n.kind !== "edit" && n.narrative.trim());
  if (lastChapNodeId) {
    const pos = uncovered.findIndex((n) => n.id === lastChapNodeId);
    if (pos >= 0) uncovered = uncovered.slice(pos + 1);
  }
  const tailExcerpts = uncovered
    .slice(-4)
    .map((n) => n.narrative.trim().slice(-220))
    .filter(Boolean);

  const system = free
    ? `你是一位沉稳洗练的小说作者，正在为玩家主动收束的一局互动故事撰写「卷末结语」（写法参考人物传记或小说终章尾声，第三人称称呼“${name}”）。
【写作要求】
1. 篇幅 300～600 字，分成 2～4 个自然段。以人物列传与卷末余韵的笔致，回顾${name}从入局至今的关键际遇、取舍、重要同伴与眼下归宿。
2. 严守已发生事实：只依据下方提供的小传行状、章回摘要与近期剧情下笔；绝对不要凭空编造未发生的大战、未结识的人物、虚假的境界数值或钱物数目。
3. 尊重当下生死与处境：${dead ? `${name}已在故事中殒命，如实写出其结局与身后余响。` : `${name}此刻仍然健在，不要强行写死主角或编造悲剧终局，可在当前处境上自然收束、留出余味。`}
4. 纯文本格式：严禁使用任何 Markdown 标记（禁止 **加粗**、*斜体*、# 标题、列表或代码块），不要加“结语”标题，也不要出现任何 AI 场外解说。
5. 正文写完后另起最后一行，单独给出契合本局归宿的两字印文（如：圆满、功成、归隐、逍遥、远行、守心、殉身）：
【印】两字印文`
    : `你是一位笔法洗练的良史作者，正在为玩家主动收束的一局历史互动故事撰写「人物列传式结语」（以第三人称称呼“${name}”，兼具《史记》《资治通鉴》人物传论的简净气韵与小说余味，${world.settings.style === "半文半白" ? "用清通好读的半文半白" : "用凝练克制的现代白话夹少量史传句式，不生僻晦涩"}）。
【写作要求】
1. 篇幅 300～600 字，分成 2～4 个自然段。勾勒${name}自入世以来的出处行藏、关键抉择、交游故旧、成败得失${state.deviations.length ? "及对天下史事的改易" : ""}，末段可作简短传论收束，余韵悠长。
2. 严守已发生事实：只依据下方提供的小传行状、章回摘要与近期剧情下笔；绝不捏造未曾发生过的战役、官爵、人物或钱粮数字。
3. 尊重当下生死与处境：${dead ? `${name}已卒于局中，按实情记其终局与余响。` : `${name}此刻健在（当前停在${nowDate}${place ? ` · ${place}` : ""}），切勿强行写死或杜撰日后寿终，就在此刻的行止与心境处收笔留白。`}
4. 纯文本格式：严禁使用任何 Markdown 标记（禁止 **加粗**、*斜体*、# 标题、列表或代码块），不要写“某某传”标题，也不要出现任何场外提示。
5. 正文写完后另起最后一行，单独给出契合本局归宿的两字印文（如：功成、归隐、圆满、逍遥、守心、孤忠、殉身）：
【印】两字印文`;

  const userParts: string[] = [
    `【书名】《${world.title}》（${era.title}）`,
    `【当前时地】${nowDate}${place ? ` · ${place}` : ""}`,
  ];
  if (world.settings.premise.trim()) {
    userParts.push(`【开局设定】\n${world.settings.premise.trim().slice(0, 600)}`);
  }
  userParts.push(
    `【小传与行状】\n${life.sections.map((s) => `- ${s.label}：${s.text}`).join("\n")}`,
  );
  if (chapterLines.length) {
    userParts.push(`【已历章回摘要】\n${chapterLines.join("\n")}`);
  }
  if (tailExcerpts.length) {
    userParts.push(`【近期最新片段】\n${tailExcerpts.join("\n---\n")}`);
  }
  userParts.push(
    `\n请按上述真实经历写出 300～600 字的结语正文，并在最后一行写「【印】两字印文」。`,
  );

  return [
    { role: "system", content: system },
    { role: "user", content: userParts.join("\n\n") },
  ];
}

export function parseEpilogueReply(
  raw: string,
  fallbackSeal = "完",
): { text: string; seal: string } {
  const visible = stripInlineThink(raw).visible.trim();
  if (!visible) {
    throw new Error("AI 没有写出结语正文，请稍后再试。");
  }

  // Handle accidental JSON wrapper if a model returns `{"text":"...","seal":"..."}`
  if (visible.startsWith("{") && visible.endsWith("}")) {
    try {
      const parsed = JSON.parse(visible) as { text?: unknown; epilogue?: unknown; seal?: unknown };
      const bodyRaw = typeof parsed.text === "string"
        ? parsed.text
        : typeof parsed.epilogue === "string"
          ? parsed.epilogue
          : "";
      const cleaned = cleanProseBody(bodyRaw);
      if (cleaned) {
        return {
          text: cleaned,
          seal: normalizeSeal(typeof parsed.seal === "string" ? parsed.seal : undefined, fallbackSeal),
        };
      }
    } catch {
      // Fall through to plain-text parsing
    }
  }

  let body = visible;
  let extractedSeal: string | undefined;
  const sealMatch = body.match(
    /(?:^|\r?\n)\s*(?:【印】|\[印\]|印文\s*[:：]|完结印\s*[:：])\s*([^\r\n]{1,12})\s*$/,
  );
  if (sealMatch) {
    extractedSeal = sealMatch[1]?.trim();
    body = body.slice(0, sealMatch.index).trim();
  }

  const text = cleanProseBody(body);
  if (!text) {
    throw new Error("AI 没有写出结语正文，请稍后再试。");
  }
  return {
    text,
    seal: normalizeSeal(extractedSeal, fallbackSeal),
  };
}
