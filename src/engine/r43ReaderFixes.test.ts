// R43-T004: Reproduction & regression tests for 书斋、阅读器与听书 issues
// (G1, G2, G3, G5, G7, G8, G9, G10 from docs/validation/R43_FULL_AUDIT.md).
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import { createOrderedTtsQueue } from "../platform/tauri";
import { resolveHighlightJumpPlan } from "../ui/components/ExcerptsSheet";
import { Paginator, type PaginatorHandle } from "../ui/components/Paginator";
import {
  collectNovelRouteNodeIds,
  computeSelectionPopoverPlacement,
  encodeWorldNovelAnnotationNodeId,
  filterParagraphHighlights,
  filterWorldNovelHighlights,
  findCurrentSectionBookmark,
  locateNovelNodeTarget,
  renderHighlightedText,
  resolveHighlightSpans,
  resolveWorldNovelBookmarkJump,
  resolveWorldNovelSavedPosition,
} from "../ui/screens/ReaderScreen";
import {
  useReaderTts,
  type ReaderTtsController,
  type UseReaderTtsOptions,
} from "../ui/screens/reader/readerTts";
import { migrate } from "./db/migrate";
import { Repo } from "./db/repo";
import { buildNovelBook } from "./novel";
import {
  addReaderBookmark,
  addReaderHighlight,
  getWorldNovelProgress,
  saveWorldNovelProgress,
  type ReaderHighlight,
} from "./reader/store";
import { sampleState } from "./testing/fixtures";

// ---------------------------------------------------------------------------
// Minimal layout-aware DOM harness for mounting React 19 components in Node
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
  // Match `[attr="val"]` or `[attr]` or `.cls` or `tag`
  const attrVal = /^\[([a-zA-Z0-9_-]+)="((?:\\.|[^"\\])*)"\]$/.exec(s);
  if (attrVal) {
    const attr = attrVal[1]!;
    const expected = attrVal[2]!.replace(/\\(.)/g, "$1");
    return el.getAttribute(attr) === expected;
  }
  const attrOnly = /^\[([a-zA-Z0-9_-]+)\]$/.exec(s);
  if (attrOnly) {
    return el.hasAttribute(attrOnly[1]!);
  }
  if (s.startsWith(".")) {
    const cls = s.slice(1);
    return el.className.split(/\s+/).includes(cls);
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
    const camel = name
      .slice(5)
      .replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
    if (val === null) delete this.dataset[camel];
    else this.dataset[camel] = val;
  }

  setAttribute(name: string, value: string) {
    const str = String(value);
    this.attrs.set(name, str);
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
    if (this.className.includes("paginator-stage")) return COL_W;
    return COL_W;
  }
  get clientHeight(): number {
    if (this.className.includes("paginator-stage")) return COL_H;
    return COL_H;
  }
  get scrollWidth(): number {
    if (this.className.includes("paged-columns")) {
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

function installPaginatorDomEnv() {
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

  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    visibilityState: "visible",
    defaultView: fakeWin,
    activeElement: null,
    fonts: { ready: Promise.resolve() },
    documentElement: new FakeElement("html", null),
    createElement(tag: string) {
      return new FakeElement(tag, fakeDoc);
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag, fakeDoc);
    },
    createTextNode(text: string) {
      return new FakeText(text, fakeDoc);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type: string, fn: EventListener) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      docListeners.get(type)?.delete(fn);
    },
  };
  (fakeDoc.documentElement as FakeElement).ownerDocument = fakeDoc;

  const container = new FakeElement("div", fakeDoc);

  vi.stubGlobal("window", fakeWin);
  vi.stubGlobal("document", fakeDoc);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("HTMLIFrameElement", fakeWin.HTMLIFrameElement);
  vi.stubGlobal("getComputedStyle", () => ({
    paddingLeft: "0px",
    paddingRight: "0px",
    paddingTop: "0px",
    paddingBottom: "0px",
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class FakeResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

  return { fakeWin, fakeDoc, container: container as unknown as Element };
}

let platform: Platform;
let repo: Repo;

beforeEach(async () => {
  platform = await createMemoryPlatform();
  await migrate(platform);
  repo = new Repo(platform);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("R43 G1: Paginator keeps intra-paragraph / intra-turn page across highlight & note reflows", () => {
  it("does not jump back to paragraph start or turn start when contentKey changes on the same section", async () => {
    const { container } = installPaginatorDomEnv();
    const root = createRoot(container);
    let handle: PaginatorHandle | null = null;
    const pageReports: Array<{ page: number; total: number; anchor: string | null }> = [];

    const renderBook = (contentKey: string, highlighted: boolean) =>
      createElement(Paginator, {
        ref: (h: PaginatorHandle | null) => {
          handle = h;
        },
        sectionKey: "book-1:0",
        contentKey,
        pageTurnAnim: "none",
        onPageChange: (page, total, anchor) => {
          pageReports.push({ page, total, anchor });
        },
        children: createElement(
          "div",
          null,
          // A single long paragraph spanning pages 0, 1, 2, 3
          createElement(
            "p",
            { "data-para-index": "0", "data-test-pages": "0,1,2,3" },
            highlighted
              ? createElement("mark", null, "长段落第三页里的划线句子")
              : "长段落第三页里的划线句子",
          ),
        ),
      });

    try {
      await act(async () => {
        root.render(renderBook("v1", false));
      });
      expect(handle!.totalPages).toBe(4);
      expect(handle!.page).toBe(0);
      // Pure book mode without data-node-id must report null anchorNodeId, NOT "0"!
      expect(pageReports.at(-1)?.anchor).toBeNull();

      // User flips forward to page 2 (middle of the 4-page paragraph)
      await act(async () => {
        handle!.goToPage(2);
      });
      expect(handle!.page).toBe(2);

      // User adds a highlight / edits note / changes highlight color -> contentKey updates
      await act(async () => {
        root.render(renderBook("v2-highlighted", true));
      });
      // MUST remain on page 2, NOT yank back to page 0 (paragraph start)!
      expect(handle!.page).toBe(2);

      // Now test world_novel multi-paragraph turn where paragraphs 0..3 share data-node-id="turn-9"
      const renderNovel = (contentKey: string) =>
        createElement(Paginator, {
          ref: (h: PaginatorHandle | null) => {
            handle = h;
          },
          sectionKey: "world-1:2",
          contentKey,
          pageTurnAnim: "none",
          onPageChange: (page, total, anchor) => {
            pageReports.push({ page, total, anchor });
          },
          children: createElement(
            "div",
            null,
            createElement("p", { "data-para-index": "0", "data-node-id": "turn-9", "data-test-pages": "0" }, "回合首段"),
            createElement("p", { "data-para-index": "1", "data-node-id": "turn-9", "data-test-pages": "1,2" }, "跨页中段"),
            createElement("p", { "data-para-index": "2", "data-node-id": "turn-9", "data-test-pages": "2" }, "第三页末段"),
          ),
        });

      await act(async () => {
        root.render(renderNovel("novel-v1"));
      });
      expect(handle!.totalPages).toBe(3);
      await act(async () => {
        handle!.goToPage(2);
      });
      expect(handle!.page).toBe(2);
      expect(pageReports.at(-1)?.anchor).toBe("turn-9");

      // Highlighting on page 2 (where para 1 spilled from page 1->2 and all paras share data-node-id="turn-9")
      await act(async () => {
        root.render(renderNovel("novel-v2-color-change"));
      });
      expect(handle!.page).toBe(2);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});

describe("R43 G7: Paginator pauses autoFollow when reader flips back during streaming and resumes at tail", () => {
  it("stops yanking reader to last page after flipping back, and resumes following once reader returns to tail", async () => {
    const { container } = installPaginatorDomEnv();
    const root = createRoot(container);
    let handle: PaginatorHandle | null = null;

    const renderStreaming = (contentKey: string, maxPage: number, autoFollow = true) => {
      const pagesSpec = Array.from({ length: maxPage + 1 }, (_, i) => i).join(",");
      return createElement(Paginator, {
        ref: (h: PaginatorHandle | null) => {
          handle = h;
        },
        contentKey,
        initialPage: "last",
        streaming: true,
        autoFollow,
        pageTurnAnim: "none",
        children: createElement(
          "div",
          null,
          createElement("article", { "data-node-id": "stream-turn", "data-test-pages": pagesSpec }, contentKey),
        ),
      });
    };

    try {
      // Opens at last page (page 2 of 3)
      await act(async () => {
        root.render(renderStreaming("chunk-1", 2, true));
      });
      expect(handle!.page).toBe(2);

      // Stream grows to 4 pages (0..3) while reader is at tail -> auto-follows to page 3
      await act(async () => {
        root.render(renderStreaming("chunk-2", 3, true));
      });
      expect(handle!.page).toBe(3);

      // Reader manually flips back two pages to page 1 to re-read earlier text
      await act(async () => {
        handle!.stepBy(-1);
        handle!.stepBy(-1);
      });
      expect(handle!.page).toBe(1);

      // Stream chunks 3 & 4 arrive (growing to 5 and 6 pages) -> MUST NOT yank reader away from page 1!
      await act(async () => {
        root.render(renderStreaming("chunk-3", 4, true));
      });
      expect(handle!.page).toBe(1);
      await act(async () => {
        root.render(renderStreaming("chunk-4", 5, true));
      });
      expect(handle!.page).toBe(1);

      // Reader returns to last page (via "到末页" pill / goToLastPage) -> resumes auto-following!
      await act(async () => {
        handle!.goToLastPage();
      });
      expect(handle!.page).toBe(5);

      await act(async () => {
        root.render(renderStreaming("chunk-5", 6, true));
      });
      expect(handle!.page).toBe(6);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});

describe("R43 G2: world_novel Appendix paragraphs never reuse chapter nodeIds", () => {
  it("keeps Appendix progress, bookmarks, and highlights isolated from Chapter 1", async () => {
    const base = sampleState();
    const { world, node: opening, line } = await repo.createWorld({
      title: "长安纪事本末",
      eraId: "tang-748",
      opening: { parentId: null, kind: "opening", narrative: "天宝七载春，长安细雨初歇。", state: base },
    });
    const t1 = await repo.appendNode(world.id, line.id, {
      parentId: opening.id,
      kind: "turn",
      actionMode: "do",
      actionText: "入城门",
      narrative: "春明门下车马辐辏，戍卒查验过所。",
      state: { ...base, time: { ...base.time, elapsedMinutes: 60 } },
    });
    await repo.addChapter({
      worldId: world.id,
      firstNodeId: t1.id,
      lastNodeId: t1.id,
      title: "初入春明门",
      gist: "主角自春明门入京。",
      summary: "主角自春明门入京。",
      model: null,
      promptVersion: null,
    });

    const novel = (await buildNovelBook(repo, world.id))!;
    const chapSec = novel.sections.find((s) => s.kind === "chapter")!;
    const appendixSec = novel.sections.find((s) => s.kind === "appendix")!;
    expect(chapSec).toBeDefined();
    expect(appendixSec).toBeDefined();

    // Every paragraph in Appendix MUST have nodeId === null (never borrowing chapSec.firstNodeId!)
    for (const p of appendixSec.paragraphs) {
      expect(p.nodeId ?? null).toBeNull();
    }

    // 1. Bookmarking Chapter 1 must NOT make Appendix appear bookmarked (preventing accidental deletion!)
    const bmChap1 = await addReaderBookmark(repo, {
      targetType: "world_novel",
      targetId: world.id,
      sectionIndex: chapSec.index,
      sectionTitle: chapSec.title,
      snippet: "春明门下车马辐辏",
      paragraphIndex: 0,
      nodeId: t1.id,
    });
    expect(
      findCurrentSectionBookmark([bmChap1], "world_novel", appendixSec.index, appendixSec, line.id),
    ).toBeNull();

    // 2. Highlighting or bookmarking the chapter-recap line in Appendix tags `line:${line.id}` and stays in Appendix
    const recapIdx = appendixSec.paragraphs.findIndex((p) => p.text.includes("初入春明门"));
    expect(recapIdx).toBeGreaterThanOrEqual(0);
    const recapPara = appendixSec.paragraphs[recapIdx]!;
    const taggedId = encodeWorldNovelAnnotationNodeId("world_novel", recapPara.nodeId, line.id);
    expect(taggedId).toBe(`line:${line.id}`);

    const bmAppendix = await addReaderBookmark(repo, {
      targetType: "world_novel",
      targetId: world.id,
      sectionIndex: appendixSec.index,
      sectionTitle: appendixSec.title,
      snippet: recapPara.text.slice(0, 24),
      paragraphIndex: recapIdx,
      nodeId: taggedId,
    });
    const toc = novel.sections.map((s) => ({ title: s.title }));
    expect(resolveWorldNovelBookmarkJump(novel, toc, bmAppendix)).toEqual({
      sectionIndex: appendixSec.index,
      paragraphIndex: recapIdx,
    });

    // 3. Saving reading progress in Appendix saves nodeId: null and restores to Appendix, NOT Chapter 1!
    const routeIds = collectNovelRouteNodeIds(novel);
    await saveWorldNovelProgress(repo, world.id, line.id, {
      sectionIndex: appendixSec.index,
      pageIndex: 0,
      scrollRatio: 0.4,
      anchorText: recapPara.text.slice(0, 24),
      nodeId: recapPara.nodeId ?? null,
    });
    const savedProg = await getWorldNovelProgress(repo, world.id, line.id, {
      routeNodeIds: routeIds,
      sections: novel.sections,
    });
    expect(savedProg).not.toBeNull();
    expect(savedProg!.nodeId).toBeNull();
    expect(savedProg!.sectionIndex).toBe(appendixSec.index);
    const nodeLoc = savedProg!.nodeId ? locateNovelNodeTarget(novel, savedProg!.nodeId) : null;
    expect(nodeLoc).toBeNull();
  });
});

describe("R43 G3: Cross-paragraph highlights match & render across all spanned paragraphs", () => {
  it("highlights suffix of start paragraph, full middle paragraphs, and prefix of end paragraph", () => {
    const paragraphs = [
      { kind: "prose" as const, text: "第一段开头铺垫，塞外秋风卷起漫天黄沙。", nodeId: "n1" },
      { kind: "divider" as const, text: "◇", nodeId: "n2" },
      { kind: "prose" as const, text: "第二段整段都被选入佳句摘录之中。", nodeId: "n2" },
      { kind: "prose" as const, text: "第三段前半句相连，后半句未选中。", nodeId: "n2" },
      { kind: "prose" as const, text: "第四段完全无关。", nodeId: "n2" },
    ];

    const crossHl: ReaderHighlight = {
      id: "hl-cross-1",
      targetType: "world_novel",
      targetId: "w1",
      worldId: "w1",
      sectionIndex: 1,
      sectionTitle: "第一回",
      paragraphIndex: 0,
      charStart: 8,
      charEnd: paragraphs[0]!.text.length,
      selectedText: "塞外秋风卷起漫天黄沙。\n第二段整段都被选入佳句摘录之中。\n第三段前半句相连",
      note: "跨段好句",
      color: "cinnabar",
      nodeId: "n1",
      createdAt: "2026-11-29T00:00:00.000Z",
      updatedAt: "2026-11-29T00:00:00.000Z",
    };

    const p0Hls = filterParagraphHighlights([crossHl], paragraphs[0]!, 0, paragraphs, "world_novel", "line-a");
    const p2Hls = filterParagraphHighlights([crossHl], paragraphs[2]!, 2, paragraphs, "world_novel", "line-a");
    const p3Hls = filterParagraphHighlights([crossHl], paragraphs[3]!, 3, paragraphs, "world_novel", "line-a");
    const p4Hls = filterParagraphHighlights([crossHl], paragraphs[4]!, 4, paragraphs, "world_novel", "line-a");

    expect(p0Hls).toHaveLength(1);
    expect(resolveHighlightSpans(paragraphs[0]!.text, p0Hls)).toEqual([
      expect.objectContaining({
        start: 8,
        end: paragraphs[0]!.text.length,
      }),
    ]);

    expect(p2Hls).toHaveLength(1);
    expect(resolveHighlightSpans(paragraphs[2]!.text, p2Hls)).toEqual([
      expect.objectContaining({
        start: 0,
        end: paragraphs[2]!.text.length,
      }),
    ]);

    expect(p3Hls).toHaveLength(1);
    expect(resolveHighlightSpans(paragraphs[3]!.text, p3Hls)).toEqual([
      expect.objectContaining({
        start: 0,
        end: "第三段前半句相连".length,
      }),
    ]);

    expect(p4Hls).toEqual([]);

    // Verify rendered `<mark>` nodes are clickable on each spanned paragraph
    let clickedId = "";
    const renderedP0 = renderHighlightedText(paragraphs[0]!.text, p0Hls, (h) => {
      clickedId = h.id;
    });
    expect(Array.isArray(renderedP0)).toBe(true);
    const markEl = (renderedP0 as Array<{ type?: unknown; props?: { onClick?: (e: { stopPropagation: () => void }) => void } }>).find(
      (el) => el && typeof el === "object" && el.type === "mark",
    );
    expect(markEl).toBeDefined();
    markEl!.props!.onClick!({ stopPropagation: () => {} });
    expect(clickedId).toBe("hl-cross-1");

    // Legacy null-nodeId multi-paragraph highlight passes filterWorldNovelHighlights too
    const legacyCross: ReaderHighlight = { ...crossHl, nodeId: null };
    const plainParas = paragraphs.map((p) => ({ ...p, nodeId: null }));
    expect(
      filterWorldNovelHighlights(
        [legacyCross],
        new Set(),
        [{ title: "第一回", paragraphs: plainParas }],
        "line-a",
      ),
    ).toHaveLength(1);
  });
});

describe("R43 G9: Desktop WebSpeech resumes synthesizer cleanly after pause + skip/rate/jump", () => {
  it("unpauses speechSynthesis on next/prev paragraph, rate change, and chapter/paragraph jump after pause()", async () => {
    const { container } = installPaginatorDomEnv();
    let synthPaused = false;
    let synthSpeaking = false;
    const spokenTexts: Array<{ text: string; rate: number; wasPausedAtSpeak: boolean }> = [];

    class FakeUtterance {
      text: string;
      lang = "";
      rate = 1;
      voice: unknown = null;
      onstart: (() => void) | null = null;
      onend: (() => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }

    // Reproduces exact Chromium / Edge WebView2 quirk:
    // `pause()` sets `paused = true`, and `cancel()` clears the queue (`speaking = false`)
    // WITHOUT clearing `paused = true` unless `resume()` is explicitly called!
    const fakeSynth = {
      get paused() {
        return synthPaused;
      },
      get speaking() {
        return synthSpeaking;
      },
      getVoices: () => [{ lang: "zh-CN", name: "Chinese" }],
      speak(utter: FakeUtterance) {
        synthSpeaking = true;
        spokenTexts.push({
          text: utter.text,
          rate: utter.rate,
          wasPausedAtSpeak: synthPaused,
        });
        if (!synthPaused) {
          utter.onstart?.();
        }
      },
      pause() {
        if (synthSpeaking) synthPaused = true;
      },
      resume() {
        synthPaused = false;
      },
      cancel() {
        synthSpeaking = false;
        // Intentionally leaves `synthPaused` untouched, matching Chromium WebSpeech bug!
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    (window as unknown as Record<string, unknown>).speechSynthesis = fakeSynth;
    vi.stubGlobal("SpeechSynthesisUtterance", FakeUtterance);

    const desktopPlatform = { ...platform, name: "windows" as const };
    const chapters = [
      [
        { kind: "prose", text: "第一段话。" },
        { kind: "prose", text: "第二段话。" },
      ],
      [{ kind: "prose", text: "第二章首段。" }],
    ];

    let ctrl!: ReaderTtsController;
    const root = createRoot(container);
    let props: UseReaderTtsOptions = {
      platform: desktopPlatform,
      paragraphs: chapters[0]!,
      sectionIndex: 0,
      sectionReady: true,
      jumpTarget: null,
      toast: () => {},
    };
    function Harness(p: UseReaderTtsOptions) {
      ctrl = useReaderTts(p);
      return null;
    }

    try {
      await act(async () => {
        root.render(createElement(Harness, props));
      });

      // 1. Play -> Pause -> nextParagraph(): must NOT speak into a stuck paused synthesizer!
      await act(async () => {
        ctrl.play(0);
      });
      expect(ctrl.status).toBe("playing");
      expect(spokenTexts.at(-1)).toMatchObject({ text: "第一段话。", wasPausedAtSpeak: false });

      await act(async () => {
        ctrl.pause();
      });
      expect(ctrl.status).toBe("paused");
      expect(synthPaused).toBe(true);

      await act(async () => {
        ctrl.nextParagraph();
      });
      expect(ctrl.status).toBe("playing");
      expect(synthPaused).toBe(false);
      expect(spokenTexts.at(-1)).toMatchObject({ text: "第二段话。", wasPausedAtSpeak: false });

      // 2. Pause -> setRate(1.5) -> resume(): must re-speak paragraph 1 at 1.5x (not silently resume empty queue!)
      await act(async () => {
        ctrl.pause();
      });
      expect(synthPaused).toBe(true);
      spokenTexts.length = 0;

      await act(async () => {
        ctrl.setRate(1.5);
      });
      await act(async () => {
        ctrl.resume();
      });
      expect(ctrl.status).toBe("playing");
      expect(synthPaused).toBe(false);
      expect(spokenTexts).toHaveLength(1);
      expect(spokenTexts[0]).toMatchObject({ text: "第二段话。", rate: 1.5, wasPausedAtSpeak: false });

      // 3. Pause -> same-chapter paragraph jump -> resume(): cancels old paused utterance and speaks target paragraph!
      await act(async () => {
        props = { ...props, sectionIndex: 0, paragraphs: chapters[0]! };
        root.render(createElement(Harness, props));
      });
      await act(async () => {
        ctrl.play(0);
      });
      await act(async () => {
        ctrl.pause();
      });
      spokenTexts.length = 0;
      await act(async () => {
        props = {
          ...props,
          jumpTarget: { nonce: 99, sectionIndex: 0, paragraphIndex: 1 },
        };
        root.render(createElement(Harness, props));
      });
      expect(ctrl.status).toBe("paused");
      expect(ctrl.speakingIndex).toBe(1);
      await act(async () => {
        ctrl.resume();
      });
      expect(ctrl.status).toBe("playing");
      expect(synthPaused).toBe(false);
      expect(spokenTexts).toHaveLength(1);
      expect(spokenTexts[0]).toMatchObject({ text: "第二段话。", wasPausedAtSpeak: false });

      // 4. Pause -> jump chapter -> resume(): must speak new chapter para 0 (not silent!)
      await act(async () => {
        ctrl.pause();
      });
      spokenTexts.length = 0;

      await act(async () => {
        props = { ...props, sectionIndex: 1, paragraphs: chapters[1]! };
        root.render(createElement(Harness, props));
      });
      expect(ctrl.status).toBe("paused");
      await act(async () => {
        ctrl.resume();
      });
      expect(ctrl.status).toBe("playing");
      expect(synthPaused).toBe(false);
      expect(spokenTexts).toHaveLength(1);
      expect(spokenTexts[0]).toMatchObject({ text: "第二章首段。", wasPausedAtSpeak: false });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});

describe("R43 G10: createOrderedTtsQueue lets ttsStop preempt wedged TTS init without breaking stop->speak order", () => {
  it("dispatches ttsStop immediately when an earlier ttsSpeak hangs in slow/broken Android TTS init", async () => {
    const events: string[] = [];
    let releaseStop!: () => void;

    const queue = createOrderedTtsQueue(
      async ({ utteranceId }) => {
        events.push(`speak:start:${utteranceId}`);
        if (utteranceId === "wedged-init") {
          // Simulates Android TextToSpeech OnInitListener never firing
          return await new Promise<boolean>(() => {});
        }
        events.push(`speak:done:${utteranceId}`);
        return true;
      },
      async () => {
        events.push("stop:start");
        await new Promise<void>((resolve) => {
          releaseStop = resolve;
        });
        events.push("stop:done");
      },
    );

    const wedgedSpeak = queue.ttsSpeak({ utteranceId: "wedged-init", text: "第一段", rate: 1.0 });
    const queuedSpeak = queue.ttsSpeak({ utteranceId: "queued-behind", text: "第二段", rate: 1.0 });

    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(["speak:start:wedged-init"]);

    // User taps Stop while TTS init is wedged -> stop MUST fire immediately without waiting on wedgedSpeak!
    const stopPromise = queue.ttsStop();
    // And user immediately starts a new speak right after stop -> MUST still wait for stop:done!
    const freshSpeak = queue.ttsSpeak({ utteranceId: "fresh-after-stop", text: "第三段", rate: 1.0 });

    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(["speak:start:wedged-init", "stop:start"]);
    // Both superseded speaks resolve cleanly to false without hanging callers
    expect(await wedgedSpeak).toBe(false);
    expect(await queuedSpeak).toBe(false);

    releaseStop();
    await stopPromise;
    expect(await freshSpeak).toBe(true);
    expect(events).toEqual([
      "speak:start:wedged-init",
      "stop:start",
      "stop:done",
      "speak:start:fresh-after-stop",
      "speak:done:fresh-after-stop",
    ]);
  });

  it("auto-times out hung TTS init, clears native pendingSpeak via stop(), and leaves queue healthy", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const queue = createOrderedTtsQueue(
      async ({ utteranceId }) => {
        events.push(`speak:${utteranceId}`);
        if (utteranceId === "never-calls-back") {
          return await new Promise<boolean>(() => {});
        }
        return true;
      },
      async () => {
        events.push("stop");
      },
      { speakTimeoutMs: 120 },
    );

    const hung = queue.ttsSpeak({ utteranceId: "never-calls-back", text: "卡住", rate: 1.0 });
    await vi.advanceTimersByTimeAsync(150);
    expect(await hung).toBe(false);
    expect(events).toEqual(["speak:never-calls-back", "stop"]);

    // Subsequent speak works without being wedged
    const next = await queue.ttsSpeak({ utteranceId: "recovered", text: "恢复正常", rate: 1.0 });
    expect(next).toBe(true);
    expect(events).toEqual(["speak:never-calls-back", "stop", "speak:recovered"]);
  });
});

describe("R43 G5: resolveWorldNovelSavedPosition re-anchors cleanly when chapter boundaries or length change", () => {
  it("preserves exact page/scrollRatio when unchanged, but anchors to paragraph when chapter grows, splits, or Appendix shifts", async () => {
    const base = sampleState();
    const { world, node: opening, line } = await repo.createWorld({
      title: "朔漠长歌",
      eraId: "tang-748",
      opening: { parentId: null, kind: "opening", narrative: "塞北风急，大雪满弓刀。", state: base },
    });

    // Build initial 2-turn story: Second turn is at the very end of Chapter 1 (ratio ~0.95)
    const t1 = await repo.appendNode(world.id, line.id, {
      parentId: opening.id,
      kind: "turn",
      actionMode: "do",
      actionText: "策马前行",
      narrative: "第一程铁骑踏碎冰河，旌旗猎猎作响。",
      state: { ...base, time: { ...base.time, elapsedMinutes: 60 } },
    });
    const t2 = await repo.appendNode(world.id, line.id, {
      parentId: t1.id,
      kind: "turn",
      actionMode: "do",
      actionText: "驻营燃火",
      narrative: "第二程篝火映红辕门，斥候快马回报敌踪。",
      state: { ...base, time: { ...base.time, elapsedMinutes: 120 } },
    });

    const novelV1 = (await buildNovelBook(repo, world.id))!;
    const chapV1 = novelV1.sections.find((s) => s.kind === "chapter")!;
    const appendixV1 = novelV1.sections.find((s) => s.kind === "appendix")!;

    // 1. Unchanged novel reopen preserves exact saved pageIndex & scrollRatio
    const unchanged = resolveWorldNovelSavedPosition(novelV1, {
      sectionIndex: chapV1.index,
      pageIndex: 1,
      scrollRatio: 0.92,
      anchorText: "第二程篝火映红辕门",
      nodeId: t2.id,
    });
    expect(unchanged.sectionIndex).toBe(chapV1.index);
    expect(unchanged.entryPage).toBe(1);
    expect(unchanged.entrySelector).toBeNull();
    expect(unchanged.scrollAction).toEqual({
      section: chapV1.index,
      kind: "ratio",
      ratio: 0.92,
    });

    // 2. Append 8 long turns so Chapter 1 grows ~8x in length (t2 is now near the top, NOT at 92%!)
    let parentId = t2.id;
    const longFiller = "风雪夜归人，铁甲寒光凛冽，驼铃声在戈壁深处回荡不绝，烽燧台烟柱直上寒云。";
    for (let i = 3; i <= 10; i++) {
      const next = await repo.appendNode(world.id, line.id, {
        parentId,
        kind: "turn",
        actionMode: "do",
        actionText: `第${i}程`,
        narrative: Array.from({ length: 6 }, (_, k) => `第${i}程第${k + 1}段：${longFiller}`).join("\n\n"),
        state: { ...base, time: { ...base.time, elapsedMinutes: i * 60 } },
      });
      parentId = next.id;
    }

    const novelV2 = (await buildNovelBook(repo, world.id))!;
    const chapV2 = novelV2.sections.find((s) => s.kind === "chapter")!;
    expect(chapV2.index).toBe(chapV1.index);
    expect(chapV2.chars).toBeGreaterThan(2000);

    // Reopening with old saved progress (scrollRatio: 0.95, pageIndex: 1) MUST anchor to t2's paragraph
    // near the beginning of Chapter 1 instead of jumping to 95% (the unread end of Turn 10)!
    const afterGrowth = resolveWorldNovelSavedPosition(novelV2, {
      sectionIndex: chapV1.index,
      pageIndex: 1,
      scrollRatio: 0.95,
      anchorText: "第二程篝火映红辕门",
      nodeId: t2.id,
    });
    expect(afterGrowth.sectionIndex).toBe(chapV2.index);
    expect(afterGrowth.paragraphIndex).toBe(1);
    expect(afterGrowth.entrySelector).toBe('[data-para-index="1"]');
    expect(afterGrowth.scrollAction).toEqual({
      section: chapV2.index,
      kind: "para",
      paraIndex: 1,
      flash: false,
    });
    expect(afterGrowth.scrollRatio).toBeLessThan(0.2);

    // 3. Append more turns so Chapter 2 is created and Appendix shifts to a higher sectionIndex:
    //    saved Appendix progress (nodeId: null) relocates to the shifted Appendix instead of landing on Chapter 2!
    for (let i = 11; i <= 15; i++) {
      const next = await repo.appendNode(world.id, line.id, {
        parentId,
        kind: "turn",
        actionMode: "do",
        actionText: `第${i}程`,
        narrative: `第${i}程塞外奇遇。`,
        state: { ...base, time: { ...base.time, elapsedMinutes: i * 60 } },
      });
      parentId = next.id;
    }
    const novelV3 = (await buildNovelBook(repo, world.id))!;
    const appendixV3 = novelV3.sections.find((s) => s.kind === "appendix")!;
    expect(appendixV3.index).toBeGreaterThan(appendixV1.index);

    const appendixRestored = resolveWorldNovelSavedPosition(novelV3, {
      sectionIndex: appendixV1.index,
      pageIndex: 0,
      scrollRatio: 0,
      anchorText: appendixV1.paragraphs[0]!.text.slice(0, 20),
      nodeId: null,
    });
    expect(appendixRestored.sectionIndex).toBe(appendixV3.index);
    expect(appendixRestored.paragraphIndex).toBe(0);
  });
});

describe("R43 G8: ExcerptsSheet stays on current branch when jumping to a shared-trunk highlight", () => {
  it("jumps in-place on Branch B for shared-trunk nodes and only switches routes for Branch-A-exclusive nodes", async () => {
    const base = sampleState();
    const { world, node: opening, line: lineA } = await repo.createWorld({
      title: "歧路长安",
      eraId: "tang-748",
      opening: { parentId: null, kind: "opening", narrative: "朱雀门外晨雾如纱。", state: base },
    });

    // Shared trunk node `sharedTurn` belongs to BOTH lineA and lineB!
    const sharedTurn = await repo.appendNode(world.id, lineA.id, {
      parentId: opening.id,
      kind: "turn",
      actionMode: "do",
      actionText: "过朱雀街",
      narrative: "共用主干：不良帅递来一卷密档。",
      state: { ...base, time: { ...base.time, elapsedMinutes: 30 } },
    });

    // Branch A continues onto `exclusiveA` (and `world.currentLineId` stays `lineA.id`)
    const exclusiveA = await repo.appendNode(world.id, lineA.id, {
      parentId: sharedTurn.id,
      kind: "turn",
      actionMode: "do",
      actionText: "入皇城",
      narrative: "主线独有：含元殿前钟鼓齐鸣。",
      state: { ...base, time: { ...base.time, elapsedMinutes: 60 } },
    });

    // Branch B forks from `sharedTurn`
    const lineB = await repo.createLine(world.id, sharedTurn.id, "西市暗访线", false);
    await repo.appendNode(world.id, lineB.id, {
      parentId: sharedTurn.id,
      kind: "turn",
      actionMode: "do",
      actionText: "赴西市",
      narrative: "支线独有：波斯邸店灯火通明。",
      state: { ...base, time: { ...base.time, elapsedMinutes: 60 } },
    });
    // Ensure world.currentLineId is lineA so resolveHighlightRouteTarget prefers lineA!
    await repo.setCurrentLine(world.id, lineA.id);

    const novelB = (await buildNovelBook(repo, world.id, { lineId: lineB.id }))!;
    const routeIdsB = collectNovelRouteNodeIds(novelB);
    expect(routeIdsB.has(sharedTurn.id)).toBe(true);
    expect(routeIdsB.has(exclusiveA.id)).toBe(false);

    const hlShared = await addReaderHighlight(repo, {
      targetType: "world_novel",
      targetId: world.id,
      worldId: world.id,
      sectionIndex: 2,
      sectionTitle: "第一回",
      paragraphIndex: 0,
      charStart: 5,
      charEnd: 14,
      selectedText: "不良帅递来一卷密档",
      note: "主干线索",
      color: "cinnabar",
      nodeId: sharedTurn.id,
    });

    const hlExclusiveA = await addReaderHighlight(repo, {
      targetType: "world_novel",
      targetId: world.id,
      worldId: world.id,
      sectionIndex: 2,
      sectionTitle: "第一回",
      paragraphIndex: 1,
      charStart: 5,
      charEnd: 13,
      selectedText: "含元殿前钟鼓齐鸣",
      note: "甲线朝堂",
      color: "amber",
      nodeId: exclusiveA.id,
    });

    // 1. Reader is currently open on Branch B (with routeNodeIds): clicking "去原文" on sharedTurn MUST stay in-place on Branch B!
    const planSharedWithSet = await resolveHighlightJumpPlan(repo, hlShared, {
      worldId: world.id,
      lineId: lineB.id,
      routeNodeIds: routeIdsB,
      hasJumpCallback: true,
    });
    expect(planSharedWithSet).toEqual({ kind: "in_place" });

    // Even when routeNodeIds is omitted, DB path check keeps Branch B!
    const planSharedFromDb = await resolveHighlightJumpPlan(repo, hlShared, {
      worldId: world.id,
      lineId: lineB.id,
      hasJumpCallback: true,
    });
    expect(planSharedFromDb).toEqual({ kind: "in_place" });

    // 2. Clicking "去原文" on Branch-A-exclusive highlight while on Branch B cleanly switches to lineA!
    const planExclusiveA = await resolveHighlightJumpPlan(repo, hlExclusiveA, {
      worldId: world.id,
      lineId: lineB.id,
      routeNodeIds: routeIdsB,
      hasJumpCallback: true,
    });
    expect(planExclusiveA).toEqual({
      kind: "navigate",
      mode: "replace",
      route: expect.objectContaining({
        name: "reader",
        worldId: world.id,
        lineId: lineA.id,
        initialNodeId: exclusiveA.id,
      }),
    });
  });

  it("R43-T008 (Android WebView selection): touch native selection places popover below teardrops instead of under OS ActionMode", () => {
    const midAnchor = { top: 200, bottom: 226, centerX: 195 };
    const desktopPlacement = computeSelectionPopoverPlacement(midAnchor, 390, 844, {
      avoidTouchNativeBar: false,
    });
    expect(desktopPlacement.placement).toBe("above");
    expect(desktopPlacement.style.top).toBe("102px");

    const touchNativePlacement = computeSelectionPopoverPlacement(midAnchor, 390, 844, {
      avoidTouchNativeBar: true,
    });
    expect(touchNativePlacement.placement).toBe("below");
    expect(touchNativePlacement.style.top).toBe("268px");

    // Near bottom of viewport on touch: falls back above and clears the ~56px OS floating bar
    const lowAnchor = { top: 700, bottom: 726, centerX: 195 };
    const touchLowPlacement = computeSelectionPopoverPlacement(lowAnchor, 390, 844, {
      avoidTouchNativeBar: true,
    });
    expect(touchLowPlacement.placement).toBe("above");
    expect(touchLowPlacement.style.top).toBe("548px");
  });
});
