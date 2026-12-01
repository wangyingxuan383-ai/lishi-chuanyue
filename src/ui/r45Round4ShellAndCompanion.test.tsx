import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanionClient } from "../engine/companion";
import { exportWorld } from "../engine/archive";
import { eraPack } from "../engine/era";
import { packCards } from "../engine/era/card";
import { Game } from "../engine/game";
import { applyRecord } from "../engine/state/apply";
import { fakeLlm } from "../engine/testing/fakeLlm";
import { sampleState } from "../engine/testing/fixtures";
import type { Platform } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import { AppProvider, DEFAULT_READING, type AppValue } from "./app/context";
import { LazyBoundary, lazyWithRetry } from "./app/lazyWithRetry";
import CompanionScreen from "./screens/CompanionScreen";
import Home from "./screens/Home";
import * as PlayMod from "./screens/Play";

// ---------------------------------------------------------------------------
// Minimal DOM environment with MutationObserver + RAF for React 19 in Vitest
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

interface FakeMutationRecord {
  type: "childList";
  target: FakeElement;
  addedNodes: FakeNode[];
  removedNodes: FakeNode[];
}

class FakeMutationObserver {
  static instances = new Set<FakeMutationObserver>();
  private targets: Array<{ target: FakeNode; subtree: boolean }> = [];
  private queue: FakeMutationRecord[] = [];
  private scheduled = false;
  private active = true;

  constructor(private callback: (records: FakeMutationRecord[], observer: FakeMutationObserver) => void) {}

  observe(target: FakeNode, options?: { childList?: boolean; subtree?: boolean }) {
    if (!options?.childList) return;
    this.active = true;
    this.targets.push({ target, subtree: Boolean(options.subtree) });
    FakeMutationObserver.instances.add(this);
  }

  disconnect() {
    this.active = false;
    this.targets = [];
    this.queue = [];
    FakeMutationObserver.instances.delete(this);
  }

  takeRecords(): FakeMutationRecord[] {
    const out = this.queue;
    this.queue = [];
    return out;
  }

  notifyChildList(target: FakeElement, addedNodes: FakeNode[], removedNodes: FakeNode[]) {
    if (!this.active) return;
    const matched = this.targets.some(({ target: observed, subtree }) => {
      if (observed === target) return true;
      if (!subtree) return false;
      let cur: FakeNode | null = target.parentNode;
      while (cur) {
        if (cur === observed) return true;
        cur = cur.parentNode;
      }
      return false;
    });
    if (!matched) return;
    this.queue.push({ type: "childList", target, addedNodes, removedNodes });
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        if (!this.active || this.queue.length === 0) return;
        const records = this.queue;
        this.queue = [];
        this.callback(records, this);
      });
    }
  }
}

function emitChildListMutation(target: FakeElement, addedNodes: FakeNode[], removedNodes: FakeNode[]) {
  if (addedNodes.length === 0 && removedNodes.length === 0) return;
  for (const obs of [...FakeMutationObserver.instances]) {
    obs.notifyChildList(target, addedNodes, removedNodes);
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

  const negations: string[] = [];
  rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner: string) => {
    negations.push(inner.trim());
    return "";
  });
  for (const neg of negations) {
    if (matchCompound(el, neg)) return false;
  }
  if (!rest) return true;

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

  let expectedId: string | null = null;
  rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_, id: string) => {
    expectedId = id;
    return "";
  });
  if (expectedId !== null && el.id !== expectedId) return false;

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
    emitChildListMutation(this, [child], []);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!refNode) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(refNode);
      if (idx >= 0) this.childNodes.splice(idx, 0, child);
      else this.childNodes.push(child);
    }
    emitChildListMutation(this, [child], []);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      emitChildListMutation(this, [], [child]);
    }
    return child;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...nodes: FakeNode[]) {
    const removed = [...this.childNodes];
    for (const c of removed) c.parentNode = null;
    this.childNodes = [];
    for (const n of nodes) {
      if (n.parentNode) n.parentNode.removeChild(n);
      n.parentNode = this;
      this.childNodes.push(n);
    }
    emitChildListMutation(this, nodes, removed);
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

function findButtonByText(root: FakeElement, label: string): FakeElement | null {
  const buttons = root.querySelectorAll<FakeElement>("button");
  return (
    buttons.find((b) => b.textContent.trim() === label) ??
    buttons.find((b) => b.textContent.includes(label)) ??
    null
  );
}

async function flushAsync(ticks = 8) {
  await act(async () => {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  });
}

async function flushTimersAndMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 25));
    await Promise.resolve();
  });
}

interface DomHarness {
  doc: FakeDocument;
  win: Record<string, unknown> & { dispatchEvent: (ev: Record<string, unknown> & { type: string }) => boolean };
  container: FakeElement;
  setViewportWidth: (w: number) => void;
  mount: (node: ReactNode) => Promise<Root>;
  unmountAll: () => Promise<void>;
}

let dom: DomHarness;
let platform: Platform;
let game: Game;

const LLM = {
  slot: "main",
  url: "https://api.example.invalid/v1/chat/completions",
  model: "deepseek-chat",
  auxModel: undefined,
  includeUsage: true,
};

function evalMediaQuery(query: string, width: number): boolean {
  const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query);
  if (maxMatch) return width <= Number(maxMatch[1]);
  const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query);
  if (minMatch) return width >= Number(minMatch[1]);
  if (query.includes("pointer: fine")) return true;
  return false;
}

function installDomEnv(): DomHarness {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  FakeMutationObserver.instances.clear();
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

  let currentWidth = 390;
  const win: Record<string, unknown> = {
    get innerWidth() {
      return currentWidth;
    },
    innerHeight: 844,
    scrollY: 0,
    scrollTo: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    MutationObserver: FakeMutationObserver,
    HTMLIFrameElement: class FakeIframe {},
    localStorage: localStorageShim,
    matchMedia: (q: string) => ({
      matches: evalMediaQuery(q, currentWidth),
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
  vi.stubGlobal("MutationObserver", FakeMutationObserver);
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
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));

  const roots: Root[] = [];
  return {
    doc,
    win: win as DomHarness["win"],
    container,
    setViewportWidth(w: number) {
      currentWidth = w;
    },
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
      keySlot: "main",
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

async function seedTangWorld(title = "天宝风雪") {
  const pack = eraPack("tang-748")!;
  const seed = sampleState();
  seed.version = 2;
  seed.time = { start: "天宝七载 冬月十七", date: structuredClone(pack.start.date), startHour: 9, elapsedMinutes: 0 };
  seed.protagonist.name = "李安";
  Object.assign(seed, packCards(pack));
  const state = applyRecord(
    seed,
    {
      place: "西市邸店",
      people: [{ name: "王掌柜", role: "邸店掌柜", attitude: "友善", note: "正在算账" }],
    },
    { mode: "do", difficulty: "标准", currency: pack.currency },
    { advanceTime: false },
  ).state;

  return await game.repo.createWorld({
    title,
    eraId: pack.id,
    settings: { premise: "天宝七载冬，长安风雪。" },
    opening: {
      parentId: null,
      kind: "opening",
      narrative: "初雪落满西市屋檐。",
      state,
      meta: { setup: { arrival: "魂穿", hint: "", organize: false } },
    },
  });
}

beforeEach(async () => {
  dom = installDomEnv();
  platform = await createMemoryPlatform(fakeLlm([]));
  game = await Game.open(platform, LLM);
});

afterEach(async () => {
  await dom.unmountAll();
  FakeMutationObserver.instances.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("R45 Round 4: App Shell, Home Seals, and Companion Memoized Closures (R45-T004)", () => {
  it("P2-5: lazyWithRetry + LazyBoundary recovers cleanly when a chunk fails once then resolves on「再试一次」", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldFail = true;
    const FlakyGuide = lazyWithRetry(() => {
      if (shouldFail) {
        throw new Error("Loading chunk guide failed");
      }
      return Promise.resolve({
        default: ({ label }: { label: string }) => createElement("section", { className: "loaded-guide" }, label),
      });
    });

    const onDismiss = vi.fn();
    await dom.mount(
      <LazyBoundary
        resetKey="guide"
        onDismiss={onDismiss}
        fallback={<div className="loading-fallback">加载中</div>}
      >
        <FlakyGuide label="游玩指南正文已就绪" />
      </LazyBoundary>,
    );
    await flushTimersAndMicrotasks();

    expect(dom.container.textContent).toContain("这一页刚才没有顺利打开，故事和存档都在。");
    expect(findButtonByText(dom.container, "返回上一页")).toBeTruthy();

    shouldFail = false;
    const retryBtn = findButtonByText(dom.container, "再试一次");
    expect(retryBtn).toBeTruthy();
    await clickEl(retryBtn);
    await flushTimersAndMicrotasks();

    expect(dom.container.querySelector(".loaded-guide")?.textContent).toBe("游玩指南正文已就绪");
    expect(dom.container.textContent).not.toContain("这一页刚才没有顺利打开");

    // Also verify async transient rejection replacement in lazyWithRetry:
    await dom.unmountAll();
    let asyncAttempts = 0;
    const AsyncFlakySheet = lazyWithRetry(async () => {
      asyncAttempts += 1;
      if (asyncAttempts === 1) {
        throw new Error("Transient async chunk rejection");
      }
      return {
        default: () => createElement("div", { className: "loaded-sheet" }, "书斋面板已打开"),
      };
    });
    await dom.mount(
      <LazyBoundary variant="sheet" resetKey="library" onDismiss={onDismiss}>
        <AsyncFlakySheet />
      </LazyBoundary>,
    );
    await flushTimersAndMicrotasks();
    const sheetRetryBtn = findButtonByText(dom.container, "再试一次");
    if (sheetRetryBtn) {
      await clickEl(sheetRetryBtn);
      await flushTimersAndMicrotasks();
    }
    expect(asyncAttempts).toBe(2);
    expect(dom.container.querySelector(".loaded-sheet")?.textContent).toBe("书斋面板已打开");
    consoleError.mockRestore();
  });

  it("P1-8: CompanionScreen memoized settled agent task card sends typed .companion-textarea text on「继续执行」instead of stale empty string", async () => {
    const { world, line } = await seedTangWorld("长安改档录");
    const continueCalls: Array<Record<string, unknown>> = [];

    let taskStatus = "paused";
    const makeTask = () => ({
      id: "task-r45-1",
      runId: "run-r45-1",
      sessionId: "pi-sess-r45",
      status: taskStatus,
      policy: "preview" as const,
      limits: { modelRequests: 0, toolCalls: 0, activeMs: 0 },
      summary: "已核对前半章人物关系，暂停等待进一步指示。",
      baseLineId: line.id,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:01:00.000Z",
    });

    platform.execution = {
      agent: async (req: unknown) => {
        const r = req as Record<string, unknown>;
        if (r.op === "poll_session" || r.op === "session") {
          return {
            session: {
              id: "pi-sess-r45",
              worldId: world.id,
              lineId: line.id,
              title: "伴聊改档",
              createdAt: "2026-12-01T10:00:00.000Z",
              updatedAt: "2026-12-01T10:01:00.000Z",
            },
            messages: [],
            tasks: [makeTask()],
          };
        }
        if (r.op === "delta" || r.op === "snapshot") {
          return {
            status: taskStatus,
            task: makeTask(),
            messages: [],
            steps: [],
            events: [],
            nextAfter: 1,
            nextCallAfter: 0,
            hasMore: false,
            hasMoreCalls: false,
          };
        }
        if (r.op === "resume_check") {
          return {
            canContinue: true,
            reasonCode: "ok",
            message: "",
            needsRebase: false,
            routeChanged: false,
            currentLineId: line.id,
            worldId: world.id,
            lineId: line.id,
            used: { modelRequests: 1, toolCalls: 1, activeMs: 120 },
            limits: { modelRequests: 0, toolCalls: 0, activeMs: 0 },
          };
        }
        if (r.op === "continue") {
          continueCalls.push(r);
          taskStatus = "running";
          return { taskId: "task-r45-1", runId: "run-r45-1" };
        }
        return {};
      },
    } as unknown as typeof platform.execution;

    const companion = new CompanionClient(game);
    const { session } = await companion.createSession({
      title: "核对人物关系",
      activeGear: "agent",
      boundWorldId: world.id,
      boundLineId: line.id,
    });
    await companion.updateSession(session.id, { piSessionId: "pi-sess-r45" });
    const uMsg = await companion.appendMessage(session.id, {
      role: "user",
      gear: "agent",
      content: "帮我核对王掌柜的设定",
      status: "done",
    });
    await companion.appendMessage(session.id, {
      parentId: uMsg.message.id,
      role: "assistant",
      gear: "agent",
      content: "",
      status: "done",
      piTaskId: "task-r45-1",
    });

    const appValue = makeAppValue({ route: { name: "companion", sessionId: session.id } });
    await dom.mount(
      <AppProvider value={appValue}>
        <CompanionScreen sessionId={session.id} />
      </AppProvider>,
    );
    await flushTimersAndMicrotasks();

    // Settled task card is rendered via memoized `settledPrefixMessages`
    const continueBtnBefore = findButtonByText(dom.container, "继续执行");
    expect(continueBtnBefore).toBeTruthy();

    // Typing into `.companion-textarea` deliberately does NOT invalidate `settledPrefixMessages`
    const textarea = dom.container.querySelector<FakeElement>("textarea.companion-textarea");
    expect(textarea).toBeTruthy();
    await changeTextEl(textarea, "  请把王掌柜的身份补充为安西旧卒  ");
    expect(textarea!.value).toBe("  请把王掌柜的身份补充为安西旧卒  ");

    // Clicking「继续执行」on the memoized card must read the latest input via inputRef + msgItemHandlersRef
    const continueBtnAfter = findButtonByText(dom.container, "继续执行");
    expect(continueBtnAfter).toBe(continueBtnBefore);
    await clickEl(continueBtnAfter);
    await flushTimersAndMicrotasks();

    expect(continueCalls).toHaveLength(1);
    expect(continueCalls[0]).toMatchObject({
      op: "continue",
      taskId: "task-r45-1",
      text: "请把王掌柜的身份补充为安西旧卒",
    });
    expect(textarea!.value).toBe("");
  });

  it("P1-8: CompanionScreen settledPrefixMessages refreshes previewStale and openAgentWorkspace when boundWorldBrief active line changes", async () => {
    const { world, node: openingNode, line: lineA } = await seedTangWorld("支线同步卷");
    const previewTask = {
      id: "task-preview-1",
      runId: "run-preview-1",
      sessionId: "pi-sess-preview",
      status: "previewed",
      policy: "preview" as const,
      limits: { modelRequests: 0, toolCalls: 0, activeMs: 0 },
      summary: "已准备好人物设定修改预览。",
      baseLineId: lineA.id,
      baseHeadId: openingNode.id,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:01:00.000Z",
    };

    platform.execution = {
      agent: async (req: unknown) => {
        const r = req as Record<string, unknown>;
        if (r.op === "poll_session" || r.op === "session") {
          return {
            session: {
              id: "pi-sess-preview",
              worldId: world.id,
              lineId: lineA.id,
              title: "预览会话",
              createdAt: "2026-12-01T10:00:00.000Z",
              updatedAt: "2026-12-01T10:01:00.000Z",
            },
            messages: [],
            tasks: [previewTask],
          };
        }
        if (r.op === "delta" || r.op === "snapshot") {
          return {
            status: "previewed",
            task: previewTask,
            messages: [],
            steps: [],
            events: [],
            nextAfter: 1,
            nextCallAfter: 0,
            hasMore: false,
            hasMoreCalls: false,
          };
        }
        return {};
      },
    } as unknown as typeof platform.execution;

    const companion = new CompanionClient(game);
    const { session } = await companion.createSession({
      title: "预览支线测试",
      activeGear: "agent",
      boundWorldId: world.id,
      boundLineId: lineA.id,
    });
    await companion.updateSession(session.id, { piSessionId: "pi-sess-preview" });
    const uMsg = await companion.appendMessage(session.id, {
      role: "user",
      gear: "agent",
      content: "修改王掌柜的来历",
      status: "done",
    });
    await companion.appendMessage(session.id, {
      parentId: uMsg.message.id,
      role: "assistant",
      gear: "agent",
      content: "",
      status: "done",
      piTaskId: "task-preview-1",
    });

    const pushSpy = vi.fn();
    const appValue = makeAppValue({
      route: { name: "companion", sessionId: session.id },
      push: pushSpy,
    });
    await dom.mount(
      <AppProvider value={appValue}>
        <CompanionScreen sessionId={session.id} />
      </AppProvider>,
    );
    await flushTimersAndMicrotasks();

    // Initially on lineA: preview is fresh ("采用这批修改"), not stale
    expect(findButtonByText(dom.container, "采用这批修改")).toBeTruthy();
    expect(findButtonByText(dom.container, "按当前故事重新校对")).toBeNull();

    // Switch world active line to lineB while CompanionScreen stays mounted:
    const lineB = await game.repo.createLine(world.id, openingNode.id, "支线乙", false);
    await game.repo.setCurrentLine(world.id, lineB.id);
    await act(async () => {
      game.notifyAgentChange(world.id);
    });
    await flushTimersAndMicrotasks();

    // Memoized settled card immediately reflects stale preview & routes workspace button to lineB!
    expect(findButtonByText(dom.container, "按当前故事重新校对")).toBeTruthy();
    const openWorkspaceBtn = findButtonByText(dom.container, "查看修改预览 / 采用 ›");
    await clickEl(openWorkspaceBtn);
    await flushAsync();
    expect(pushSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "agent",
        worldId: world.id,
        lineId: lineB.id,
      }),
    );
  });

  it("P3-3 & P1-5: Home WorldEpilogueSeals hides「完」when currentLineId !== epilogue.lineId and re-attaches Portal seal when card DOM node is replaced", async () => {
    const { world, node: openingNode, line: lineA } = await seedTangWorld("万里归舟");
    await game.repo.updateSettings(world.id, {
      epilogue: {
        text: "风雪散尽，李安终归长安故里。",
        seal: "完",
        headId: openingNode.id,
        lineId: lineA.id,
        createdAt: "2026-12-01T11:00:00.000Z",
        promptVersion: "v1",
      },
    });

    dom.setViewportWidth(980);
    const appValue = makeAppValue({
      reading: { ...DEFAULT_READING, home: "shelf", motion: "off" },
    });
    await dom.mount(
      <AppProvider value={appValue}>
        <Home />
      </AppProvider>,
    );
    await flushTimersAndMicrotasks();

    const host = dom.container.querySelector<FakeElement>(".home-worlds-host");
    expect(host).toBeTruthy();
    const initialCard = host!.querySelector<FakeElement>(`[data-world-id="${world.id}"]`);
    expect(initialCard).toBeTruthy();
    expect(initialCard!.querySelector(".home-epilogue-seal")?.textContent).toContain("完");

    // 1) Switch the world's active branch to an unfinished branch `lineB`: seal must hide
    const lineB = await game.repo.createLine(world.id, openingNode.id, "支线二", false);
    await game.repo.setCurrentLine(world.id, lineB.id);
    await act(async () => {
      game.notifyAgentChange(world.id);
    });
    await flushTimersAndMicrotasks();

    expect(host!.querySelector(".home-epilogue-seal")).toBeNull();

    // 2) Switch back to completed branch `lineA`: seal returns
    await game.repo.setCurrentLine(world.id, lineA.id);
    await act(async () => {
      game.notifyAgentChange(world.id);
    });
    await flushTimersAndMicrotasks();

    const restoredCard = host!.querySelector<FakeElement>(`[data-world-id="${world.id}"]`);
    expect(restoredCard?.querySelector(".home-epilogue-seal")?.textContent).toContain("完");

    // 3a) Simulate HomeShelf row re-chunking on window resize recreating `[data-world-id]` DOM nodes
    // Seed 3 more worlds so resizing from 980px (perRow=7, row 0) to 340px (perRow=3, row 1) moves our card across shelf rows
    for (let i = 0; i < 3; i++) {
      await seedTangWorld(`前序卷${i + 1}`);
    }
    await act(async () => {
      game.notifyAgentChange(world.id);
    });
    await flushTimersAndMicrotasks();

    const beforeResizeCard = host!.querySelector<FakeElement>(`[data-world-id="${world.id}"]`);
    expect(beforeResizeCard?.querySelector(".home-epilogue-seal")?.textContent).toContain("完");

    dom.setViewportWidth(340);
    await act(async () => {
      dom.win.dispatchEvent({ type: "resize" });
    });
    await flushTimersAndMicrotasks();

    const afterResizeCard = host!.querySelector<FakeElement>(`[data-world-id="${world.id}"]`);
    expect(afterResizeCard).toBeTruthy();
    expect(afterResizeCard).not.toBe(beforeResizeCard);
    expect(afterResizeCard!.querySelector(".home-epilogue-seal")?.textContent).toContain("完");

    // 3b) Also verify direct `[data-world-card-id]` DOM node replacement under `hostRef` re-anchors via MutationObserver + RAF
    const replacementNode = dom.doc.createElement("div");
    replacementNode.setAttribute("data-world-card-id", world.id);
    await act(async () => {
      afterResizeCard!.parentElement!.replaceChildren(replacementNode);
    });
    await flushTimersAndMicrotasks();

    expect(replacementNode.querySelector(".home-epilogue-seal")?.textContent).toContain("完");
  });

  it("P2-4: Home world mutations invalidate playViewCache", async () => {
    const { world } = await seedTangWorld("旧书名");
    const spy = vi.spyOn(PlayMod, "invalidatePlayViewCache");
    const archive = await exportWorld(game.repo, world.id);

    const appValue = makeAppValue({
      askName: vi.fn(async () => "新书名"),
      ask: vi.fn(async () => true),
    });
    await dom.mount(
      <AppProvider value={appValue}>
        <Home />
      </AppProvider>,
    );
    await flushTimersAndMicrotasks();

    // 1) Open world menu -> 改名
    const moreBtn = dom.container.querySelector<FakeElement>(`button[aria-label="“旧书名”的更多操作"]`);
    expect(moreBtn).toBeTruthy();
    await clickEl(moreBtn);
    await flushAsync();

    const renameBtn = findButtonByText(dom.doc.body, "改名");
    expect(renameBtn).toBeTruthy();
    await clickEl(renameBtn);
    await flushTimersAndMicrotasks();
    expect(spy).toHaveBeenCalledWith(world.id);

    // 2) Trash world -> invalidates playViewCache
    spy.mockClear();
    const moreBtn2 = dom.container.querySelector<FakeElement>(`button[aria-label="“新书名”的更多操作"]`);
    await clickEl(moreBtn2);
    await flushAsync();
    const trashBtn = findButtonByText(dom.doc.body, "删除这个世界");
    await clickEl(trashBtn);
    await flushTimersAndMicrotasks();
    expect(spy).toHaveBeenCalledWith(world.id);

    // 3) Restore from 最近删除 -> invalidates playViewCache
    spy.mockClear();
    const restoreBtn = findButtonByText(dom.container, "恢复");
    expect(restoreBtn).toBeTruthy();
    await clickEl(restoreBtn);
    await flushTimersAndMicrotasks();
    expect(spy).toHaveBeenCalledWith(world.id);

    // 4) Trash again and 彻底删除 -> invalidates playViewCache
    const moreBtn3 = dom.container.querySelector<FakeElement>(`button[aria-label="“新书名”的更多操作"]`);
    await clickEl(moreBtn3);
    await flushAsync();
    await clickEl(findButtonByText(dom.doc.body, "删除这个世界"));
    await flushTimersAndMicrotasks();
    spy.mockClear();
    const deleteForeverBtn = findButtonByText(dom.container, "彻底删除");
    expect(deleteForeverBtn).toBeTruthy();
    await clickEl(deleteForeverBtn);
    await flushTimersAndMicrotasks();
    expect(spy).toHaveBeenCalledWith(world.id);

    // 5) Fresh importWorld -> invalidates playViewCache
    spy.mockClear();
    platform.files.importText = async () => JSON.stringify(archive);
    const importBtn = findButtonByText(dom.doc.body, "从文件导入世界…");
    await clickEl(importBtn);
    await flushTimersAndMicrotasks();
    expect(spy).toHaveBeenCalledWith(world.id);
  });

  it("R45 Round 5 [F4]: Home seal hides on same-line undo, restores on redo, tolerates upkeep edits, hides on manual edits, and does zero SQL on resize", async () => {
    const { world, node: opening, line } = await seedTangWorld("长安终章");
    const end = await game.repo.appendNode(world.id, line.id, {
      parentId: opening.id,
      kind: "turn",
      narrative: "债已还清，归隐故乡。",
      state: sampleState(),
    });
    await game.repo.updateSettings(world.id, {
      epilogue: {
        text: "归隐故乡，笑看春风。",
        seal: "完",
        headId: end.id,
        lineId: line.id,
        createdAt: "2026-12-01T12:00:00+08:00",
        promptVersion: "epilogue-1",
      },
    });

    const appValue = makeAppValue({
      reading: { ...DEFAULT_READING, home: "shelf", motion: "off" },
    });
    await dom.mount(
      <AppProvider value={appValue}>
        <Home />
      </AppProvider>,
    );
    await flushTimersAndMicrotasks();

    expect(dom.container.querySelector(".home-epilogue-seal")?.textContent).toContain("完");

    // 1) Same-line undo -> seal hides immediately
    await act(async () => {
      const undone = await game.undo(world.id);
      expect(undone.cursor.head.id).toBe(opening.id);
      expect(undone.cursor.line.id).toBe(line.id);
    });
    await flushTimersAndMicrotasks();
    expect(dom.container.querySelector(".home-epilogue-seal")).toBeNull();

    // 2) Same-line redo -> seal returns
    await act(async () => {
      const redone = await game.redo(world.id);
      expect(redone.head.id).toBe(end.id);
    });
    await flushTimersAndMicrotasks();
    expect(dom.container.querySelector(".home-epilogue-seal")?.textContent).toContain("完");

    // 3) Pure background upkeep edit appended after `end.id` -> seal stays visible
    const upkeepEdit = await game.repo.appendNode(world.id, line.id, {
      parentId: end.id,
      kind: "edit",
      narrative: "",
      state: sampleState(),
      meta: { upkeep: true },
    });
    await act(async () => {
      game.notifyAgentChange(world.id);
    });
    await flushTimersAndMicrotasks();
    expect(dom.container.querySelector(".home-epilogue-seal")?.textContent).toContain("完");

    // 4) MutationObserver DOM re-anchoring runs zero SQL queries
    const sqlSpy = vi.spyOn(platform.sql, "query");
    const cardEl = dom.container.querySelector<FakeElement>(`[data-world-id="${world.id}"]`)!;
    const replacement = dom.doc.createElement("div");
    replacement.setAttribute("data-world-card-id", world.id);
    await act(async () => {
      cardEl.parentElement!.replaceChildren(replacement);
    });
    await flushTimersAndMicrotasks();
    expect(replacement.querySelector(".home-epilogue-seal")?.textContent).toContain("完");
    expect(sqlSpy).not.toHaveBeenCalled();
    sqlSpy.mockRestore();

    // 5) Non-upkeep edit node appended after upkeepEdit -> seal hides
    await game.repo.appendNode(world.id, line.id, {
      parentId: upkeepEdit.id,
      kind: "edit",
      narrative: "",
      state: sampleState(),
      meta: { by: "player" },
    });
    await act(async () => {
      game.notifyAgentChange(world.id);
    });
    await flushTimersAndMicrotasks();
    expect(dom.container.querySelector(".home-epilogue-seal")).toBeNull();
  });
});
