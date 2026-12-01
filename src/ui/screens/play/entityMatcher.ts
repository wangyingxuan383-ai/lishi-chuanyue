// Inline noun matcher for completed story passages (R44 D1):
// Compiles character names/aliases and non-era codex card names/keys (>= 2 chars,
// excluding protagonist's own name/aliases) into a single longest-first RegExp.
// Keyed by a stable structural signature so `TurnView` memo holds across turns
// when only stats, notes, or attitudes change.
import type { Card, Person, WorldState } from "../../../engine/types";

export interface EntityTarget {
  kind: "person" | "card";
  id: string;
}

export interface EntityHit extends EntityTarget {
  matchedText: string;
}

export interface EntityMatcher {
  signature: string;
  size: number;
  regex: RegExp;
  resolve: (term: string) => EntityTarget | undefined;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function charCount(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

function normalizeTerm(raw: string | undefined | null): string {
  return (raw ?? "").trim();
}

export function entityMatcherSignature(state: WorldState | null | undefined): string {
  if (!state) return "";
  const me = normalizeTerm(state.protagonist?.name);
  const meAliases = (state.protagonist?.aliases ?? []).map(normalizeTerm).filter(Boolean).join(",");
  const peoplePart = state.people
    .map((p) => `${p.id}:${normalizeTerm(p.name)}:${(p.aliases ?? []).map(normalizeTerm).filter(Boolean).join(",")}`)
    .join("|");
  const cardsPart = state.cards
    .filter((c) => c.kind !== "时代")
    .map((c) => `${c.id}:${c.kind}:${normalizeTerm(c.name)}:${(c.keys ?? []).map(normalizeTerm).filter(Boolean).join(",")}`)
    .join("|");
  return `${me}#${meAliases}#${peoplePart}#${cardsPart}`;
}

export function buildEntityMatcher(
  people: Person[],
  cards: Card[],
  protagonist?: { name?: string; aliases?: string[] } | null,
  precomputedSignature?: string,
): EntityMatcher | null {
  const excluded = new Set<string>(["主角", "主角的本事"]);
  const meName = normalizeTerm(protagonist?.name);
  if (meName) {
    excluded.add(meName);
    excluded.add(`${meName}的本事`);
  }
  for (const alias of protagonist?.aliases ?? []) {
    const clean = normalizeTerm(alias);
    if (clean) excluded.add(clean);
  }

  const map = new Map<string, EntityTarget>();
  const register = (raw: string, target: EntityTarget, overwrite = false) => {
    const term = normalizeTerm(raw);
    if (!term || excluded.has(term)) return;
    if (charCount(term) < 2 || charCount(term) > 24) return;
    // Skip strings with whitespace/newlines or punctuation-only fragments
    if (/[\r\n\t，。！？；：、“”‘’「」『』（）()【】[\]<>《》]/.test(term)) return;
    if (!overwrite && map.has(term)) return;
    map.set(term, target);
  };

  // People take priority over cards when sharing an alias/key
  for (const p of people) {
    register(p.name, { kind: "person", id: p.id }, true);
    for (const alias of p.aliases ?? []) {
      register(alias, { kind: "person", id: p.id }, false);
    }
  }

  for (const c of cards) {
    if (c.kind === "时代") continue;
    const cardName = normalizeTerm(c.name);
    if (excluded.has(cardName)) continue;
    register(cardName, { kind: "card", id: c.id }, false);
    for (const key of c.keys ?? []) {
      register(key, { kind: "card", id: c.id }, false);
    }
  }

  if (map.size === 0) return null;

  // Longest terms first so "林晚照" matches as a whole before "林晚"
  const terms = [...map.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b));
  const pattern = terms.map(escapeRegExp).join("|");
  const regex = new RegExp(pattern, "g");
  const signature = precomputedSignature ?? terms.join("|");

  return {
    signature,
    size: map.size,
    regex,
    resolve: (term: string) => map.get(term),
  };
}

/**
 * Splits a single completed paragraph into plain strings and first-occurrence `EntityHit`s.
 * Each distinct entity (`person:id` or `card:id`) is highlighted at most once per paragraph.
 */
export function segmentParagraphEntities(
  text: string,
  matcher: EntityMatcher,
): Array<string | EntityHit> {
  if (!text || matcher.size === 0) return [text];
  const re = new RegExp(matcher.regex.source, "g");
  const seenEntities = new Set<string>();
  const out: Array<string | EntityHit> = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    const matchedText = match[0];
    if (!matchedText) {
      re.lastIndex++;
      continue;
    }
    const target = matcher.resolve(matchedText);
    const entityKey = target ? `${target.kind}:${target.id}` : "";
    if (!target || seenEntities.has(entityKey)) {
      continue;
    }
    seenEntities.add(entityKey);
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }
    out.push({ kind: target.kind, id: target.id, matchedText });
    lastIndex = match.index + matchedText.length;
  }

  if (out.length === 0) return [text];
  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }
  return out;
}
