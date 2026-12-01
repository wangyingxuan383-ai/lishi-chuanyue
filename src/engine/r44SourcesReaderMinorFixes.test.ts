import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { strToU8 } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Platform, StreamEvent, StreamRequest } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import { AppProvider, DEFAULT_READING, type AppValue } from "../ui/app/context";
import { filterExcerptsForWorldRoute } from "../ui/components/ExcerptsSheet";
import { resolveTimelineUpkeepSync } from "../ui/components/Journal";
import { Paginator, buildCoverLeafClone, type PaginatorHandle } from "../ui/components/Paginator";
import { resolveBookSavedPosition, resolveWorldNovelSavedPosition } from "../ui/screens/ReaderScreen";
import { ReaderAskSheet } from "../ui/screens/reader/ReaderAskSheet";
import {
  TTS_MAX_CHUNK_CHARS,
  splitTtsParagraphChunks,
  useReaderTts,
  type ReaderTtsController,
  type UseReaderTtsOptions,
} from "../ui/screens/reader/readerTts";
import { sanitizeArchiveFileTitle } from "./archive";
import { migrate } from "./db/migrate";
import { Repo } from "./db/repo";
import { fallbackEligible, Game } from "./game";
import {
  ChatError,
  classifyChunkError,
  parseChunk,
  retryDecision,
  streamChat,
} from "./llm/chat";
import { buildNovelBook, novelFileName, type NovelBook } from "./novel";
import { getAllBookShelfPrefs, saveWorldNovelToLibrary, updateBookShelfPref } from "./reader/shelf";
import { addReaderHighlight } from "./reader/store";
import { ensureSourceChunkIndex, readBookSection, saveBook } from "./sources/library";
import {
  NOTE_EXCERPT_CAP,
  getNote,
  mentionedChapters,
  newStoryNote,
  noteExcerptWithPriority,
  notesForTurn,
  parseChineseChapterNum,
  renameNote,
  runNote,
  saveNote,
  startNoteUpdate,
} from "./sources/notes";
import { hasPdfMagic, parseBook } from "./sources/parse";
import { chapterLabel, parseChapterNumeral } from "./sources/scope";
import type { SourceBook } from "./sources/types";
import { sampleState } from "./testing/fixtures";
import type { TimelineEvent } from "./types";
import { parsePlayerRevision, type PlayerRevisionRequest } from "./writing/assist";

// ---------------------------------------------------------------------------
// Minimal layout-aware DOM harness for React 19 components in Node Vitest
// ---------------------------------------------------------------------------
const COL_W = 360;
const COL_H = 640;
const COL_GAP = 48;
const STRIDE = COL_W + COL_GAP;

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON() {
      return this;
    },
  } as DOMRect;
}

class FakeNode {
  nodeType = 1;
  parentNode: FakeElement | null = null;
  ownerDocument: unknown = null;
  get parentElement(): FakeElement | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
}

class FakeText extends FakeNode {
  override nodeType = 3;
  nodeName = "#text";
  data: string;
  constructor(text: string, doc: unknown) {
    super();
    this.data = String(text);
    this.ownerDocument = doc;
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v);
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v);
  }
}

function matchesSimpleSelector(el: FakeElement, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  if (s.includes(",")) {
    return s.split(",").some((part) => matchesSimpleSelector(el, part));
  }
  const attrVal = /^\[([a-zA-Z0-9_-]+)="((?:\\.|[^"\\])*)"\]$/.exec(s);
  if (attrVal) {
    return el.getAttribute(attrVal[1]!) === attrVal[2]!.replace(/\\(.)/g, "$1");
  }
  const attrOnly = /^\[([a-zA-Z0-9_-]+)\]$/.exec(s);
  if (attrOnly) {
    return el.hasAttribute(attrOnly[1]!);
  }
  if (s.startsWith(".")) {
    return el.className.split(/\s+/).includes(s.slice(1));
  }
  return el.tagName.toLowerCase() === s.toLowerCase();
}

class FakeElement extends FakeNode {
  override nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: Record<string, string> = {};
  childNodes: FakeNode[] = [];
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Set<EventListener>>();
  scrollLeft = 0;
  scrollTop = 0;
  tabIndex = 0;
  isContentEditable = false;
  disabled = false;
  value = "";
  dataset: Record<string, string> = {};

  constructor(tag: string, doc: unknown) {
    super();
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.ownerDocument = doc;
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.setAttribute("class", String(v));
  }
  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(v: string) {
    this.setAttribute("id", String(v));
  }

  private syncDataset(name: string, val: string | null) {
    if (!name.startsWith("data-")) return;
    const camel = name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    if (val === null) delete this.dataset[camel];
    else this.dataset[camel] = val;
  }

  setAttribute(name: string, val: string) {
    const str = String(val);
    this.attrs.set(name, str);
    if (name === "disabled") this.disabled = true;
    this.syncDataset(name, str);
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
    if (name === "disabled") this.disabled = false;
    this.syncDataset(name, null);
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!refNode) {
      this.childNodes.push(child);
      return child;
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  replaceChildren(...nodes: FakeNode[]) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    for (const n of nodes) this.appendChild(n);
  }
  cloneNode(deep = false): FakeElement {
    const copy = new FakeElement(this.tagName, this.ownerDocument);
    for (const [k, v] of this.attrs) copy.setAttribute(k, v);
    copy.style = { ...this.style };
    if (deep) {
      for (const c of this.childNodes) {
        if (c instanceof FakeElement) copy.appendChild(c.cloneNode(true));
        else if (c instanceof FakeText) copy.appendChild(new FakeText(c.data, this.ownerDocument));
      }
    }
    return copy;
  }
  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (matchesSimpleSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  focus() {}

  get textContent(): string {
    return this.childNodes
      .map((c) => (c instanceof FakeText ? c.data : c instanceof FakeElement ? c.textContent : ""))
      .join("");
  }
  set textContent(v: string) {
    this.replaceChildren();
    if (v) this.appendChild(new FakeText(String(v), this.ownerDocument));
  }

  addEventListener(type: string, fn: EventListener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: EventListener) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: Event): boolean {
    this.listeners.get(ev.type)?.forEach((fn) => fn(ev));
    return true;
  }

  querySelectorAll<T = FakeElement>(selector: string): T[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const c of node.childNodes) {
        if (c instanceof FakeElement) {
          if (matchesSimpleSelector(c, selector)) out.push(c);
          visit(c);
        }
      }
    };
    visit(this);
    return out as unknown as T[];
  }
  querySelector<T = FakeElement>(selector: string): T | null {
    return this.querySelectorAll<T>(selector)[0] ?? null;
  }

  get clientWidth(): number {
    return COL_W;
  }
  get clientHeight(): number {
    return COL_H;
  }
  get scrollWidth(): number {
    if (this.className.includes("paged-columns")) {
      const explicitMax = this.getAttribute("data-test-total-pages");
      if (explicitMax) return Math.max(0, Number(explicitMax) - 1) * STRIDE + COL_W;
      let maxPage = 0;
      for (const el of this.querySelectorAll<FakeElement>("[data-test-pages]")) {
        const raw = el.getAttribute("data-test-pages") ?? "0";
        for (const p of raw.split(",")) {
          const n = Number(p.trim());
          if (Number.isFinite(n) && n > maxPage) maxPage = n;
        }
      }
      return maxPage * STRIDE + COL_W;
    }
    return COL_W;
  }

  getClientRects(): DOMRect[] {
    const pagesAttr = this.getAttribute("data-test-pages");
    if (pagesAttr) {
      const nums = pagesAttr
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n));
      if (nums.length > 0) {
        const rawTop = Number(this.getAttribute("data-test-top") ?? 16);
        const rawBottom = Number(this.getAttribute("data-test-bottom") ?? COL_H - 16);
        return nums.map((colIdx) => makeRect(colIdx * STRIDE, rawTop, COL_W, rawBottom - rawTop));
      }
    }
    return [this.getBoundingClientRect()];
  }

  getBoundingClientRect(): DOMRect {
    const pagesAttr = this.getAttribute("data-test-pages");
    if (pagesAttr) {
      const rects = this.getClientRects();
      if (rects.length > 0) return rects[0]!;
    }
    return makeRect(0, 0, COL_W, COL_H);
  }
}

function installDomEnv() {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const winListeners = new Map<string, Set<EventListener>>();
  const docListeners = new Map<string, Set<EventListener>>();

  const fakeWin: Record<string, unknown> = {
    innerWidth: 390,
    innerHeight: 844,
    HTMLIFrameElement: class FakeIframe {},
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    getSelection: () => ({ isCollapsed: true, rangeCount: 0, toString: () => "", removeAllRanges: () => {} }),
    addEventListener(type: string, fn: EventListener) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: Event) {
      winListeners.get(ev.type)?.forEach((fn) => fn(ev));
      return true;
    },
  };

  const docEl = new FakeElement("html", null);
  const bodyEl = new FakeElement("body", null);
  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    visibilityState: "visible",
    defaultView: fakeWin,
    activeElement: null,
    fonts: { ready: Promise.resolve() },
    documentElement: docEl,
    body: bodyEl,
    createElement(tag: string) {
      return new FakeElement(tag, fakeDoc);
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag, fakeDoc);
    },
    createTextNode(text: string) {
      return new FakeText(text, fakeDoc);
    },
    querySelector(sel: string) {
      return bodyEl.querySelector(sel);
    },
    querySelectorAll(sel: string) {
      return bodyEl.querySelectorAll(sel);
    },
    addEventListener(type: string, fn: EventListener) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      docListeners.get(type)?.delete(fn);
    },
  };
  docEl.ownerDocument = fakeDoc;
  bodyEl.ownerDocument = fakeDoc;
  docEl.appendChild(bodyEl);

  const container = new FakeElement("div", fakeDoc);
  bodyEl.appendChild(container);

  vi.stubGlobal("window", fakeWin);
  vi.stubGlobal("document", fakeDoc);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("getComputedStyle", () => ({
    paddingLeft: "0px",
    paddingRight: "0px",
    paddingTop: "0px",
    paddingBottom: "0px",
  }));
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});

  return { container: container as unknown as HTMLElement, body: bodyEl, fakeWin };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setupDb() {
  const platform = await createMemoryPlatform();
  await migrate(platform);
  const repo = new Repo(platform);
  return { platform, repo };
}

// ===========================================================================
// 1. R44 H1 (TS side): noteExcerptWithPriority & NoteBrief.priorityOrder
// ===========================================================================
describe("R44 H1 (TS side): noteExcerptWithPriority & notesForTurn priorityOrder", () => {
  it("keeps latest chapters of a 6,000-char story plot note in chronological order and orders priorityOrder newest-first", async () => {
    const { repo } = await setupDb();
    const { world } = await repo.createWorld({
      title: "长局主线测试",
      eraId: "free",
      opening: { parentId: null, kind: "opening", narrative: "开场。", state: sampleState() },
    });

    // Build a ~6,200-char story plot note spanning 30 chapters (~205 chars each)
    const chapterLines = Array.from({ length: 30 }, (_, idx) => {
      const ch = idx + 1;
      return `第${ch}章纪要（第 ${(ch - 1) * 12 + 1}～${ch * 12} 回合）：主角在第${ch}阶段历练破局，${"山高水长风云变幻前尘往事历历在目".repeat(10)}【第${ch}章关键尾标】`;
    });
    const longPlot = `【部分札记】前段按章合并\n\n${chapterLines.join("\n\n")}`;
    expect(longPlot.length).toBeGreaterThan(6000);

    const excerpted = noteExcerptWithPriority(longPlot, Infinity, "", true, false);
    expect(excerpted.content.length).toBeLessThanOrEqual(NOTE_EXCERPT_CAP);
    expect(excerpted.content).toContain("【第30章关键尾标】");

    const lines = excerpted.content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines[0]).toBe("【部分札记】前段按章合并");
    expect(lines.at(-1)).toContain("【第30章关键尾标】");

    // Chronological order in `content`
    const chapterNumsInContent = lines
      .slice(1)
      .map((l) => Number(/^第(\d+)章/.exec(l)?.[1] ?? 0));
    expect(chapterNumsInContent).toEqual([...chapterNumsInContent].sort((a, b) => a - b));

    // `priorityOrder` is a permutation of 0..lines.length-1 with notice (0) first, then newest line (lines.length-1) down to oldest (1)
    expect(excerpted.priorityOrder).toHaveLength(lines.length);
    expect([...excerpted.priorityOrder].sort((a, b) => a - b)).toEqual(
      Array.from({ length: lines.length }, (_, i) => i),
    );
    expect(excerpted.priorityOrder[0]).toBe(0);
    expect(excerpted.priorityOrder[1]).toBe(lines.length - 1);
    expect(excerpted.priorityOrder.at(-1)).toBe(1);

    // Simulate Rust `writing_context.rs` trimming down to a tight ~1,000-char `story_share` by dropping from the tail of `priorityOrder`:
    const keepSet = new Set<number>();
    let usedChars = 0;
    for (const lineIdx of excerpted.priorityOrder) {
      const candidateLen = lines[lineIdx]!.length + 1;
      if (usedChars + candidateLen <= 1000 || keepSet.size === 0) {
        keepSet.add(lineIdx);
        usedChars += candidateLen;
      }
    }
    const rustTrimmed = lines.filter((_, idx) => keepSet.has(idx)).join("\n");
    expect(rustTrimmed).toContain("【第30章关键尾标】");

    // Verify `notesForTurn` attaches `priorityOrder` even when `content.length <= cap`
    const shortNote = {
      ...newStoryNote(world.id, "plot", { from: 0, to: 12 }, "主线梗概"),
      status: "done" as const,
      content: "第一阶段：初到长安。\n\n第二阶段：西市结识裴十二。\n\n第三阶段：夜探平康坊破获密信。",
    };
    await saveNote(repo, shortNote);
    const briefs = await notesForTurn(repo, null, world.id, "下一步行动");
    expect(briefs).toHaveLength(1);
    expect(briefs[0]!.priorityOrder).toEqual([2, 1, 0]);
  });
});

// ===========================================================================
// 2. R43 A10: Mid-stream SSE error classification & cached token parsing
// ===========================================================================
describe("R43 A10: Mid-stream SSE error payload classification & cached tokens", () => {
  function fakeStreamPlatform(events: StreamEvent[]): Platform {
    return {
      llm: {
        async stream(_req: StreamRequest, onEvent: (ev: StreamEvent) => void) {
          queueMicrotask(() => events.forEach(onEvent));
          return "s-a10";
        },
        cancel: async () => {},
      },
    } as unknown as Platform;
  }

  it("does NOT classify deterministic moderation, auth, quota, or 400 errors as retryable 'stream'", async () => {
    expect(
      classifyChunkError({
        code: "content_filter",
        type: "invalid_request_error",
        message: "Output blocked by content moderation policy",
      }).kind,
    ).toBe("refused");

    expect(
      classifyChunkError({
        code: "invalid_api_key",
        status: 401,
        message: "Incorrect API key provided",
      }),
    ).toMatchObject({ kind: "auth", status: 401 });

    expect(
      classifyChunkError({
        code: "insufficient_quota",
        type: "insufficient_quota",
        message: "You exceeded your current quota, please check your billing details.",
      }).kind,
    ).toBe("quota");

    expect(
      classifyChunkError({
        type: "invalid_request_error",
        status: 400,
        message: "Unsupported parameter: foo",
      }),
    ).toMatchObject({ kind: "http", status: 400 });

    // Stream test: mid-stream content_filter after partial text must fail with kind="refused", NOT retry or fallback!
    const handle = streamChat(
      fakeStreamPlatform([
        { type: "open", status: 200 },
        { type: "data", data: JSON.stringify({ choices: [{ delta: { content: "半截正文" } }] }) },
        {
          type: "data",
          data: JSON.stringify({
            error: { code: "data_inspection_failed", message: "Input or output contains sensitive content" },
          }),
        },
        { type: "done" },
      ]),
      { slot: "main", url: "https://x.invalid/v1/chat/completions", model: "m", messages: [] },
    );
    const err = await handle.result.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChatError);
    expect(err).toMatchObject({ kind: "refused", partial: "半截正文" });
    expect(retryDecision(err, 1, []).retry).toBe(false);
    expect(fallbackEligible(err)).toBe(false);

    // Genuine transient mid-stream 503 / disconnect still classifies as "stream" and retries once
    const transientErr = await streamChat(
      fakeStreamPlatform([
        { type: "open", status: 200 },
        { type: "data", data: JSON.stringify({ error: { status: 503, message: "Upstream overloaded" } }) },
      ]),
      { slot: "main", url: "https://x.invalid/v1/chat/completions", model: "m", messages: [] },
    ).result.catch((e: unknown) => e);
    expect(transientErr).toMatchObject({ kind: "stream", status: 503 });
    expect(retryDecision(transientErr, 1, []).retry).toBe(true);
    expect(fallbackEligible(transientErr)).toBe(true);
  });

  it("parses prompt_tokens_details.cached_tokens and cache_read_input_tokens into ChatUsage", () => {
    const openAiChunk = parseChunk(
      JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 1200, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 960 } },
      }),
    );
    expect(openAiChunk?.usage).toEqual({ promptTokens: 1200, completionTokens: 80, cachedTokens: 960 });

    const anthropicRelayChunk = parseChunk(
      JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 800, completion_tokens: 40, cache_read_input_tokens: 600 },
      }),
    );
    expect(anthropicRelayChunk?.usage).toEqual({ promptTokens: 800, completionTokens: 40, cachedTokens: 600 });
  });
});

// ===========================================================================
// 3. R43 A12: parsePlayerRevision rejects unintended empty span replacements
// ===========================================================================
describe("R43 A12: parsePlayerRevision rejects empty span replacement unless deletion was requested", () => {
  const original = "第一段：清晨踏入西市。\n\n第二段：你握着匕首演练剑式。\n\n第三段：暮色四合归家。";
  const secondStart = original.indexOf("第二段");
  const secondEnd = secondStart + "第二段：你握着匕首演练剑式。".length;
  const baseAnchor = { worldId: "w", lineId: "l", headId: "h", nodeId: "n", original };

  it("returns null when model returns empty replacement for a non-delete revision request", () => {
    const req: PlayerRevisionRequest = {
      anchor: baseAnchor,
      range: { start: secondStart, end: secondEnd },
      hint: "把匕首改成短剑",
    };
    expect(parsePlayerRevision(JSON.stringify({ replacement: "", note: "误返空串" }), req, null)).toBeNull();
    expect(parsePlayerRevision(JSON.stringify({ replacement: "   ", note: "空白" }), req, null)).toBeNull();
  });

  it("still permits deleting a sub-paragraph when the player explicitly asks to delete it", () => {
    const delReq: PlayerRevisionRequest = {
      anchor: baseAnchor,
      range: { start: secondStart, end: secondEnd },
      hint: "把这一段删掉",
    };
    const preview = parsePlayerRevision(JSON.stringify({ replacement: "", note: "已删去第二段" }), delReq, null);
    expect(preview).not.toBeNull();
    expect(preview!.narrative).toBe("第一段：清晨踏入西市。\n\n第三段：暮色四合归家。");
  });
});

// ===========================================================================
// 4. R43 C10: Concurrent renameNote during runNote is never overwritten
// ===========================================================================
describe("R43 C10: runNote preserves player's concurrent renameNote title", () => {
  it("keeps custom title renamed mid-run during story note update with syncTitle=true", async () => {
    const { repo } = await setupDb();
    const state = sampleState();
    const { world, node: opening, line } = await repo.createWorld({
      title: "贞观长歌",
      eraId: "free",
      opening: { parentId: null, kind: "opening", narrative: "开场初至长安。", state },
    });
    const t1 = await repo.appendNode(world.id, line.id, {
      parentId: opening.id,
      kind: "turn",
      actionMode: "do",
      actionText: "访友",
      narrative: "第一回拜访故人。",
      state,
    });
    await repo.appendNode(world.id, line.id, {
      parentId: t1.id,
      kind: "turn",
      actionMode: "do",
      actionText: "夜谈",
      narrative: "第二回秉烛夜谈。",
      state,
    });

    const v0 = {
      ...newStoryNote(world.id, "plot", { from: 0, to: 1, toNode: t1.id }, "主线（开场～第 1 回合）"),
      status: "done" as const,
      model: "aux-m",
      content: "初到长安并访故人（第1回合）。",
    };
    await saveNote(repo, v0);
    const updating = startNoteUpdate(v0, 2, true);
    await saveNote(repo, updating, true);

    const finished = await runNote(
      repo,
      updating,
      world.title,
      {
        model: "aux-m",
        async call(messages) {
          const joined = messages.map((m) => m.content).join("\n");
          if (joined.includes("【原札记】")) {
            // Player renames the note right before final merge finishes!
            await renameNote(repo, updating.id, "我亲手起的本局总纲名");
            return "【标题】主线（开场～第 2 回合）\n初到长安访友并秉烛夜谈（第1～2回合）。";
          }
          return "第二回秉烛夜谈（第2回合）。";
        },
      },
      new AbortController().signal,
      () => {},
    );

    expect(finished.status).toBe("done");
    expect(finished.title).toBe("我亲手起的本局总纲名");
    const inDb = await getNote(repo, updating.id);
    expect(inDb?.title).toBe("我亲手起的本局总纲名");
  });
});

// ===========================================================================
// 5–9. R43 C11, C12, C13, C14, C15: Sources, Parse, Scope, Archive, Library
// ===========================================================================
describe("R43 C11–C15: PDF magic, page label regex, positional CN numerals, Windows stems & read-only index", () => {
  it("C11: TXT novel mentioning %PDF-1.4 in prose is parsed as TXT, while real PDF headers still match", async () => {
    const { platform } = await setupDb();
    let pdfExtractCalled = false;
    platform.files.extractPdf = async () => {
      pdfExtractCalled = true;
      return { pages: ["wrong"], headings: [] };
    };

    const txtContent = "第一章 档案室奇遇\n\n他在旧电脑十六进制编辑器里看见了 %PDF-1.4 的文件头字样，心中一动。";
    const bytes = strToU8(txtContent);
    expect(hasPdfMagic(bytes, "novel.txt")).toBe(false);
    expect(hasPdfMagic(strToU8("%PDF-1.7\n..."), "doc.bin")).toBe(true);
    expect(hasPdfMagic(new Uint8Array([0xef, 0xbb, 0xbf, 0x20, 0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]), "a.pdf")).toBe(true);

    const parsed = await parseBook({ name: "novel.txt", bytes }, platform);
    expect(pdfExtractCalled).toBe(false);
    expect(parsed.format).toBe("txt");
    expect(parsed.sections[0]?.text).toContain("%PDF-1.4");
  });

  it("C12: chapterLabel does not prepend redundant '第 N 节 ·' to PDF titles ending in '第 N 页' after Chinese", () => {
    expect(chapterLabel(2, "目录 第 3 页")).toBe("目录 第 3 页");
    expect(chapterLabel(4, "附录一第12页")).toBe("附录一第12页");
    expect(chapterLabel(0, "前言 · 第 1 页")).toBe("前言 · 第 1 页");
    expect(chapterLabel(2, "渡口风波")).toBe("第 3 节 · 渡口风波");
  });

  it("C13: parses positional Chinese numerals (一〇五 -> 105, 二零三 -> 203, 一零零八 -> 1008) consistently", () => {
    expect(parseChineseChapterNum("一〇五")).toBe(105);
    expect(parseChineseChapterNum("二零三")).toBe(203);
    expect(parseChineseChapterNum("一零零八")).toBe(1008);
    expect(parseChapterNumeral("第一〇五章")).toBe(105);
    expect(parseChapterNumeral("第零章")).toBe(0);
    expect(parseChapterNumeral("第一百零五章")).toBe(105);
    // `mentionedChapters` returns 0-based section indices
    expect(mentionedChapters("见第一〇五章与第 二零三～二零五 章")).toEqual([104, 202, 204]);
  });

  it("C14: sanitizes Windows reserved device stems with extensions and preserves UTF-16 surrogate pairs", () => {
    expect(sanitizeArchiveFileTitle("aux.备份")).toBe("_aux.备份");
    expect(sanitizeArchiveFileTitle("CON.v2")).toBe("_CON.v2");
    expect(sanitizeArchiveFileTitle("com1.草稿")).toBe("_com1.草稿");
    expect(novelFileName("aux.备份", "epub")).toBe("_aux.备份.epub");
    expect(novelFileName("NUL", "txt")).toBe("_NUL.txt");

    // 119 BMP chars + surrogate pair "🐉" (\uD83D\uDC09) + extra -> must keep whole "🐉" without lone surrogate!
    const withDragon = `${"汉".repeat(119)}🐉尾部超长文字`;
    const safeArchive = sanitizeArchiveFileTitle(withDragon);
    expect(Array.from(safeArchive)).toHaveLength(120);
    expect(safeArchive.endsWith("🐉")).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(safeArchive)).toBe(false);

    // Lone surrogate in input is stripped cleanly
    const withLone = sanitizeArchiveFileTitle("长安\uD800夜雨");
    expect(withLone).toBe("长安夜雨");
  });

  it("C15: readBookSection stays working during SQLite maintenance lock and skips CREATE INDEX once indexed", async () => {
    const { platform, repo } = await setupDb();
    await saveBook(repo, {
      id: "c15-book",
      title: "维护期可读测试",
      format: "txt",
      createdAt: new Date().toISOString(),
      sections: [{ title: "第一章", text: "风雪夜归人。" }],
    });

    // Simulate a fresh Platform wrapper pointing to the same DB while backup maintenance blocks `sql.batch` writes:
    let batchCalls = 0;
    let maintenanceLocked = true;
    const wrappedPlatform: Platform = {
      ...platform,
      sql: {
        ...platform.sql,
        async query(sql, params) {
          if (maintenanceLocked && sql.includes("sqlite_master")) {
            // Simulate index not yet created while DB is in maintenance mode
            return [{ name: "source_chunks", type: "table" }];
          }
          return platform.sql.query(sql, params);
        },
        async batch(stmts) {
          batchCalls++;
          if (maintenanceLocked) {
            throw new Error("数据库正在维护，请稍候再试");
          }
          return platform.sql.batch(stmts);
        },
      },
    };
    const wrappedRepo = new Repo(wrappedPlatform);

    // Read succeeds even though `CREATE INDEX` batch threw "正在维护"!
    const sec = await readBookSection(wrappedRepo, "c15-book", 0);
    expect(sec?.text).toBe("风雪夜归人。");
    expect(batchCalls).toBe(1);

    // Once maintenance finishes and index exists in sqlite_master, subsequent calls do ZERO `sql.batch` writes!
    maintenanceLocked = false;
    await ensureSourceChunkIndex(wrappedPlatform);
    const batchAfterCreate = batchCalls;
    await readBookSection(wrappedRepo, "c15-book", 0);
    await readBookSection(wrappedRepo, "c15-book", 0);
    expect(batchCalls).toBe(batchAfterCreate);
  });
});

// ===========================================================================
// 10. R43 D12: Journal timeline upkeep merge vs same-event conflict detection
// ===========================================================================
describe("R43 D12: resolveTimelineUpkeepSync protects AI upkeep corrections on the same timeline event", () => {
  const evA: TimelineEvent = {
    id: "ev-a",
    date: "天宝十四载十一月",
    atMinute: 14400,
    title: "渔阳鼙鼓动地来",
    kind: "固定",
    source: "AI",
  };
  const evB: TimelineEvent = {
    id: "ev-b",
    date: "天宝十五载六月",
    atMinute: 30000,
    title: "潼关失守",
    kind: "可变",
    source: "AI",
  };

  it("allows advancing expectedHeadId when upkeep only added/edited OTHER timeline events", () => {
    expect(resolveTimelineUpkeepSync(evA, [evA, evB])).toEqual({ kind: "safe", targetEvent: evA });
    expect(resolveTimelineUpkeepSync(null, [evA, evB])).toEqual({ kind: "safe", targetEvent: null });
  });

  it("flags 'modified' or 'removed' when upkeep changed or deleted the exact event open in EventSheet", () => {
    const correctedA: TimelineEvent = { ...evA, date: "天宝十四载十月", atMinute: 12000 };
    expect(resolveTimelineUpkeepSync(evA, [correctedA, evB])).toEqual({
      kind: "modified",
      latestEvent: correctedA,
    });
    expect(resolveTimelineUpkeepSync(evA, [evB])).toEqual({ kind: "removed" });
  });
});

// ===========================================================================
// 11–18. R43 G13, G14, G15, G16, G17, G18, G19, G20: Reader, Shelf, Novel & TTS
// ===========================================================================
describe("R43 G13–G20: Novel appendix numbering, cover clone, shelf races, paged restore, TTS chunking, cleared author, excerpts cache & ask lock", () => {
  it("G13: keeps Appendix chapter numbering aligned with body chapters when auto and saved chapters mix", async () => {
    const { repo } = await setupDb();
    const base = sampleState();
    const { world, node: opening, line } = await repo.createWorld({
      title: "章回混排录",
      eraId: "tang-748",
      opening: { parentId: null, kind: "opening", narrative: "楔子：风起陇右。", state: base },
    });

    const nodes = [];
    let parentId = opening.id;
    for (let i = 1; i <= 18; i++) {
      const n = await repo.appendNode(world.id, line.id, {
        parentId,
        kind: "turn",
        actionMode: "do",
        actionText: `第${i}动`,
        narrative: `第${i}回正文：塞上秋风悲画角。`,
        state: { ...base, time: { ...base.time, elapsedMinutes: i * 60 } },
      });
      nodes.push(n);
      parentId = n.id;
    }

    // Only turns 7..12 have an AI-saved Chapter (`第二回`), while turns 1..6 (`第一回`) and 13..18 (`第三回`) are auto-chaptered!
    await repo.addChapter({
      worldId: world.id,
      firstNodeId: nodes[6]!.id,
      lastNodeId: nodes[11]!.id,
      title: "陇右夜雪",
      gist: "主角夜宿驿站听闻军情。",
      summary: "主角夜宿驿站听闻军情。",
      model: null,
      promptVersion: null,
    });

    const novel = (await buildNovelBook(repo, world.id, { chapterEvery: 6 }))!;
    const bodyChapters = novel.sections.filter((s) => s.kind === "chapter");
    expect(bodyChapters.map((s) => s.chapterNumber)).toEqual([1, 2, 3]);
    expect(bodyChapters[1]!.title).toBe("第二回 · 陇右夜雪");

    const appendix = novel.sections.find((s) => s.kind === "appendix")!;
    const recapTexts = appendix.paragraphs.map((p) => p.text);
    // All 3 chapters appear in order, and "陇右夜雪" is numbered 第二回 (NOT 第一回!)
    expect(recapTexts.some((t) => t.startsWith(bodyChapters[0]!.title))).toBe(true);
    expect(recapTexts.some((t) => t.startsWith("第二回 · 陇右夜雪") && t.includes("主角夜宿驿站听闻军情"))).toBe(true);
    expect(recapTexts.some((t) => t.startsWith(bodyChapters[2]!.title))).toBe(true);
    expect(recapTexts.some((t) => t.startsWith("第一回 · 陇右夜雪"))).toBe(false);
  });

  it("G14: buildCoverLeafClone clones only the target page's paragraphs instead of 1,500 chapter paragraphs", () => {
    const { body } = installDomEnv();
    const doc = body.ownerDocument;
    const source = new FakeElement("div", doc);
    source.className = "paged-columns";
    const prose = new FakeElement("div", doc);
    prose.className = "reader-prose";
    source.appendChild(prose);

    // 1,500 paragraphs, 5 paragraphs per page across 300 pages (0..299)
    for (let i = 0; i < 1500; i++) {
      const p = new FakeElement("p", doc);
      const pageIdx = Math.floor(i / 5);
      const slot = i % 5;
      p.setAttribute("id", `orig-p-${i}`);
      p.setAttribute("data-para-index", String(i));
      p.setAttribute("data-test-pages", String(pageIdx));
      p.setAttribute("data-test-top", String(slot * 120));
      p.setAttribute("data-test-bottom", String(slot * 120 + 100));
      p.textContent = `第${i}段正文内容`;
      prose.appendChild(p);
    }

    const leafClone = buildCoverLeafClone(source as unknown as HTMLDivElement, 150, COL_W, COL_H);
    const clonedParas = (leafClone as unknown as FakeElement).querySelectorAll<FakeElement>("p");
    expect(clonedParas.length).toBe(5);
    expect(clonedParas[0]!.textContent).toBe("第750段正文内容");
    expect(clonedParas[4]!.textContent).toBe("第754段正文内容");
    // Accessibility/id attributes stripped from clone
    expect(clonedParas[0]!.hasAttribute("id")).toBe(false);
    expect(clonedParas[0]!.hasAttribute("data-para-index")).toBe(false);
    expect(leafClone.style.transform).toBe("translate3d(0px, 0, 0)");
  });

  it("G15 & G18: serializes concurrent shelf preference updates and preserves explicitly cleared author ('') on recompile", async () => {
    const { repo } = await setupDb();
    const base = sampleState();
    base.protagonist.name = "沈砚";
    const { world, node: opening, line } = await repo.createWorld({
      title: "汴京风华录",
      eraId: "free",
      opening: { parentId: null, kind: "opening", narrative: "州桥夜市灯火如昼。", state: base },
    });
    await repo.appendNode(world.id, line.id, {
      parentId: opening.id,
      kind: "turn",
      actionMode: "do",
      actionText: "漫步",
      narrative: "你沿着御街缓步而行。",
      state: base,
    });

    // G15: Fire 4 concurrent partial updates against the same & sibling book IDs
    await Promise.all([
      updateBookShelfPref(repo, "b-1", { pinned: true }),
      updateBookShelfPref(repo, "b-1", { coverTone: 5 }),
      updateBookShelfPref(repo, "b-1", { finished: true, author: "司马迁" }),
      updateBookShelfPref(repo, "b-2", { pinned: true, coverTone: 2 }),
    ]);
    const prefs = await getAllBookShelfPrefs(repo);
    expect(prefs["b-1"]).toMatchObject({
      pinned: true,
      coverTone: 5,
      finished: true,
      author: "司马迁",
    });
    expect(prefs["b-2"]).toMatchObject({
      pinned: true,
      coverTone: 2,
    });

    // G18: Compile world novel -> clear author to "" -> recompile -> author MUST stay ""!
    const firstCompile = await saveWorldNovelToLibrary(repo, world.id);
    expect((await getAllBookShelfPrefs(repo))[firstCompile.bookId]?.author).toContain("沈砚");

    await updateBookShelfPref(repo, firstCompile.bookId, { author: "" });
    expect((await getAllBookShelfPrefs(repo))[firstCompile.bookId]?.author).toBe("");

    const secondCompile = await saveWorldNovelToLibrary(repo, world.id);
    expect(secondCompile.bookId).toBe(firstCompile.bookId);
    expect((await getAllBookShelfPrefs(repo))[secondCompile.bookId]?.author).toBe("");
  });

  it("G16: Paginator restores scroll-mode saved progress and font-rescaled paged progress without dropping to page 0", async () => {
    const { container } = installDomEnv();
    const root = createRoot(container);
    let handle: PaginatorHandle | null = null;

    // 10 pages (0..9), 1 paragraph per page
    const renderBookPages = (props: {
      sectionKey: string;
      initialPage: number;
      fallbackSelector: string | null;
      initialRatio: number | null;
      totalPagesCount?: number;
      para6Page?: number;
    }) => {
      const total = props.totalPagesCount ?? 10;
      const p6Page = props.para6Page ?? 6;
      return createElement(Paginator, {
        ref: (h: PaginatorHandle | null) => {
          handle = h;
        },
        sectionKey: props.sectionKey,
        contentKey: `${props.sectionKey}:${total}`,
        initialPage: props.initialPage,
        fallbackSelector: props.fallbackSelector,
        initialRatio: props.initialRatio,
        pageTurnAnim: "none",
        children: Array.from({ length: 10 }, (_, idx) =>
          createElement(
            "p",
            {
              key: idx,
              "data-para-index": String(idx),
              "data-test-pages": String(idx === 6 ? p6Page : Math.min(total - 1, idx)),
            },
            `第${idx}段文字`,
          ),
        ),
      });
    };

    try {
      // 1. Progress saved in scroll mode (`pageIndex: 0`, `scrollRatio: 0.62`, `anchorText` matching para 6)
      const bookPos = resolveBookSavedPosition(
        Array.from({ length: 10 }, (_, idx) => `第${idx}段文字`),
        { sectionIndex: 0, pageIndex: 0, scrollRatio: 0.62, anchorText: "第6段文字" },
        0,
      );
      expect(bookPos.fallbackSelector).toBe('[data-para-index="6"]');

      await act(async () => {
        root.render(
          renderBookPages({
            sectionKey: "sec-scroll-anchor",
            initialPage: bookPos.entryPage,
            fallbackSelector: bookPos.fallbackSelector,
            initialRatio: bookPos.entryRatio,
          }),
        );
      });
      expect(handle!.page).toBe(6);

      // 2. Scroll-mode progress with no matching anchorText falls back to `Math.round(ratio * (pageCount - 1))`
      await act(async () => {
        root.render(
          renderBookPages({
            sectionKey: "sec-scroll-ratio-only",
            initialPage: 0,
            fallbackSelector: null,
            initialRatio: 0.78,
          }),
        );
      });
      expect(handle!.page).toBe(Math.round(0.78 * 9)); // 7, NOT 0!

      // 3. Paged-mode progress saved before font-size increase (`pageIndex: 4` of 8 -> `ratio: 0.57`, now 20 pages where para 6 sits at page 12)
      const novelFake = {
        sections: [
          {
            index: 0,
            kind: "chapter",
            title: "第一回",
            chars: 1000,
            paragraphs: Array.from({ length: 10 }, (_, idx) => ({
              kind: "prose" as const,
              text: `第${idx}段文字内容充实`,
              nodeId: `n-${idx}`,
            })),
          },
        ],
      } as unknown as NovelBook;
      const wnPos = resolveWorldNovelSavedPosition(novelFake, {
        sectionIndex: 0,
        pageIndex: 4,
        scrollRatio: 0.6,
        anchorText: "第6段文字",
        nodeId: "n-6",
      });
      expect(wnPos.fallbackSelector).toBe('[data-para-index="6"]');

      await act(async () => {
        root.render(
          renderBookPages({
            sectionKey: "sec-rescaled-font",
            initialPage: 4,
            fallbackSelector: wnPos.fallbackSelector,
            initialRatio: 0.6,
            totalPagesCount: 20,
            para6Page: 12,
          }),
        );
      });
      expect(handle!.page).toBe(12);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("G17: splits >4,000-char paragraphs at sentence boundaries and plays all sub-utterances before advancing", async () => {
    const { container, fakeWin } = installDomEnv();
    const longPara = Array.from(
      { length: 90 },
      (_, i) => `第${i + 1}句：春风吹度玉门关，铁马冰河入梦来，万家灯火映长安。`,
    ).join("");
    expect(longPara.length).toBeGreaterThan(2400);

    const chunks = splitTtsParagraphChunks(longPara, 1000);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(1000);
      expect(c.endsWith("。")).toBe(true);
    }
    expect(chunks.join("")).toBe(longPara);
    expect(splitTtsParagraphChunks(longPara).every((c) => c.length <= TTS_MAX_CHUNK_CHARS)).toBe(true);

    // Mount `useReaderTts` on Android platform and verify sequential sub-utterances keep `speakingIndex === 0`
    const basePlatform = await createMemoryPlatform();
    const spokenCalls: Array<{ utteranceId: string; text: string }> = [];
    const androidPlatform: Platform = {
      ...basePlatform,
      name: "android",
      system: {
        ...basePlatform.system,
        async ttsSpeak(args) {
          spokenCalls.push({ utteranceId: args.utteranceId, text: args.text });
          return true;
        },
        async ttsStop() {},
      },
    };

    const paragraphs = [
      { kind: "prose", text: Array.from({ length: 220 }, (_, i) => `长段第${i + 1}句：千里江陵一日还，两岸猿声啼不住。`).join("") },
      { kind: "prose", text: "第二段短句收尾。" },
    ];
    expect(paragraphs[0]!.text.length).toBeGreaterThan(4200);

    let ctrl!: ReaderTtsController;
    const focusHistory: number[] = [];
    const root = createRoot(container);
    function Harness(p: UseReaderTtsOptions) {
      ctrl = useReaderTts(p);
      return null;
    }

    try {
      await act(async () => {
        root.render(
          createElement(Harness, {
            platform: androidPlatform,
            paragraphs,
            sectionIndex: 0,
            sectionReady: true,
            onParagraphFocus: (idx) => focusHistory.push(idx),
            toast: () => {},
          }),
        );
      });

      await act(async () => {
        ctrl.play(0);
      });
      expect(ctrl.speakingIndex).toBe(0);
      expect(spokenCalls).toHaveLength(1);
      expect(spokenCalls[0]!.text.length).toBeLessThanOrEqual(TTS_MAX_CHUNK_CHARS);

      // Complete each sub-chunk of paragraph 0 -> stays on paragraph 0 until all chunks complete!
      const expectedSubChunks = splitTtsParagraphChunks(paragraphs[0]!.text);
      expect(expectedSubChunks.length).toBeGreaterThanOrEqual(3);

      for (let k = 0; k < expectedSubChunks.length - 1; k++) {
        const curId = spokenCalls.at(-1)!.utteranceId;
        await act(async () => {
          (fakeWin.dispatchEvent as (ev: Event) => boolean)(
            new CustomEvent("lishi:tts-event", { detail: { utteranceId: curId, state: "done" } }),
          );
        });
        expect(ctrl.speakingIndex).toBe(0);
        expect(spokenCalls).toHaveLength(k + 2);
        expect(spokenCalls.at(-1)!.text).toBe(expectedSubChunks[k + 1]);
      }
      // `onParagraphFocus(0)` fired only ONCE across all sub-chunks of paragraph 0!
      expect(focusHistory).toEqual([0]);

      // Completing the final sub-chunk of paragraph 0 advances cleanly to paragraph 1!
      const lastChunkId = spokenCalls.at(-1)!.utteranceId;
      await act(async () => {
        (fakeWin.dispatchEvent as (ev: Event) => boolean)(
          new CustomEvent("lishi:tts-event", { detail: { utteranceId: lastChunkId, state: "done" } }),
        );
      });
      expect(ctrl.speakingIndex).toBe(1);
      expect(spokenCalls.at(-1)!.text).toBe("第二段短句收尾。");
      expect(focusHistory).toEqual([0, 1]);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });

  it("G19: filterExcerptsForWorldRoute skips or caches NovelBook builds across repeated refreshes", async () => {
    const { repo } = await setupDb();
    const base = sampleState();
    const { world, node: opening, line } = await repo.createWorld({
      title: "摘录缓存志",
      eraId: "free",
      opening: { parentId: null, kind: "opening", narrative: "开卷有益。", state: base },
    });
    const t1 = await repo.appendNode(world.id, line.id, {
      parentId: opening.id,
      kind: "turn",
      actionMode: "do",
      actionText: "读书",
      narrative: "书斋窗明几净，墨香袅袅。",
      state: base,
    });

    const hlTurn = await addReaderHighlight(repo, {
      targetType: "world_novel",
      targetId: world.id,
      worldId: world.id,
      sectionIndex: 1,
      sectionTitle: "第一回",
      paragraphIndex: 0,
      charStart: 0,
      charEnd: 6,
      selectedText: "书斋窗明几净",
      note: "",
      color: "cinnabar",
      nodeId: t1.id,
    });
    const hlAppendix = await addReaderHighlight(repo, {
      targetType: "world_novel",
      targetId: world.id,
      worldId: world.id,
      sectionIndex: 2,
      sectionTitle: "附录 · 本局大事纪年",
      paragraphIndex: 0,
      charStart: 0,
      charEnd: 4,
      selectedText: "开局纪事",
      note: "",
      color: "amber",
      nodeId: `line:${line.id}`,
    });

    const pathSpy = vi.spyOn(repo, "path");

    // 1. Fast path: when `routeNodeIds` is provided and highlights have turn `nodeId`, `repo.path` (buildNovelBook) is called 0 times!
    const fastFiltered = await filterExcerptsForWorldRoute(repo, [hlTurn], world.id, {
      lineId: line.id,
      routeNodeIds: new Set([opening.id, t1.id]),
    });
    expect(fastFiltered).toHaveLength(1);
    expect(pathSpy).toHaveBeenCalledTimes(0);

    // 2. With line-scoped appendix highlight, `novelCache` builds `NovelBook` ONCE and reuses it across subsequent refreshes!
    const novelCache = new Map<string, Promise<NovelBook | null>>();
    await filterExcerptsForWorldRoute(repo, [hlTurn, hlAppendix], world.id, {
      lineId: line.id,
      novelCache,
    });
    expect(pathSpy).toHaveBeenCalledTimes(1);

    await filterExcerptsForWorldRoute(repo, [hlTurn, hlAppendix], world.id, {
      lineId: line.id,
      novelCache,
    });
    await filterExcerptsForWorldRoute(repo, [hlTurn], world.id, {
      lineId: line.id,
      novelCache,
    });
    expect(pathSpy).toHaveBeenCalledTimes(1);
  });

  it("G20: ReaderAskSheet synchronous busyRef blocks double-tap from launching two concurrent streams", async () => {
    const { container, body } = installDomEnv();
    const { platform } = await setupDb();
    let streamCount = 0;
    const streamControllers: Array<(ev: StreamEvent) => void> = [];

    platform.llm.stream = async (_req, onEvent) => {
      streamCount++;
      streamControllers.push(onEvent);
      return `ask-stream-${streamCount}`;
    };

    const game = await Game.open(platform, {
      slot: "main",
      url: "https://ask.invalid/v1/chat/completions",
      model: "ask-model",
      includeUsage: true,
    });

    const services: AppValue = {
      platform,
      game,
      profile: null,
      setProfile: () => {},
      reading: DEFAULT_READING,
      setReading: () => {},
      devMode: false,
      setDevMode: () => {},
      route: { name: "home" },
      push: () => {},
      replace: () => {},
      pop: () => {},
      toast: () => {},
      ask: async () => true,
      askName: async () => null,
    };

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(AppProvider, {
            value: services,
            children: createElement(ReaderAskSheet, {
              bookTitle: "长安风物志",
              sectionIndex: 0,
              sectionTitle: "第一章",
              selectedText: "春明门外柳色如烟，胡商驼队络绎不绝。",
              contextParagraphs: ["春明门外柳色如烟，胡商驼队络绎不绝。"],
              onOpenFullCompanion: () => {},
              onClose: () => {},
            }),
          }),
        );
      });

      const quickChip = body
        .querySelectorAll<FakeElement>("button")
        .find((b) => b.textContent.includes("解释这段里的典故与名物"));
      expect(quickChip).toBeDefined();

      // Simulate rapid synchronous double-tap within the exact same tick before React commits `pending = true`!
      await act(async () => {
        const clickProps = Object.entries(quickChip as unknown as Record<string, unknown>).find(([k]) =>
          k.startsWith("__reactProps$"),
        )?.[1] as { onClick?: () => void } | undefined;
        expect(clickProps?.onClick).toBeTypeOf("function");
        clickProps!.onClick!();
        clickProps!.onClick!();
      });

      expect(streamCount).toBe(1);

      // Settle the single active stream cleanly
      await act(async () => {
        streamControllers[0]!({
          type: "data",
          data: JSON.stringify({ choices: [{ delta: { content: "春明门是唐长安城东面中门。" }, finish_reason: "stop" }] }),
        });
        streamControllers[0]!({ type: "done" });
      });

      const renderedTurns = body.querySelectorAll<FakeElement>(".reader-ask-turn");
      expect(renderedTurns).toHaveLength(1);
      expect(renderedTurns[0]!.textContent).toContain("春明门是唐长安城东面中门。");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
