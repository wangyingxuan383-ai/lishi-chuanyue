import { StrictMode, act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../engine/db/migrate";
import { Repo } from "../engine/db/repo";
import { Game, type SavedExecution, type TurnEvent } from "../engine/game";
import { sampleState } from "../engine/testing/fixtures";
import * as tree from "../engine/tree";
import type { PlayerRevisionPreview, WritingAnchor } from "../engine/writing/assist";
import type { Platform } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import App, { LAZY_SCREEN_LOADERS, scheduleIdleScreenPrefetch } from "./App";
import { AppProvider, DEFAULT_READING, type AppValue, type Reading, type Route } from "./app/context";
import { installRipples } from "./app/motion";
import { DRAFT_SLOT_SETTING, sweepDraftKey } from "./app/setupDraft";
import type { ReleaseInfo } from "./app/update";
import { FactSyncSheet } from "./components/FactSync";
import { UpdateSheet } from "./components/UpdateSheet";
import NewGame, { formatThrownOpeningError, openingRetryMode, resolveResumedOpeningState } from "./screens/NewGame";
import Play, { invalidatePlayViewCache } from "./screens/Play";
import { sweepDraftKey as reexportedSweepDraftKey } from "./screens/Setup";
import { AskSheet, verifiedAskTurns } from "./screens/play/AskSheet";
import { usePlayDraft } from "./screens/play/usePlayDraft";

// ---------------------------------------------------------------------------
// Minimal DOM environment for mounting React 19 components in Node (Vitest)
// ---------------------------------------------------------------------------

function makeRect(left = 0, top = 0, width = 240, height = 48): DOMRect {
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

class FakeStyle {
  [key: string]: unknown;
  private props = new Map<string, string>();
  overflow = "";
  position = "";
  width = "";
  height = "";
  left = "";
  top = "";
  minHeight = "";
  background = "";
  transform = "";
  transition = "";
  opacity = "";
  viewTransitionName = "";

  setProperty(name: string, value: string) {
    this.props.set(name, String(value));
    this[name] = String(value);
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? (typeof this[name] === "string" ? (this[name] as string) : "");
  }
  removeProperty(name: string): string {
    const old = this.getPropertyValue(name);
    this.props.delete(name);
    delete this[name];
    return old;
  }
}

class FakeNode {
  nodeType = 1;
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument | null = null;
  get parentElement(): FakeElement | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
}

class FakeText extends FakeNode {
  override nodeType = 3;
  nodeName = "#text";
  data: string;
  constructor(text: string, doc: FakeDocument | null) {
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

class FakeComment extends FakeNode {
  override nodeType = 8;
  nodeName = "#comment";
  data: string;
  constructor(data: string, doc: FakeDocument | null) {
    super();
    this.data = String(data);
    this.ownerDocument = doc;
  }
}

function matchCompound(el: FakeElement, compound: string): boolean {
  let rest = compound.trim();
  if (!rest) return false;

  // Handle :not(...)
  const negations: string[] = [];
  rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner: string) => {
    negations.push(inner.trim());
    return "";
  });
  for (const neg of negations) {
    if (matchCompound(el, neg)) return false;
  }
  if (!rest) return true;

  // Handle attribute selectors [attr="val"] or [attr]
  const attrChecks: Array<{ name: string; value: string | null }> = [];
  rest = rest.replace(/\[([a-zA-Z0-9_-]+)(?:="((?:\\.|[^"\\])*)")?\]/g, (_, name: string, val?: string) => {
    attrChecks.push({ name, value: val !== undefined ? val.replace(/\\(.)/g, "$1") : null });
    return "";
  });
  for (const chk of attrChecks) {
    if (chk.value === null) {
      if (!el.hasAttribute(chk.name)) return false;
    } else if (el.getAttribute(chk.name) !== chk.value) {
      return false;
    }
  }

  // Handle #id
  let expectedId: string | null = null;
  rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_, id: string) => {
    expectedId = id;
    return "";
  });
  if (expectedId !== null && el.id !== expectedId) return false;

  // Handle .class1.class2
  const classes: string[] = [];
  rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_, cls: string) => {
    classes.push(cls);
    return "";
  });
  if (classes.length > 0) {
    const elClasses = el.className.split(/\s+/).filter(Boolean);
    for (const c of classes) {
      if (!elClasses.includes(c)) return false;
    }
  }

  // Remaining part is tag name (or *)
  const tag = rest.trim();
  if (tag && tag !== "*" && el.tagName.toLowerCase() !== tag.toLowerCase()) {
    return false;
  }
  return true;
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  const groups = selector.split(",").map((s) => s.trim()).filter(Boolean);
  return groups.some((group) => {
    const parts = group.match(/(?:\[[^\]]*\]|[^\s]+)/g) ?? [];
    if (!parts.length) return false;
    if (!matchCompound(el, parts[parts.length - 1]!)) return false;
    let cur: FakeElement | null = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchCompound(cur, parts[i]!)) {
        cur = cur.parentElement;
      }
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  });
}

class FakeClassList {
  constructor(private host: FakeElement) {}
  private set(): Set<string> {
    return new Set(this.host.className.split(/\s+/).filter(Boolean));
  }
  private commit(s: Set<string>) {
    this.host.className = [...s].join(" ");
  }
  add(...tokens: string[]) {
    const s = this.set();
    for (const t of tokens) if (t) s.add(t);
    this.commit(s);
  }
  remove(...tokens: string[]) {
    const s = this.set();
    for (const t of tokens) s.delete(t);
    this.commit(s);
  }
  contains(token: string): boolean {
    return this.set().has(token);
  }
  toggle(token: string, force?: boolean): boolean {
    const s = this.set();
    const next = force ?? !s.has(token);
    if (next) s.add(token);
    else s.delete(token);
    this.commit(s);
    return next;
  }
}

class FakeElement extends FakeNode {
  override nodeType = 1;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = new FakeStyle();
  childNodes: FakeNode[] = [];
  dataset: Record<string, string> = {};
  classList = new FakeClassList(this);
  scrollLeft = 0;
  scrollTop = 0;
  scrollHeight = 600;
  clientHeight = 600;
  clientWidth = 390;
  offsetHeight = 48;
  offsetWidth = 240;
  tabIndex = 0;
  checked = false;
  selected = false;
  defaultChecked = false;
  defaultValue = "";
  multiple = false;
  value = "";
  isContentEditable = false;

  private _disabled = false;
  private _type = "";
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Set<EventListener>>();

  constructor(tag: string, doc: FakeDocument | null) {
    super();
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.ownerDocument = doc;
  }

  get disabled(): boolean {
    return this._disabled;
  }
  set disabled(v: boolean) {
    this._disabled = Boolean(v);
    if (this._disabled) this.attrs.set("disabled", "");
    else this.attrs.delete("disabled");
  }

  get type(): string {
    return this._type;
  }
  set type(v: string) {
    this._type = String(v);
    this.attrs.set("type", this._type);
  }

  get options(): FakeElement[] {
    return this.querySelectorAll<FakeElement>("option");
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

  setAttribute(name: string, value: string) {
    const str = String(value);
    this.attrs.set(name, str);
    this.syncDataset(name, str);
    if (name === "disabled") this._disabled = true;
    if (name === "type") this._type = str;
    if (name === "value") this.value = str;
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
    if (name === "disabled") this._disabled = false;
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
  remove() {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...nodes: FakeNode[]) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    for (const n of nodes) this.appendChild(n);
  }
  contains(other: FakeNode | null): boolean {
    let cur: FakeNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest<T = FakeElement>(selector: string): T | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (matchesSelector(cur, selector)) return cur as unknown as T;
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

  addEventListener(type: string, fn: EventListener, opts?: boolean | AddEventListenerOptions) {
    const once = typeof opts === "object" && !!opts?.once;
    const wrapped: EventListener = once
      ? (ev) => {
          this.removeEventListener(type, wrapped);
          fn(ev);
        }
      : fn;
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(wrapped);
  }
  removeEventListener(type: string, fn: EventListener) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: Record<string, unknown> & { type: string; bubbles?: boolean }): boolean {
    if (!ev.target) ev.target = this;
    ev.currentTarget = this;
    const fns = [...(this.listeners.get(ev.type) ?? [])];
    for (const fn of fns) fn(ev as unknown as Event);
    if (ev.bubbles !== false) {
      if (this.parentElement) this.parentElement.dispatchEvent(ev);
      else if (this.ownerDocument) this.ownerDocument.dispatchFromChild(ev);
    }
    return true;
  }

  querySelectorAll<T = FakeElement>(selector: string): T[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const c of node.childNodes) {
        if (c instanceof FakeElement) {
          if (matchesSelector(c, selector)) out.push(c);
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

  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur() {
    if (this.ownerDocument?.activeElement === this) this.ownerDocument.activeElement = null;
  }
  scrollTo(opts?: number | { top?: number }) {
    if (typeof opts === "object" && opts && typeof opts.top === "number") this.scrollTop = opts.top;
  }
  getBoundingClientRect(): DOMRect {
    return makeRect(0, 0, this.offsetWidth, this.offsetHeight);
  }
  getClientRects(): DOMRect[] {
    return [this.getBoundingClientRect()];
  }
}

class FakeDocument {
  nodeType = 9;
  visibilityState: "visible" | "hidden" = "visible";
  defaultView: Record<string, unknown> | null = null;
  activeElement: FakeElement | null = null;
  fonts = { ready: Promise.resolve() };
  documentElement: FakeElement;
  body: FakeElement;
  private listeners = new Map<string, Set<EventListener>>();

  constructor() {
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string) {
    return new FakeElement(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new FakeElement(tag, this);
  }
  createTextNode(text: string) {
    return new FakeText(text, this);
  }
  createComment(data: string) {
    return new FakeComment(data, this);
  }
  querySelector<T = FakeElement>(selector: string): T | null {
    return this.documentElement.querySelector<T>(selector);
  }
  querySelectorAll<T = FakeElement>(selector: string): T[] {
    return this.documentElement.querySelectorAll<T>(selector);
  }
  addEventListener(type: string, fn: EventListener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: EventListener) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: Record<string, unknown> & { type: string }): boolean {
    if (!ev.target) ev.target = this;
    ev.currentTarget = this;
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev as unknown as Event);
    return true;
  }
  dispatchFromChild(ev: Record<string, unknown> & { type: string }) {
    ev.currentTarget = this;
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev as unknown as Event);
  }
}

function reactPropsOf(el: FakeElement): Record<string, unknown> {
  const entry = Object.entries(el).find(([k]) => k.startsWith("__reactProps$"));
  return (entry?.[1] as Record<string, unknown> | undefined) ?? {};
}

async function clickEl(el: FakeElement | null | undefined) {
  expect(el, "Expected clickable element to exist").toBeTruthy();
  expect(el!.disabled, `Expected button "${el!.textContent}" to be enabled`).toBe(false);
  const props = reactPropsOf(el!);
  const onClick = props.onClick as ((e: unknown) => void) | undefined;
  await act(async () => {
    onClick?.({
      type: "click",
      button: 0,
      target: el,
      currentTarget: el,
      preventDefault() {},
      stopPropagation() {},
    });
  });
}

async function changeTextEl(el: FakeElement | null | undefined, value: string) {
  expect(el, "Expected input/textarea element to exist").toBeTruthy();
  el!.value = value;
  const props = reactPropsOf(el!);
  const onChange = props.onChange as ((e: unknown) => void) | undefined;
  await act(async () => {
    onChange?.({
      type: "change",
      target: el,
      currentTarget: el,
      preventDefault() {},
      stopPropagation() {},
    });
  });
}

async function changeCheckboxEl(el: FakeElement | null | undefined, checked: boolean) {
  expect(el, "Expected checkbox element to exist").toBeTruthy();
  el!.checked = checked;
  const props = reactPropsOf(el!);
  const onChange = props.onChange as ((e: unknown) => void) | undefined;
  await act(async () => {
    onChange?.({
      type: "change",
      target: el,
      currentTarget: el,
      preventDefault() {},
      stopPropagation() {},
    });
  });
}

function findButtonByText(root: FakeElement, label: string): FakeElement | null {
  const buttons = root.querySelectorAll<FakeElement>("button");
  return (
    buttons.find((b) => b.textContent.trim() === label) ??
    buttons.find((b) => b.textContent.includes(label)) ??
    null
  );
}

async function flushAsync(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  });
}

interface DomHarness {
  doc: FakeDocument;
  win: Record<string, unknown>;
  container: FakeElement;
  mount: (node: ReturnType<typeof createElement>) => Promise<Root>;
  unmountAll: () => Promise<void>;
}

let dom: DomHarness;
let platform: Platform;
let repo: Repo;
let game: Game;

function installDomEnv(): DomHarness {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const doc = new FakeDocument();
  const winListeners = new Map<string, Set<EventListener>>();
  const storage = new Map<string, string>();
  const localStorageShim = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => {
      storage.set(k, String(v));
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
    clear: () => storage.clear(),
  };

  const win: Record<string, unknown> = {
    innerWidth: 390,
    innerHeight: 844,
    scrollY: 0,
    scrollTo: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    HTMLIFrameElement: class FakeIframe {},
    localStorage: localStorageShim,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    getSelection: () => ({
      isCollapsed: true,
      rangeCount: 0,
      toString: () => "",
      removeAllRanges: () => {},
    }),
    addEventListener(type: string, fn: EventListener) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: Record<string, unknown> & { type: string }) {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev as unknown as Event);
      return true;
    },
  };
  doc.defaultView = win;

  const container = doc.createElement("div");
  doc.body.appendChild(container);

  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("localStorage", localStorageShim);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("Node", FakeNode);
  vi.stubGlobal("HTMLIFrameElement", win.HTMLIFrameElement);
  vi.stubGlobal("matchMedia", win.matchMedia);
  vi.stubGlobal("CSS", { escape: (s: string) => String(s).replace(/["\\]/g, "\\$&") });
  vi.stubGlobal("getComputedStyle", (el: FakeElement) => ({
    position: el?.style?.position || "static",
    overflow: el?.style?.overflow || "visible",
    paddingLeft: "0px",
    paddingRight: "0px",
    paddingTop: "0px",
    paddingBottom: "0px",
    borderTopWidth: "0px",
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class FakeResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("MutationObserver", undefined);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

  const roots: Root[] = [];
  return {
    doc,
    win,
    container,
    async mount(node) {
      const root = createRoot(container as unknown as Element);
      roots.push(root);
      await act(async () => {
        root.render(node);
      });
      await flushAsync();
      return root;
    },
    async unmountAll() {
      while (roots.length) {
        const r = roots.pop()!;
        await act(async () => {
          r.unmount();
        });
      }
    },
  };
}

function makeAppValue(overrides: Partial<AppValue> = {}): AppValue {
  return {
    platform,
    game,
    profile: {
      id: "prof-1",
      keySlot: "slot-1",
      name: "测试服务",
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      mainModel: "deepseek-chat",
      auxModel: null,
      includeUsage: true,
      allowHttp: false,
    },
    setProfile: vi.fn(),
    reading: { ...DEFAULT_READING, motion: "off" },
    setReading: vi.fn(),
    devMode: false,
    setDevMode: vi.fn(),
    route: { name: "home" },
    push: vi.fn(),
    replace: vi.fn(),
    pop: vi.fn(),
    toast: vi.fn(),
    ask: vi.fn(async () => true),
    askName: vi.fn(async () => null),
    ...overrides,
  };
}

beforeEach(async () => {
  invalidatePlayViewCache();
  dom = installDomEnv();
  platform = await createMemoryPlatform();
  game = await Game.open(platform, {
    slot: "slot-1",
    url: "https://api.deepseek.com/v1/chat/completions",
    model: "deepseek-chat",
    auxModel: "deepseek-chat",
    includeUsage: true,
  });
  repo = game.repo;
  await repo.setSetting("notifyAsked", true);
});

afterEach(async () => {
  await dom.unmountAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// 1. A1 + A8 + D10 + D19: NewGame Failure Hardening, NoticeCard & Draft Flush
// ---------------------------------------------------------------------------

describe("A1 + A8 + D10 + D19: NewGame failure hardening, unified NoticeCard, resume continue & draft flush", () => {
  it("A1 + A8: resets phase to form, preserves streamed partial prose, and surfaces real error cause in NoticeCard when createWorld rejects", async () => {
    const appVal = makeAppValue({ route: { name: "newgame" } });
    vi.spyOn(game, "createWorld").mockImplementation(async (_input, onEvent) => {
      onEvent({ type: "text", delta: "风雪夜，客栈灯火摇曳。", full: "风雪夜，客栈灯火摇曳。" });
      throw new Error("当前环境未连接原生执行核心");
    });

    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));

    await changeTextEl(dom.doc.querySelector('[aria-label="名字"]'), "沈舟");
    await changeTextEl(dom.doc.querySelector('[aria-label="身份与处境"]'), "西市行商");

    await clickEl(findButtonByText(dom.doc.body, "开始"));
    await flushAsync();

    // Must NOT stay stuck on 落笔中…, must return to form and render unified NoticeCard
    expect(dom.doc.body.textContent).not.toContain("落笔中…");
    expect(dom.doc.querySelector('[aria-label="名字"]')).toBeTruthy();

    const noticeEl = dom.doc.querySelector(".notice.notice-bad");
    expect(noticeEl).toBeTruthy();
    expect(noticeEl!.textContent).toContain("当前环境未连接原生执行核心");
    expect(noticeEl!.textContent).not.toContain("这次没有写成。");

    const partialEl = dom.doc.querySelector(".partial-prose");
    expect(partialEl).toBeTruthy();
    expect(partialEl!.textContent).toContain("风雪夜，客栈灯火摇曳。");

    // 查看原因 opens FailureSheet with underlying detail
    const whyBtn = findButtonByText(dom.doc.body, "查看原因");
    expect(whyBtn).toBeTruthy();
    await clickEl(whyBtn);
    expect(dom.doc.body.textContent).toContain("当前环境未连接原生执行核心");
  });

  it("A1: retryOpening resets phase to form, keeps runId retryable, and surfaces real error when retryRun().done rejects without a failed event", async () => {
    const appVal = makeAppValue({ route: { name: "newgame" } });
    vi.spyOn(game, "createWorld").mockImplementation(async (_input, onEvent) => {
      onEvent({
        type: "failed",
        reason: "http",
        status: 502,
        runId: "run-open-retry-1",
        partialSaved: false,
        detail: "502 Bad Gateway",
      });
      return null;
    });
    vi.spyOn(game, "retryRun").mockImplementation(() => ({
      done: Promise.reject(new Error("故事租约正被后台占用")),
      stop: () => {},
      catchUp: async () => {},
      detach: () => {},
    }));

    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));
    await changeTextEl(dom.doc.querySelector('[aria-label="名字"]'), "沈舟");
    await changeTextEl(dom.doc.querySelector('[aria-label="身份与处境"]'), "西市行商");

    await clickEl(findButtonByText(dom.doc.body, "开始"));
    await flushAsync();

    const retryBtn = findButtonByText(dom.doc.body, "再试一次");
    expect(retryBtn).toBeTruthy();
    await clickEl(retryBtn);
    await flushAsync();

    expect(dom.doc.body.textContent).not.toContain("落笔中…");
    expect(dom.doc.body.textContent).toContain("故事租约正被后台占用");
    // Retry button for run-open-retry-1 remains available after rejection
    expect(findButtonByText(dom.doc.body, "再试一次")).toBeTruthy();
  });

  it("A1: NewGame assist() resets assisting state in finally when game.assist rejects", async () => {
    const appVal = makeAppValue({ route: { name: "newgame" } });
    vi.spyOn(game, "assist").mockRejectedValueOnce(new Error("辅助请求暂时繁忙"));

    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));
    const assistBtn = dom.doc.querySelector('[aria-label="AI 补全空着的设定"]');
    expect(assistBtn).toBeTruthy();

    await clickEl(assistBtn);
    await flushAsync();

    const afterBtn = dom.doc.querySelector('[aria-label="AI 补全空着的设定"]');
    expect(afterBtn).toBeTruthy();
    expect(afterBtn!.disabled).toBe(false);
    expect(appVal.toast).toHaveBeenCalledWith("辅助请求暂时繁忙");
  });

  it("D10: resumed opening that failed after producing partial prose offers '接着写完' (mode: 'continue') in both settled and live-followed states", async () => {
    // 1. Direct unit check on resolveResumedOpeningState when proseSaved is false but partialText exists
    const settledPartial = resolveResumedOpeningState(
      {
        id: "open-partial-1",
        status: "failed",
        error: "stream cut",
        reason: "http",
        proseSaved: false,
        partialText: "冬月十七，暮雪初歇，城门将闭。",
      },
      0,
    );
    expect(settledPartial).toMatchObject({
      mode: "settled",
      failedRun: {
        id: "open-partial-1",
        proseSaved: false,
        partialText: "冬月十七，暮雪初歇，城门将闭。",
        mode: "continue",
      },
    });
    expect(openingRetryMode({ proseSaved: false, partialText: "冬月十七", reason: "http" })).toBe("continue");
    expect(openingRetryMode({ proseSaved: false, partialText: undefined, reason: "http" })).toBe("retry");
    expect(formatThrownOpeningError(new Error("SQLITE_BUSY: database is locked")).message).toContain("SQLITE_BUSY");

    // 2. Mounted NewGame following a running resumeRunId that streams partial prose then fails
    let emitFollow!: (e: TurnEvent) => void;
    let resolveFollow!: () => void;
    vi.spyOn(game, "unfinishedOpening").mockResolvedValueOnce({
      id: "open-live-1",
      worldId: "w-pending-1",
      status: "running",
      error: null,
      kind: "opening",
      steps: 0,
      total: 0,
      hasText: true,
      partialText: "城门鼓声方起，",
      proseSaved: false,
      failure: null,
      reason: null,
    } as SavedExecution & { worldId: string });
    vi.spyOn(game, "followExecution").mockImplementationOnce((_id, onEvent) => {
      emitFollow = onEvent;
      return {
        done: new Promise<void>((r) => {
          resolveFollow = r;
        }),
        stop: () => {},
        catchUp: async () => {},
        detach: () => {},
      };
    });

    const appVal = makeAppValue({ route: { name: "newgame", resumeRunId: "open-live-1" } });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(NewGame, { resumeRunId: "open-live-1", resumeSeq: 1 }),
      }),
    );

    await act(async () => {
      emitFollow({ type: "text", delta: "行旅匆匆。", full: "城门鼓声方起，行旅匆匆。" });
      emitFollow({
        type: "failed",
        reason: "http",
        status: 500,
        partialSaved: false,
        detail: "500 upstream error",
      });
      resolveFollow();
    });
    await flushAsync();

    expect(findButtonByText(dom.doc.body, "接着写完")).toBeTruthy();
    expect(findButtonByText(dom.doc.body, "再试一次")).toBeNull();
    expect(dom.doc.querySelector(".partial-prose")?.textContent).toContain("城门鼓声方起，行旅匆匆。");
  });

  it("D19: tapping '开始' within the 500ms draft-save debounce window immediately flushes the latest form and idea edits", async () => {
    const appVal = makeAppValue({ route: { name: "newgame" } });
    vi.spyOn(game, "createWorld").mockImplementation(async (_input, onEvent) => {
      onEvent({
        type: "failed",
        reason: "network",
        runId: "run-draft-flush",
        partialSaved: false,
      });
      return null;
    });

    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));

    // Edit fields and immediately click 开始 without waiting 500ms
    await changeTextEl(dom.doc.querySelector('[aria-label="一句话想法"]'), "在边城开一间脚店");
    await changeTextEl(dom.doc.querySelector('[aria-label="故事设定"]'), "北境雪关，商旅往来之地");
    await changeTextEl(dom.doc.querySelector('[aria-label="名字"]'), "林远");
    await changeTextEl(dom.doc.querySelector('[aria-label="身份与处境"]'), "初来乍到的掌柜");

    await clickEl(findButtonByText(dom.doc.body, "开始"));
    await flushAsync();

    const saved = await repo.getSetting<Record<string, unknown> | null>("newgameDraft", null);
    expect(saved).toMatchObject({
      idea: "在边城开一间脚店",
      premise: "北境雪关，商旅往来之地",
      name: "林远",
      identity: "初来乍到的掌柜",
    });
  });
});

// ---------------------------------------------------------------------------
// 2. C1 + D20: App Route-Level Code Splitting, Paper Fallback, Idle Prefetch & Reading Flush
// ---------------------------------------------------------------------------

describe("C1 + D20: App route-level code splitting, paper Suspense fallback, idle prefetch & reading flush", () => {
  it("C1: extracts sweepDraftKey into setupDraft.ts (re-exported by Setup.tsx), defines all 7 lazy loaders, and schedules idle prefetch with fallback", async () => {
    expect(reexportedSweepDraftKey).toBe(sweepDraftKey);
    expect(LAZY_SCREEN_LOADERS).toHaveLength(7);

    // Verify sweepDraftKey cleans abandoned draft key slots
    await repo.setSetting(DRAFT_SLOT_SETTING, "draft-stale-1");
    const removeSpy = vi.spyOn(platform.secrets, "remove");
    await sweepDraftKey(platform, repo);
    expect(removeSpy).toHaveBeenCalledWith("draft-stale-1");
    expect(await repo.getSetting(DRAFT_SLOT_SETTING, null)).toBeNull();

    // 1. Uses requestIdleCallback when available
    let idleCb: (() => void) | null = null;
    const cancelIdle = vi.fn();
    const onPrefetch1 = vi.fn();
    const cancel1 = scheduleIdleScreenPrefetch(onPrefetch1, {
      requestIdleCallback: (cb) => {
        idleCb = cb;
        return 42;
      },
      cancelIdleCallback: cancelIdle,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    expect(onPrefetch1).not.toHaveBeenCalled();
    idleCb!();
    expect(onPrefetch1).toHaveBeenCalledTimes(1);
    cancel1();
    expect(cancelIdle).toHaveBeenCalledWith(42);

    // 2. Falls back to setTimeout(..., 600) when requestIdleCallback is unavailable
    vi.useFakeTimers();
    try {
      const onPrefetch2 = vi.fn();
      scheduleIdleScreenPrefetch(onPrefetch2, {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      });
      vi.advanceTimersByTime(599);
      expect(onPrefetch2).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onPrefetch2).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    // 3. Navigating to an unresolved lazy route shows paper-colored Suspense fallback without white flash
    vi.resetModules();
    vi.doMock("./screens/Guide", () => new Promise(() => {}));
    try {
      const p = await createMemoryPlatform();
      const platformMod = await import("../platform");
      vi.spyOn(platformMod, "getPlatform").mockResolvedValue(p);
      const { default: LazyTestApp } = await import("./App");
      await dom.mount(createElement(LazyTestApp));
      await flushAsync(12);

      // Navigate from Home to Guide (which stays pending)
      await clickEl(findButtonByText(dom.doc.body, "游玩指南"));
      await flushAsync(4);

      const fallbackMain = dom.doc.querySelector<FakeElement>("main.page.app-lazy-fallback");
      expect(fallbackMain).toBeTruthy();
      expect(fallbackMain!.getAttribute("aria-busy")).toBe("true");
      expect(fallbackMain!.style.background).toContain("var(--paper");
      expect(fallbackMain!.style.minHeight).toBe("100dvh");
    } finally {
      vi.doUnmock("./screens/Guide");
    }
  });

  it("D20: flushes debounced reading settings immediately on visibilitychange (hidden) and pagehide before 200ms elapses", async () => {
    vi.resetModules();
    const p = await createMemoryPlatform();
    const platformMod = await import("../platform");
    vi.spyOn(platformMod, "getPlatform").mockResolvedValue(p);

    const { default: FreshApp } = await import("./App");
    await dom.mount(createElement(FreshApp));
    await flushAsync(12);

    // Switch home view on Home screen to trigger setReading (200ms debounce)
    const state = sampleState();
    await migrate(p);
    await new Repo(p).createWorld({
      title: "风雪关山",
      eraId: "free",
      opening: { parentId: null, kind: "opening", narrative: "晨雾渐散。", state },
    });
    // Trigger world list reload
    await act(async () => {
      dom.doc.visibilityState = "visible";
      dom.doc.dispatchEvent({ type: "visibilitychange" });
    });
    await flushAsync(10);

    // Toggle space switch to 书斋 -> calls setReading({ ...reading, homeTab: "library" })
    const libBtn = findButtonByText(dom.doc.body, "书斋");
    expect(libBtn).toBeTruthy();
    await clickEl(libBtn);

    // Before 200ms debounce expires, simulate OS backgrounding via visibilitychange -> hidden
    const freshRepo = new Repo(p);
    await act(async () => {
      dom.doc.visibilityState = "hidden";
      dom.doc.dispatchEvent({ type: "visibilitychange" });
    });
    await flushAsync(4);

    const savedOnHidden = await freshRepo.getSetting<Partial<Reading> | null>("reading", null);
    expect(savedOnHidden?.homeTab).toBe("library");

    // Toggle back to 穿越 and flush immediately via pagehide before 200ms expires
    dom.doc.visibilityState = "visible";
    const storiesBtn = findButtonByText(dom.doc.body, "穿越");
    expect(storiesBtn).toBeTruthy();
    await clickEl(storiesBtn);

    await act(async () => {
      (dom.win.dispatchEvent as (ev: { type: string }) => boolean)({ type: "pagehide" });
    });
    await flushAsync(4);

    const savedOnPageHide = await freshRepo.getSetting<Partial<Reading> | null>("reading", null);
    expect(savedOnPageHide?.homeTab).toBe("stories");
  });
});

// ---------------------------------------------------------------------------
// 3. D13: Rapid Double-Tap Ripple Overflow Restoration
// ---------------------------------------------------------------------------

describe("D13: rapid double-tap ripple animation preserves and restores original inline overflow", () => {
  it("restores original overflow and position only after the last active ripple completes", () => {
    dom.doc.documentElement.dataset.motion = "rich";
    const cleanup = installRipples();
    try {
      const btn = dom.doc.createElement("button");
      btn.className = "primary";
      btn.style.overflow = "visible";
      dom.doc.body.appendChild(btn);

      // Rapid double-tap before any animationend
      btn.dispatchEvent({ type: "pointerdown", button: 0, clientX: 20, clientY: 12, bubbles: true });
      btn.dispatchEvent({ type: "pointerdown", button: 0, clientX: 40, clientY: 16, bubbles: true });

      const ripples = btn.querySelectorAll<FakeElement>(".ripple");
      expect(ripples).toHaveLength(2);
      expect(btn.style.overflow).toBe("hidden");
      expect(btn.style.position).toBe("relative");

      // First ripple finishes -> second still active, must stay clipped
      ripples[0]!.dispatchEvent({ type: "animationend", bubbles: false });
      expect(btn.querySelectorAll(".ripple")).toHaveLength(1);
      expect(btn.style.overflow).toBe("hidden");

      // Second ripple finishes -> must restore original "visible" overflow and "" position!
      ripples[1]!.dispatchEvent({ type: "animationend", bubbles: false });
      expect(btn.querySelectorAll(".ripple")).toHaveLength(0);
      expect(btn.style.overflow).toBe("visible");
      expect(btn.style.position).toBe("");
    } finally {
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. D14: FactSyncSheet Under React StrictMode
// ---------------------------------------------------------------------------

describe("D14: FactSyncSheet autoStart under React StrictMode", () => {
  it("starts runFactSync cleanly without immediately cancelling itself on StrictMode double-effect invocation", async () => {
    const cancelSpy = vi.fn();
    let resolveSync!: (v: PlayerRevisionPreview & { unchanged: boolean }) => void;
    const runSpy = vi.spyOn(game, "runFactSync").mockImplementation(() => ({
      cancel: cancelSpy,
      done: new Promise((resolve) => {
        resolveSync = resolve;
      }),
    }));

    const anchor: WritingAnchor = {
      worldId: "w-1",
      lineId: "l-1",
      headId: "n-1",
      nodeId: "n-1",
      original: "旧的段落文字。",
    };
    const appVal = makeAppValue();

    await dom.mount(
      createElement(
        StrictMode,
        null,
        createElement(AppProvider, {
          value: appVal,
          children: createElement(FactSyncSheet, {
            ask: {
              anchor,
              text: "改后的段落文字。",
              latest: true,
              autoStart: true,
            },
            onTextOnly: async () => {},
            onAdopt: async () => {},
            onClose: () => {},
          }),
        }),
      ),
    );

    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(dom.doc.body.textContent).toContain("AI 正在对照改动整理记录");

    await act(async () => {
      resolveSync({
        anchor,
        range: { start: 0, end: 7 },
        hint: "",
        narrative: "改后的段落文字。",
        replacement: "改后的段落文字。",
        record: {},
        note: "",
        writingVersion: "v1",
        unchanged: true,
        recordChanges: [],
      });
    });
    await flushAsync();

    expect(cancelSpy).not.toHaveBeenCalled();
    expect(dom.doc.body.textContent).toContain("看下来只是措辞变了，事实不用改。");
  });
});

// ---------------------------------------------------------------------------
// 5. D15 + D18 + D22 + A1(Play): Play Screen, useGeneration & usePlayDraft
// ---------------------------------------------------------------------------

describe("D15 + D18 + D22 + Play A1: Play failure action clearing, transient cursor error resilience & draft state", () => {
  async function createSampleWorld() {
    const state = sampleState();
    const created = await repo.createWorld({
      title: "暮鼓长安",
      eraId: "free",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "初入坊市，细雨微凉。",
        choices: ["走进茶肆"],
        state,
      },
    });
    return created.world.id;
  }

  it("D15: clearing an auto-restored failed action in the composer and tapping '继续' sends a fresh continue instead of resending the cleared action", async () => {
    const worldId = await createSampleWorld();
    const appVal = makeAppValue({ route: { name: "play", worldId } });

    const playCalls: Array<{ mode: string; text: string; directorNote?: string | null }> = [];
    vi.spyOn(game, "currentExecution").mockResolvedValue(null);
    const retrySpy = vi.spyOn(game, "retryRun");
    vi.spyOn(game, "play").mockImplementation((_wid, action, onEvent) => {
      playCalls.push(action);
      if (playCalls.length === 1) {
        queueMicrotask(() => {
          onEvent({
            type: "failed",
            reason: "network",
            runId: "run-failed-action-1",
            partialSaved: false,
          });
        });
      }
      return {
        done: Promise.resolve(),
        stop: () => {},
        catchUp: async () => {},
        detach: () => {},
      };
    });

    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId }),
      }),
    );

    const textarea = dom.doc.querySelector<FakeElement>("textarea");
    expect(textarea).toBeTruthy();

    // 1. Type an action and send -> fails and auto-restores into composer
    await changeTextEl(textarea, "拔剑拦住去路");
    await clickEl(findButtonByText(dom.doc.body, "发送"));
    await flushAsync();

    expect(playCalls).toHaveLength(1);
    expect(playCalls[0]).toMatchObject({ mode: "do", text: "拔剑拦住去路" });
    expect(textarea!.value).toBe("拔剑拦住去路");

    // 2. Player clears the restored text and taps bottom "继续"
    await changeTextEl(textarea, "");
    const continueBtn = findButtonByText(dom.doc.body, "继续");
    expect(continueBtn).toBeTruthy();
    await clickEl(continueBtn);
    await flushAsync();

    expect(retrySpy).not.toHaveBeenCalled();
    expect(playCalls).toHaveLength(2);
    expect(playCalls[1]).toMatchObject({ mode: "continue", text: "" });
  });

  it("A1 (Play): synchronous throw in game.play resets busy state, restores composer input, and surfaces real error cause", async () => {
    const worldId = await createSampleWorld();
    const appVal = makeAppValue({ route: { name: "play", worldId } });

    vi.spyOn(game, "currentExecution").mockResolvedValue(null);
    vi.spyOn(game, "play").mockImplementation(() => {
      throw new Error("当前环境未连接原生执行核心");
    });

    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId }),
      }),
    );

    const textarea = dom.doc.querySelector<FakeElement>("textarea");
    await changeTextEl(textarea, "推门入内");
    await clickEl(findButtonByText(dom.doc.body, "发送"));
    await flushAsync();

    // Not stuck busy ("停止"), prompt restored, real error displayed
    expect(findButtonByText(dom.doc.body, "停止")).toBeNull();
    expect(textarea!.value).toBe("推门入内");
    expect(dom.doc.body.textContent).toContain("当前环境未连接原生执行核心");
  });

  it("D18: transient tree.cursor error keeps Play alive and toasts without calling pop(), whereas genuine missing world calls pop()", async () => {
    const worldId = await createSampleWorld();
    const popSpy = vi.fn();
    const toastSpy = vi.fn();
    const appVal = makeAppValue({
      route: { name: "play", worldId },
      pop: popSpy,
      toast: toastSpy,
    });
    vi.spyOn(game, "currentExecution").mockResolvedValue(null);

    // 1. Transient SQLITE_BUSY on initial mount -> does NOT pop(), shows retry UI, then recovers
    const cursorSpy = vi.spyOn(tree, "cursor").mockRejectedValueOnce(new Error("SQLITE_BUSY: database is locked"));

    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId }),
      }),
    );

    expect(popSpy).not.toHaveBeenCalled();
    expect(toastSpy).toHaveBeenCalledWith("暂时没能读取故事进度，请稍后再试");
    const retryLoadBtn = findButtonByText(dom.doc.body, "再试一次");
    expect(retryLoadBtn).toBeTruthy();

    await clickEl(retryLoadBtn);
    await flushAsync();
    expect(dom.doc.body.textContent).toContain("初入坊市，细雨微凉。");

    // 2. Transient SQLITE_BUSY during a subsequent refresh while reading -> keeps story on screen, never pops
    cursorSpy.mockRejectedValueOnce(new Error("数据库暂时繁忙"));
    await act(async () => {
      game.notifyAgentChange(worldId);
    });
    await flushAsync();

    expect(popSpy).not.toHaveBeenCalled();
    expect(toastSpy).toHaveBeenCalledWith("数据库暂时繁忙");
    expect(dom.doc.body.textContent).toContain("初入坊市，细雨微凉。");

    await dom.unmountAll();
    cursorSpy.mockRestore();

    // 3. Genuine missing world (!world) -> calls pop()
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: "non-existent-world-id" }),
      }),
    );
    expect(popSpy).toHaveBeenCalledTimes(1);
  });

  it("D22: usePlayDraft.clearIfMatches clears matching text and note without nested setState updater side effects under StrictMode", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let latestDraft!: ReturnType<typeof usePlayDraft>;

    function DraftProbe() {
      latestDraft = usePlayDraft(game, "w-draft-1", true, false);
      useEffect(() => {}, [latestDraft.input, latestDraft.note, latestDraft.noteOpen]);
      return null;
    }

    await dom.mount(createElement(StrictMode, null, createElement(DraftProbe)));

    await act(async () => {
      latestDraft.restore({ mode: "say", text: "请问掌柜贵姓？", note: "语气客气" }, true);
    });
    expect(latestDraft.input).toBe("请问掌柜贵姓？");
    expect(latestDraft.note).toBe("语气客气");
    expect(latestDraft.noteOpen).toBe(true);

    await act(async () => {
      latestDraft.clearIfMatches({ mode: "say", text: "请问掌柜贵姓？", note: "语气客气" });
    });
    expect(latestDraft.input).toBe("");
    expect(latestDraft.note).toBe("");
    expect(latestDraft.noteOpen).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 6. D21: AskSheet Handoff to Companion Excludes Failed / Empty / Incomplete Answers
// ---------------------------------------------------------------------------

describe("D21: AskSheet handoff to Companion filters out failed, empty, stopped, and incomplete answers", () => {
  it("excludes empty, failed, stopped, and still-streaming answers when handing off to CompanionScreen", async () => {
    expect(
      verifiedAskTurns([
        { q: "东市何时开市？", a: "日中击鼓二百下开市。", pending: false },
        { q: "空答问题", a: "没有查到。", pending: false, incomplete: true },
        { q: "报错问题", a: "这次没查到，稍后再试。", pending: false, incomplete: true },
        { q: "半截中断问题", a: "据旧志所载，此地原为……", pending: false, incomplete: true },
        { q: "停止问题", a: "已停止。", pending: false, incomplete: true },
        { q: "仍在流式输出问题", a: "正在生成半截文字……", pending: true },
      ]),
    ).toEqual([{ q: "东市何时开市？", a: "日中击鼓二百下开市。" }]);

    let callIdx = 0;
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(game, "ask").mockImplementation((_wid, _q, onText, signal) => {
      callIdx++;
      if (callIdx === 1) {
        onText("西市掌柜姓王，熟悉胡商行情。");
        return Promise.resolve("西市掌柜姓王，熟悉胡商行情。");
      }
      if (callIdx === 2) {
        return Promise.resolve("   ");
      }
      if (callIdx === 3) {
        onText("只说到一半便断了");
        return Promise.reject(new Error("网络中断"));
      }
      capturedSignal = signal;
      onText("还在流式查资料……");
      return new Promise<string>(() => {});
    });

    const pushSpy = vi.fn();
    const onCloseSpy = vi.fn();
    const appVal = makeAppValue({ push: pushSpy });

    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(AskSheet, {
          worldId: "w-ask-1",
          onClose: onCloseSpy,
        }),
      }),
    );

    const askInput = () => dom.doc.querySelector<FakeElement>('[aria-label="想问什么"]');

    // Q1: verified complete answer
    await changeTextEl(askInput(), "王掌柜是谁？");
    await clickEl(findButtonByText(dom.doc.body, "问"));
    await flushAsync();

    // Q2: empty answer -> "没有查到。"
    await changeTextEl(askInput(), "冷门偏僻之事？");
    await clickEl(findButtonByText(dom.doc.body, "问"));
    await flushAsync();

    // Q3: failed mid-stream answer
    await changeTextEl(askInput(), "城北有何异动？");
    await clickEl(findButtonByText(dom.doc.body, "问"));
    await flushAsync();

    // Q4: still streaming when user clicks 转到伴聊深聊
    await changeTextEl(askInput(), "漕运何时恢复？");
    await clickEl(findButtonByText(dom.doc.body, "问"));
    await flushAsync(2);

    await clickEl(findButtonByText(dom.doc.body, "转到伴聊深聊"));
    await flushAsync();

    expect(capturedSignal?.aborted).toBe(true);
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy).toHaveBeenCalledTimes(1);
    expect(pushSpy.mock.calls[0]![0]).toMatchObject({
      name: "companion",
      worldId: "w-ask-1",
      gear: "research",
      handoff: {
        asked: [{ q: "王掌柜是谁？", a: "西市掌柜姓王，熟悉胡商行情。" }],
      },
    });
  });
});

// ---------------------------------------------------------------------------
// 7. H20: UpdateSheet Auto-Update Toggle Rollback & Toast on Save Failure
// ---------------------------------------------------------------------------

describe("H20: UpdateSheet auto-update toggle rolls back and toasts on persistence failure", () => {
  it("reverts checkbox state and shows plain Chinese toast if repo.setSetting('autoUpdate') rejects", async () => {
    const androidPlatform: Platform = {
      ...platform,
      name: "android",
      update: {
        download: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        fetchText: vi.fn(async () => ""),
        install: vi.fn(async () => "started" as const),
        canInstall: vi.fn(async () => true),
        packageStatus: vi.fn(async () => ({
          downloaded: false,
          verified: false,
          bytes: 0,
          canInstall: true,
        })),
        devSource: vi.fn(async () => ({ available: false, url: null })),
        setDevSource: vi.fn(async () => {}),
      },
    };
    const androidGame = await Game.open(androidPlatform);
    const androidRepo = androidGame.repo;
    const toastSpy = vi.fn();

    const origSetSetting = androidRepo.setSetting.bind(androidRepo);
    let rejectAutoUpdateSave!: (err: Error) => void;
    vi.spyOn(androidRepo, "setSetting").mockImplementation((key: string, value: unknown) => {
      if (key === "autoUpdate") {
        return new Promise<void>((_resolve, reject) => {
          rejectAutoUpdateSave = reject;
        });
      }
      return origSetSetting(key, value);
    });

    const release: ReleaseInfo = {
      version: "9.9.9",
      name: "v9.9.9",
      url: "https://github.com/example/release/tag/v9.9.9",
      publishedAt: "2026-11-29T10:00:00Z",
      prerelease: false,
      notes: "- 修复若干体验问题",
      assets: [
        {
          name: "lishi-9.9.9-arm64-v8a.apk",
          url: "https://github.com/example/lishi-9.9.9.apk",
          size: 20 * 1024 * 1024,
          sha256: "a".repeat(64),
        },
      ],
    };

    const appVal = makeAppValue({
      platform: androidPlatform,
      game: androidGame,
      toast: toastSpy,
    });

    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(UpdateSheet, { release, onClose: () => {} }),
      }),
    );

    const checkbox = dom.doc.querySelector<FakeElement>('input[type="checkbox"]');
    expect(checkbox).toBeTruthy();
    expect(checkbox!.checked).toBe(false);

    await changeCheckboxEl(checkbox, true);
    expect(checkbox!.checked).toBe(true);

    await act(async () => {
      rejectAutoUpdateSave(new Error("SQLITE_FULL: disk full"));
    });
    await flushAsync();

    // Rolled back to false and toasted!
    expect(checkbox!.checked).toBe(false);
    expect(toastSpy).toHaveBeenCalledWith("没能保存自动更新设置，请稍后再试");
  });
});
