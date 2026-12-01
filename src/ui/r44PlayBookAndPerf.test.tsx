import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Repo } from "../engine/db/repo";
import { Game, type TurnEvent } from "../engine/game";
import { sampleState } from "../engine/testing/fixtures";
import * as tree from "../engine/tree";
import type { Card, Person, StoryNode, WorldEpilogue } from "../engine/types";
import type { Platform } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import { AppProvider, DEFAULT_READING, type AppValue, type Reading } from "./app/context";
import { StoryText } from "./components/StoryText";
import Play, { invalidatePlayViewCache } from "./screens/Play";
import ReaderScreen from "./screens/ReaderScreen";
import "./screens/play/ReadingQuick";
import { insertChineseQuotes } from "./screens/play/Composer";
import { buildEntityMatcher } from "./screens/play/entityMatcher";
import * as r44PreviewMod from "./screens/play/r44LayoutPreview";
import { formatCompactTopbarTime, readR44LayoutPreview, setR44LayoutPreview } from "./screens/play/r44LayoutPreview";
import { extractTurnReferences } from "./screens/play/TurnReferencesSheet";
import { useQuickActions } from "./screens/play/QuickPhrasesBar";
import { usePassageTts } from "./screens/play/usePassageTts";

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
  mutationCount = 0;
  protected bumpMutation() {
    let cur: FakeNode | null = this;
    while (cur) {
      cur.mutationCount += 1;
      cur = cur.parentNode;
    }
  }
  get parentElement(): FakeElement | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
}

class FakeText extends FakeNode {
  override nodeType = 3;
  nodeName = "#text";
  private _data: string;
  constructor(text: string, doc: FakeDocument | null) {
    super();
    this._data = String(text);
    this.ownerDocument = doc;
  }
  get data(): string {
    return this._data;
  }
  set data(v: string) {
    const next = String(v);
    if (next !== this._data) {
      this._data = next;
      this.bumpMutation();
    }
  }
  get nodeValue(): string {
    return this._data;
  }
  set nodeValue(v: string) {
    this.data = v;
  }
  get textContent(): string {
    return this._data;
  }
  set textContent(v: string) {
    this.data = v;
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
  selectionStart = 0;
  selectionEnd = 0;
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

  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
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
    const prev = this.attrs.get(name);
    this.attrs.set(name, str);
    this.syncDataset(name, str);
    if (name === "disabled") this._disabled = true;
    if (name === "type") this._type = str;
    if (name === "value") this.value = str;
    if (prev !== str) this.bumpMutation();
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string) {
    const existed = this.attrs.delete(name);
    this.syncDataset(name, null);
    if (name === "disabled") this._disabled = false;
    if (existed) this.bumpMutation();
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    this.bumpMutation();
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!refNode) {
      this.childNodes.push(child);
      this.bumpMutation();
      return child;
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    this.bumpMutation();
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      this.bumpMutation();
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
    this.bumpMutation();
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
    if (tag.toLowerCase() === "canvas") {
      const canvasEl = new FakeElement("canvas", this) as FakeElement & {
        width: number;
        height: number;
        getContext: () => Record<string, unknown>;
        toDataURL: () => string;
      };
      canvasEl.width = 1080;
      canvasEl.height = 1350;
      canvasEl.getContext = () => ({
        save() {},
        restore() {},
        fillRect() {},
        strokeRect() {},
        beginPath() {},
        moveTo() {},
        lineTo() {},
        stroke() {},
        fillText() {},
        measureText: (s: string) => ({ width: [...String(s)].length * 24 }),
        font: "",
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        textAlign: "left",
        textBaseline: "alphabetic",
      });
      canvasEl.toDataURL = () => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      return canvasEl;
    }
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
  expect(el!.disabled, `Expected element "${el!.textContent}" to be enabled`).toBe(false);
  const props = reactPropsOf(el!);
  const onClick = props.onClick as ((e: unknown) => void) | undefined;
  const onPointerDown = props.onPointerDown as ((e: unknown) => void) | undefined;
  const onPointerUp = props.onPointerUp as ((e: unknown) => void) | undefined;
  await act(async () => {
    onPointerDown?.({
      type: "pointerdown",
      isPrimary: true,
      pointerType: "touch",
      button: 0,
      clientX: 10,
      clientY: 10,
      target: el,
      currentTarget: el,
      preventDefault() {},
      stopPropagation() {},
    });
    onPointerUp?.({
      type: "pointerup",
      isPrimary: true,
      pointerType: "touch",
      button: 0,
      clientX: 10,
      clientY: 10,
      target: el,
      currentTarget: el,
      preventDefault() {},
      stopPropagation() {},
    });
    onClick?.({
      type: "click",
      button: 0,
      detail: 1,
      target: el,
      currentTarget: el,
      preventDefault() {},
      stopPropagation() {},
    });
  });
}

async function focusEl(el: FakeElement | null | undefined) {
  expect(el, "Expected focusable element to exist").toBeTruthy();
  el!.focus();
  const props = reactPropsOf(el!);
  const onFocus = props.onFocus as ((e: unknown) => void) | undefined;
  await act(async () => {
    onFocus?.({
      type: "focus",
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
  el!.selectionStart = value.length;
  el!.selectionEnd = value.length;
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

interface DomHarness {
  doc: FakeDocument;
  win: Record<string, unknown>;
  container: FakeElement;
  setSearch: (search: string) => void;
  mount: (node: ReturnType<typeof createElement>) => Promise<Root>;
  unmountAll: () => Promise<void>;
}

let dom: DomHarness;
let platform: Platform;
let repo: Repo;
let game: Game;

function installDomEnv(initialSearch = ""): DomHarness {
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

  const locationObj = { search: initialSearch, hash: "", pathname: "/" };

  const win: Record<string, unknown> = {
    innerWidth: 390,
    innerHeight: 844,
    location: locationObj,
    scrollY: 0,
    scrollTo: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    HTMLElement: FakeElement,
    Element: FakeElement,
    Node: FakeNode,
    HTMLIFrameElement: class FakeIframe {},
    localStorage: localStorageShim,
    matchMedia: (q: string) => ({
      matches: q.includes("pointer: fine") || q.includes("hover: hover"),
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
    setSearch(nextSearch: string) {
      locationObj.search = nextSearch;
      (win.dispatchEvent as (ev: { type: string }) => boolean)({ type: "popstate" });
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
  dom.doc.documentElement.dataset.motion = "off";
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
  vi.spyOn(game, "currentExecution").mockResolvedValue(null);
});

describe("R45 round 2: quick actions and passage speech lifecycle", () => {
  it("returns accurate results for batched additions and does not lose either phrase", async () => {
    let actions!: ReturnType<typeof useQuickActions>;
    function Harness() { actions = useQuickActions(repo); return null; }
    await dom.mount(createElement(Harness));
    const added: boolean[] = [];
    await act(async () => {
      added.push(actions.addPhrase("盘点行囊"));
      added.push(actions.addPhrase("去拜访旧友"));
      added.push(actions.addPhrase("盘点行囊"));
    });
    expect(added).toEqual([true, true, false]);
    expect(actions.phrases).toEqual(expect.arrayContaining(["盘点行囊", "去拜访旧友"]));
    expect(await repo.getSetting("quickActions", [])).toEqual(actions.phrases);
  });

  it("preserves user additions if the stored phrases arrive later", async () => {
    let resolve!: (value: string[]) => void;
    const loaded = new Promise<string[]>((done) => { resolve = done; });
    vi.spyOn(repo, "getSetting").mockReturnValue(loaded);
    let actions!: ReturnType<typeof useQuickActions>;
    function Harness() { actions = useQuickActions(repo); return null; }
    await dom.mount(createElement(Harness));
    await act(async () => { actions.addPhrase("新加入的行动"); });
    await act(async () => { resolve(["原来保存的行动"]); await loaded; });
    expect(actions.phrases).toContain("新加入的行动");
    expect(actions.phrases).toContain("原来保存的行动");
  });

  it("does not report success when the 24 phrase limit is reached", async () => {
    await repo.setSetting("quickActions", Array.from({ length: 24 }, (_, i) => `行动${i}`));
    let actions!: ReturnType<typeof useQuickActions>;
    function Harness() { actions = useQuickActions(repo); return null; }
    await dom.mount(createElement(Harness));
    let added = true;
    await act(async () => { added = actions.addPhrase("第二十五项"); });
    expect(added).toBe(false);
    expect(actions.phrases).toHaveLength(24);
  });

  it("does not stop another reader when an idle Play hook becomes inactive or unmounts", async () => {
    const stop = vi.fn(async () => {});
    platform.system.ttsStop = stop;
    function Harness({ active }: { active: boolean }) { usePassageTts(platform, active, vi.fn()); return null; }
    const root = await dom.mount(createElement(Harness, { active: true }));
    await act(async () => { root.render(createElement(Harness, { active: false })); });
    expect(stop).not.toHaveBeenCalled();
    await act(async () => { root.unmount(); });
    expect(stop).not.toHaveBeenCalled();
  });

  it("ignores a delayed native completion from a previously mounted Play hook", async () => {
    const speak = vi.fn(async (_request: { utteranceId: string; text: string; rate: number }) => true);
    platform.system.ttsSpeak = speak;
    platform.system.ttsStop = vi.fn(async () => {});
    const { node } = await repo.createWorld({ title: "朗读审核", eraId: "tang-748",
      opening: { parentId: null, kind: "opening", narrative: "第一段正文。\n\n第二段正文。", state: sampleState() } });
    let tts!: ReturnType<typeof usePassageTts>;
    function Harness({ active }: { active: boolean }) { tts = usePassageTts(platform, active, vi.fn()); return null; }
    const root = await dom.mount(createElement(Harness, { active: true, key: "old" }));
    await act(async () => { tts.toggleSpeak(node); });
    const oldId = speak.mock.calls[0][0].utteranceId;
    await act(async () => { root.render(createElement(Harness, { active: true, key: "new" })); });
    await act(async () => { tts.toggleSpeak(node); });
    const callsBefore = speak.mock.calls.length;
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({ type: "lishi:tts-event", detail: { utteranceId: oldId, state: "done" } });
    });
    expect(speak).toHaveBeenCalledTimes(callsBefore);
  });

  it("advances multi-paragraph playback on Android { state: 'done' }, resets quietly on 'interrupted', and offers '去语音设置' on error", async () => {
    const speak = vi.fn(async (_request: { utteranceId: string; text: string; rate: number }) => true);
    const stop = vi.fn(async () => {});
    const openSettings = vi.fn(async () => {});
    const toastSpy = vi.fn();
    const androidPlat: Platform = {
      ...platform,
      name: "android",
      system: {
        ...platform.system,
        ttsSpeak: speak,
        ttsStop: stop,
        openSystemSettings: openSettings,
      },
    };
    const { node } = await repo.createWorld({
      title: "多段朗读",
      eraId: "tang-748",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "第一段风起长安。\n\n第二段暮鼓初鸣。\n\n第三段灯火万家。",
        state: sampleState(),
      },
    });
    let tts!: ReturnType<typeof usePassageTts>;
    function Harness({ active }: { active: boolean }) {
      tts = usePassageTts(androidPlat, active, toastSpy);
      return null;
    }
    await dom.mount(createElement(Harness, { active: true }));

    // Start speaking -> paragraph 1
    await act(async () => {
      tts.toggleSpeak(node);
    });
    expect(tts.speakingNodeId).toBe(node.id);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak.mock.calls[0]![0]).toMatchObject({ text: "第一段风起长安。" });

    // Emit Android { utteranceId, state: "done" } -> advances to paragraph 2
    const utt1 = speak.mock.calls[0]![0].utteranceId;
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "lishi:tts-event",
        detail: { utteranceId: utt1, state: "done" },
      });
    });
    expect(speak).toHaveBeenCalledTimes(2);
    expect(speak.mock.calls[1]![0]).toMatchObject({ text: "第二段暮鼓初鸣。" });

    // Emit { utteranceId, state: "interrupted" } -> resets speakingNodeId without calling ttsStop or error toast
    stop.mockClear();
    toastSpy.mockClear();
    const utt2 = speak.mock.calls[1]![0].utteranceId;
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "lishi:tts-event",
        detail: { utteranceId: utt2, state: "interrupted" },
      });
    });
    expect(tts.speakingNodeId).toBeNull();
    expect(stop).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();

    // Restart and emit { utteranceId, state: "error" } -> shows "去语音设置" toast action
    await act(async () => {
      tts.toggleSpeak(node);
    });
    const uttErr = speak.mock.calls.at(-1)![0].utteranceId;
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "lishi:tts-event",
        detail: { utteranceId: uttErr, state: "error" },
      });
    });
    expect(tts.speakingNodeId).toBeNull();
    expect(toastSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ label: "去语音设置", run: expect.any(Function) }),
    );
    const action = toastSpy.mock.calls.at(-1)?.[1] as { label: string; run: () => void };
    action.run();
    expect(openSettings).toHaveBeenCalledWith("tts");
  });
});

afterEach(async () => {
  await dom.unmountAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// 1. E1 + A2/A3/A4/E2/A9: Compact Topbar Time & Screenshot-Gated Layout Previews
// ---------------------------------------------------------------------------

describe("E1 + A2/A3/A4/E2: Compact topbar time and preview variants", () => {
  it("E1: formats Chinese dates & shichen compactly and renders split date/shichen spans in Play topbar", async () => {
    expect(formatCompactTopbarTime("天宝七载 冬月十七 · 辰时")).toEqual({
      datePart: "天宝七载冬月十七",
      timePart: "辰时",
      full: "天宝七载冬月十七 辰时",
    });
    expect(formatCompactTopbarTime("第 3 天 · 08:30")).toEqual({
      datePart: "第3天",
      timePart: "08:30",
      full: "第3天 08:30",
    });
    expect(formatCompactTopbarTime("中平元年秋 · 第 3 日 · 酉时")).toEqual({
      datePart: "中平元年秋·第3日",
      timePart: "酉时",
      full: "中平元年秋·第3日 酉时",
    });

    const state = sampleState();
    const created = await repo.createWorld({
      title: "西市风雪",
      eraId: "tang-tianbao",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "冬月十七，长安西市初雪。",
        choices: ["走进茶肆"],
        state,
      },
    });
    const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id }),
      }),
    );

    const sub = dom.doc.querySelector(".topbar .subtitle.topbar-time");
    expect(sub).toBeTruthy();
    const dateSpan = sub!.querySelector(".topbar-date");
    const shichenSpan = sub!.querySelector(".topbar-shichen");
    expect(dateSpan).toBeTruthy();
    expect(shichenSpan).toBeTruthy();
    expect(dateSpan!.textContent).not.toContain(" ");
    expect(shichenSpan!.textContent).toMatch(/时$/);
  });

  it("A2/A3/A4/E2/A9: enables compact menus, mode popover, tools variant 甲, and simplified passage labels by default while allowing query overrides", async () => {
    const state = sampleState();
    const created = await repo.createWorld({
      title: "洛阳行旅",
      eraId: "tang-tianbao",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "洛阳城外，晓雾未散。",
        choices: ["入城投宿"],
        state,
      },
    });
    const cur0 = await tree.cursor(repo, created.world.id);
    const n2 = await repo.appendNode(created.world.id, cur0.line.id, {
      parentId: cur0.head.id,
      kind: "turn",
      actionMode: "do",
      actionText: "入城投宿",
      narrative: "你在南市寻了一家干净客栈住下。",
      choices: ["向掌柜打听消息", "上楼歇息"],
      state,
    });
    // Add a sibling variant on the head turn to verify E2 乙 keeps `.variant-nav`
    await repo.appendNode(created.world.id, cur0.line.id, {
      parentId: cur0.head.id,
      kind: "turn",
      actionMode: "do",
      actionText: "入城投宿",
      narrative: "你挑了一间临河的小客栈落脚。",
      choices: ["凭栏看船", "下楼用饭"],
      state,
      meta: { rewriteHint: "更有烟火气" },
    });
    expect(n2.id).toBeTruthy();

    let currentReading: Reading = { ...DEFAULT_READING, motion: "off" };
    const appVal = makeAppValue({
      route: { name: "play", worldId: created.world.id },
      reading: currentReading,
      setReading: (r) => {
        currentReading = r;
      },
    });

    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id }),
      }),
    );

    // 1. Default mode: layoutPreview=true, toolsVariant="a" (甲), passageMenuPreview=true
    expect(readR44LayoutPreview()).toEqual({
      layoutPreview: true,
      toolsVariant: "a",
      passageMenuPreview: true,
    });
    // A4: `.depth-btn` hidden in topbar; A3: companion button in topbar; E2 甲: `.turn-tools-a`
    expect(dom.doc.querySelector(".topbar .depth-btn")).toBeNull();
    expect(dom.doc.querySelector('.topbar [aria-label="伴聊"]')).toBeTruthy();
    expect(dom.doc.querySelector(".turn-tools.turn-tools-a")).toBeTruthy();

    // A4: Opening `Aa` (`ReadingQuickSheet`) shows "生成档位" at top and opens `DepthSheet`
    await clickEl(dom.doc.querySelector('.topbar [aria-label="字号与主题"]'));
    await vi.waitFor(async () => {
      await flushAsync(4);
      expect(dom.doc.querySelector(".reading-depth-entry")).toBeTruthy();
    });
    const depthEntry = dom.doc.querySelector(".reading-depth-entry");
    expect(depthEntry).toBeTruthy();
    expect(depthEntry!.textContent).toContain("生成档位");
    expect(depthEntry!.textContent).toContain("标准");
    await clickEl(depthEntry);
    await flushAsync();
    expect(dom.doc.body.textContent).toContain("快速");
    expect(dom.doc.body.textContent).toContain("深度");
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();

    // A2: MoreMenu renders 4 top tiles + 3 compact groups without duplicate "撤销" or "伴聊"
    await clickEl(dom.doc.querySelector('.topbar [aria-label="更多"]'));
    await flushAsync();
    const tiles = dom.doc.querySelectorAll(".more-top-grid .more-tile").map((t) => t.textContent.trim());
    expect(tiles).toEqual(["目录", "札记", "世界线", "查一查"]);
    const compactGroups = dom.doc.querySelectorAll(".more-compact-group h3").map((h) => h.textContent.trim());
    expect(compactGroups).toEqual(["阅读与收藏", "推进", "本局"]);
    const compactLabels = dom.doc.querySelectorAll(".more-group-grid button").map((b) => b.textContent.trim());
    expect(compactLabels).not.toContain("撤销");
    expect(compactLabels.some((l) => l.includes("伴聊"))).toBe(false);
    expect(compactLabels).toContain("写完这一局");
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();

    // A3: Clicking `.mode-btn` opens compact `.mode-popover` with only writing modes + 幕后要求
    await clickEl(dom.doc.querySelector(".inputbar .mode-btn"));
    await flushAsync();
    const popover = dom.doc.querySelector(".mode-popover");
    expect(popover).toBeTruthy();
    expect(popover!.textContent).not.toContain("查一查 ›");
    expect(popover!.textContent).not.toContain("伴聊 ›");
    expect(popover!.textContent).toContain("幕后要求");
    await clickEl(dom.doc.querySelector(".mode-popover-backdrop"));
    await flushAsync();

    // A9: Default passage menu shows "让 AI 改" & "自己改"
    await clickEl(dom.doc.querySelector('.turn-tools [aria-label="这一段还能做什么"]'));
    await flushAsync();
    expect(findButtonByText(dom.doc.body, "让 AI 改")).toBeTruthy();
    expect(findButtonByText(dom.doc.body, "自己改")).toBeTruthy();
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();

    // 2. Switch to E2 Variant 乙 (`tools: "b"`) and verify `.variant-nav` + "调整"
    await act(async () => {
      dom.setSearch("?r44Tools=b");
      setR44LayoutPreview({ tools: "b" });
    });
    await flushAsync();
    expect(dom.doc.querySelector(".turn-tools.turn-tools-b .variant-nav")).toBeTruthy();
    const cornerBtn = dom.doc.querySelector(".turn-tools-corner");
    expect(cornerBtn).toBeTruthy();
    await clickEl(cornerBtn);
    await flushAsync();
    expect(dom.doc.body.textContent).toContain("调整这一段");
    expect(findButtonByText(dom.doc.body, "重说")).toBeTruthy();
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();

    // 3. Legacy query override (`?r44Layout=0&r44Tools=none&r44PassageMenu=0`) still restores classic layout
    await act(async () => {
      dom.setSearch("?r44Layout=0&r44Tools=none&r44PassageMenu=0");
      setR44LayoutPreview({ layout: false, tools: null, passageMenu: false });
    });
    await flushAsync();
    expect(dom.doc.querySelector(".topbar .depth-btn")).toBeTruthy();
    await clickEl(dom.doc.querySelector('.topbar [aria-label="更多"]'));
    await flushAsync();
    const classicHeadings = dom.doc.querySelectorAll(".sheet-menu h3").map((h) => h.textContent.trim());
    expect(classicHeadings).toEqual(["阅读", "推进", "本局", "其他"]);
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();
  });
});

// ---------------------------------------------------------------------------
// 2. B1 + B2: Chapters in Story Stream & Chapter-End Summary Card
// ---------------------------------------------------------------------------

describe("B1 + B2: In-stream chapter headings and chapter-end summary cards", () => {
  it("renders ChapterHeading (with column break rule) and collapsible ChapterEndCard, respecting setting & undo", async () => {
    const r44Css = readFileSync(join(__dirname, "styles", "r44-play.css"), "utf8");
    expect(r44Css).toMatch(/\.chapter-heading\s*\{[^}]*break-before:\s*column/);

    const state = sampleState();
    const created = await repo.createWorld({
      title: "长安风云",
      eraId: "tang-tianbao",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "天宝七载冬月，你初抵长安。",
        choices: ["去西市"],
        state,
      },
    });
    const cur0 = await tree.cursor(repo, created.world.id);
    const t1 = await repo.appendNode(created.world.id, cur0.line.id, {
      parentId: cur0.head.id,
      kind: "turn",
      actionMode: "do",
      actionText: "去西市",
      narrative: "你在西市结识了药铺掌柜韩伯。",
      choices: ["买药材"],
      state,
      meta: {
        chips: [
          { text: "结识 韩伯", tone: "gain" },
          { text: "钱 -30 文", tone: "loss" },
        ],
      },
    });
    const t2 = await repo.appendNode(created.world.id, cur0.line.id, {
      parentId: t1.id,
      kind: "turn",
      actionMode: "do",
      actionText: "帮药铺盘账",
      narrative: "你替韩伯理清积账，在药铺站稳了脚跟。",
      choices: ["继续坐堂"],
      state,
      meta: {
        chips: [{ text: "完成：安身西市", tone: "gain" }],
      },
    });

    await repo.addChapter({
      worldId: created.world.id,
      firstNodeId: t1.id,
      lastNodeId: t2.id,
      title: "西市谋生",
      gist: "初入西市结识韩伯，理清药铺积账得以安身。",
      summary: "主角抵达西市，在药铺结识掌柜韩伯。随后替药铺盘清积年旧账，顺利留下坐堂谋生。",
      model: "deepseek-chat",
      promptVersion: "chapter-1",
      stale: true,
    });

    const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
    const root = await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id }),
      }),
    );

    // B1: ChapterHeading appears with cloud ornament, huimu title, gist, and stale badge
    const heading = dom.doc.querySelector(".chapter-heading");
    expect(heading).toBeTruthy();
    expect(heading!.textContent).toContain("第一回　西市谋生");
    expect(heading!.textContent).toContain("待重整");
    expect(heading!.textContent).toContain("初入西市结识韩伯");

    // Tapping ChapterHeading opens ChapterDetailSheet with "在目录里看"
    await clickEl(heading!.querySelector(".chapter-heading-btn"));
    await flushAsync();
    expect(dom.doc.body.textContent).toContain("顺利留下坐堂谋生");
    expect(findButtonByText(dom.doc.body, "在目录里看")).toBeTruthy();
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();

    // B2: ChapterEndCard appears after lastNodeId with key points & aggregated chips
    const endCard = dom.doc.querySelector(".chapter-end-card");
    expect(endCard).toBeTruthy();
    expect(endCard!.textContent).toContain("第一回 · 完");
    expect(endCard!.textContent).toContain("结识 韩伯");
    expect(endCard!.textContent).toContain("完成：安身西市");

    // Collapsible toggle works
    await clickEl(endCard!.querySelector(".chapter-end-toggle"));
    await flushAsync();
    expect(endCard!.querySelector(".chapter-end-body")).toBeNull();
    expect(endCard!.querySelector(".chapter-end-toggle")!.textContent).toBe("展开");

    // Turning off `reading.chapterEndCard` hides ChapterEndCard while keeping ChapterHeading
    await act(async () => {
      root.render(
        createElement(AppProvider, {
          value: { ...appVal, reading: { ...appVal.reading, chapterEndCard: false } },
          children: createElement(Play, { worldId: created.world.id }),
        }),
      );
    });
    await flushAsync();
    expect(dom.doc.querySelector(".chapter-heading")).toBeTruthy();
    expect(dom.doc.querySelector(".chapter-end-card")).toBeNull();

    // Re-enable chapterEndCard and undo before `t2`: chapter disappears from path
    await act(async () => {
      root.render(
        createElement(AppProvider, {
          value: appVal,
          children: createElement(Play, { worldId: created.world.id }),
        }),
      );
    });
    await flushAsync();
    expect(dom.doc.querySelector(".chapter-end-card")).toBeTruthy();

    await clickEl(findButtonByText(dom.doc.querySelector(".turn-tools")!, "撤销"));
    await flushAsync();
    expect(dom.doc.querySelector(".chapter-heading")).toBeNull();
    expect(dom.doc.querySelector(".chapter-end-card")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. D1: Inline Noun Lookup (30 people + 50 cards, first-per-paragraph, zero in streaming)
// ---------------------------------------------------------------------------

describe("D1: Inline noun matcher & EntityLookupSheet", () => {
  it("compiles 30 people + 50 cards linearly, highlights only first match per paragraph when settled, and opens EntityLookupSheet", async () => {
    const people: Person[] = Array.from({ length: 30 }, (_, i) => ({
      id: `p-${i}`,
      name: i === 0 ? "林晚照" : `人物${i + 10}`,
      aliases: i === 0 ? ["林姑娘", "林"] : [`别称${i + 10}`],
      role: i === 0 ? "江南剑客" : "坊间故人",
      attitude: "友善",
      alive: true,
      origin: i === 0 ? "渡口曾与主角并肩御敌" : undefined,
      notes: i === 0 ? "随身携一枚玄铁令" : "近况安好",
      lastSeenMinute: 60,
    }));
    const cards: Card[] = [
      { id: "era-1", kind: "时代", name: "天宝年间", keys: ["长安"], content: "时代背景卡不应被点查标出" },
      ...Array.from({ length: 50 }, (_, i) => ({
        id: `c-${i}`,
        kind: (i === 0 ? "物品" : "势力") as Card["kind"],
        name: i === 0 ? "玄铁令" : `门派${i + 10}`,
        keys: i === 0 ? ["玄铁令牌"] : [`暗号${i + 10}`],
        content: i === 0 ? "执此令者可调动江南三处水寨。" : "江湖一方势力。",
        pinned: i === 0,
      })),
    ];

    const matcher = buildEntityMatcher(people, cards, { name: "沈砚", aliases: ["阿砚"] });
    expect(matcher).toBeTruthy();
    // Protagonist, 1-char alias "林", and 时代 card "天宝年间"/"长安" must NOT match
    expect(matcher!.resolve("沈砚")).toBeUndefined();
    expect(matcher!.resolve("阿砚")).toBeUndefined();
    expect(matcher!.resolve("林")).toBeUndefined();
    expect(matcher!.resolve("天宝年间")).toBeUndefined();
    expect(matcher!.resolve("林晚照")).toEqual({ kind: "person", id: "p-0" });
    expect(matcher!.resolve("林姑娘")).toEqual({ kind: "person", id: "p-0" });
    expect(matcher!.resolve("玄铁令")).toEqual({ kind: "card", id: "c-0" });

    // Streaming StoryText never underlines nouns
    const onInspect = vi.fn();
    const rootStream = await dom.mount(
      createElement(StoryText, {
        text: "沈砚望向林晚照，林晚照递来玄铁令，林姑娘轻声嘱咐。",
        streaming: true,
        entityMatcher: matcher,
        onInspectEntity: onInspect,
      }),
    );
    expect(dom.container.querySelectorAll(".entity-term")).toHaveLength(0);
    await act(async () => rootStream.unmount());

    // Settled StoryText highlights at most once per entity per paragraph (even across name + alias!)
    const state = {
      ...sampleState(),
      protagonist: { ...sampleState().protagonist, name: "沈砚", aliases: ["阿砚"] },
      people,
      cards,
    };
    const created = await repo.createWorld({
      title: "渡口夜雨",
      eraId: "tang-tianbao",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "沈砚望向林晚照，林晚照递来玄铁令，林姑娘又指了指玄铁令牌。\n第二段里林晚照再次开口。",
        choices: ["接过令牌"],
        state,
      },
    });
    const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id }),
      }),
    );

    const paragraphs = dom.doc.querySelectorAll(".story-text p");
    expect(paragraphs.length).toBeGreaterThanOrEqual(2);
    // Paragraph 1: "林晚照" (once; second "林晚照" & alias "林姑娘" skipped!) + "玄铁令" (once; "玄铁令牌" skipped!)
    const p1Terms = paragraphs[0]!.querySelectorAll(".entity-term").map((el) => el.textContent);
    expect(p1Terms).toEqual(["林晚照", "玄铁令"]);
    // Paragraph 2: "林晚照" highlighted once in the new paragraph
    const p2Terms = paragraphs[1]!.querySelectorAll(".entity-term").map((el) => el.textContent);
    expect(p2Terms).toEqual(["林晚照"]);

    // Tapping "林晚照" opens EntityLookupSheet with person details
    await clickEl(paragraphs[0]!.querySelector(".entity-term"));
    await flushAsync();
    expect(dom.doc.body.textContent).toContain("江南剑客");
    expect(dom.doc.body.textContent).toContain("渡口曾与主角并肩御敌");
    expect(findButtonByText(dom.doc.body, "在角色面板里看")).toBeTruthy();
    expect(findButtonByText(dom.doc.body, "查一查")).toBeTruthy();
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();

    // Tapping "玄铁令" opens EntityLookupSheet with codex card details
    const cardSpan = paragraphs[0]!.querySelectorAll(".entity-term")[1];
    await clickEl(cardSpan);
    await flushAsync();
    expect(dom.doc.body.textContent).toContain("执此令者可调动江南三处水寨");
    expect(findButtonByText(dom.doc.body, "打开设定集")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// 4. C2: Zero Full-Play Re-Renders During Waiting Timer & Streaming Deltas
// ---------------------------------------------------------------------------

describe("C2: Isolated ActiveWritingTurn streaming & zero mutations on existing turns", () => {
  it("keeps Play commits <= 3 across waiting ticks + 10 streamed deltas while existing turns have 0 DOM mutations", async () => {
    vi.useFakeTimers();
    try {
      const state = sampleState();
      const created = await repo.createWorld({
        title: "孤驿听雨",
        eraId: "tang-tianbao",
        opening: {
          parentId: null,
          kind: "opening",
          narrative: "风吹驿馆窗纸，灯火微晃。",
          choices: ["推窗查看"],
          state,
        },
      });
      const cur0 = await tree.cursor(repo, created.world.id);

      let emitTurn!: (e: TurnEvent) => void;
      let resolveTurn!: () => void;
      vi.spyOn(game, "play").mockImplementation((_wid, _act, onEvent) => {
        emitTurn = onEvent;
        return {
          done: new Promise<void>((res) => {
            resolveTurn = res;
          }),
          stop: () => {},
          catchUp: async () => {},
          detach: () => {},
        };
      });

      const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
      await dom.mount(
        createElement(AppProvider, {
          value: appVal,
          children: createElement(Play, { worldId: created.world.id }),
        }),
      );

      const firstTurnEl = dom.doc.querySelector(".story .turn[data-node-id]");
      expect(firstTurnEl).toBeTruthy();

      // Spy on `formatCompactTopbarTime` which executes once per `Play` render
      const playRenderSpy = vi.spyOn(r44PreviewMod, "formatCompactTopbarTime");
      playRenderSpy.mockClear();

      // Start generation (Commit #1 on Play)
      await clickEl(dom.doc.querySelector(".dock .send-btn"));
      expect(dom.doc.querySelector(".writing-turn")).toBeTruthy();
      const rendersAfterStart = playRenderSpy.mock.calls.length;
      expect(rendersAfterStart).toBeLessThanOrEqual(2);

      // Snapshot existing turn's mutation counter right as waiting/streaming begins
      const baselineTurnMutations = firstTurnEl!.mutationCount;

      // Simulate thinking, tool lookup, 5 seconds of 1s wait timer, 10 streamed chunks, and organizing
      await act(async () => {
        emitTurn({ type: "thinking", deep: true });
        emitTurn({ type: "tool", tool: "search_original" });
      });
      expect(dom.doc.querySelector(".writing-turn")!.textContent).toContain("正在翻查原著");

      await act(async () => {
        vi.advanceTimersByTime(5000);
      });
      expect(dom.doc.querySelector(".writing-turn .waited")?.textContent).toContain("5 秒");

      let accumulated = "";
      for (let i = 1; i <= 10; i++) {
        accumulated += `第${i}句雨声渐急。`;
        await act(async () => {
          emitTurn({ type: "text", delta: `第${i}句雨声渐急。`, full: accumulated });
        });
      }
      expect(dom.doc.querySelector(".story-text.streaming")?.textContent).toContain("第10句雨声渐急。");

      await act(async () => {
        emitTurn({ type: "organizing", phase: "extract" });
      });
      expect(dom.doc.querySelector(".writing-turn")!.textContent).toContain("正在整理记录");

      // CRITICAL ASSERTION 1: ZERO Play re-renders occurred across all wait ticks & 10 text deltas!
      expect(playRenderSpy.mock.calls.length - rendersAfterStart).toBe(0);

      // CRITICAL ASSERTION 2: Existing `.turn` subtree had ZERO DOM mutations during streaming!
      expect(firstTurnEl!.mutationCount - baselineTurnMutations).toBe(0);

      // Settle turn (`done`)
      const savedTurn = await repo.appendNode(created.world.id, cur0.line.id, {
        parentId: cur0.head.id,
        kind: "turn",
        actionMode: "continue",
        actionText: "",
        narrative: accumulated,
        choices: ["披衣出门"],
        state,
      });
      const updatedCursor = await tree.cursor(repo, created.world.id);
      await act(async () => {
        emitTurn({ type: "done", cursor: updatedCursor, node: savedTurn, chips: [] });
        resolveTurn();
      });
      await flushAsync();

      expect(dom.doc.querySelector(".writing-turn")).toBeNull();
      expect(dom.doc.querySelectorAll(".story .turn[data-node-id]")).toHaveLength(2);
      // Total Play renders across entire start -> stream -> done lifecycle stays <= 3!
      expect(playRenderSpy.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. D2 + D3 + D5 + B6: Quick Phrases, Quote Button, Passage TTS & Choice Tap
// ---------------------------------------------------------------------------

describe("D2 + D3 + D5 + B6: Composer quick phrases, quote shortcut, TTS & choiceTap", () => {
  it("D2 + D3 + B6: supports quick phrases bar & manage sheet, quote insertion, and choiceTap='fill' vs Alt+1", async () => {
    // Pure unit checks for D3 `insertChineseQuotes`
    expect(insertChineseQuotes("", 0, 0)).toEqual({
      nextValue: "“”",
      nextCaret: 1,
      switchToSay: true,
    });
    expect(insertChineseQuotes("我对掌柜说：", 6, 6)).toEqual({
      nextValue: "我对掌柜说：“”",
      nextCaret: 7,
      switchToSay: false,
    });
    expect(insertChineseQuotes("劳驾温一壶酒", 0, 6)).toEqual({
      nextValue: "“劳驾温一壶酒”",
      nextCaret: 7,
      switchToSay: true,
    });

    const state = sampleState();
    const created = await repo.createWorld({
      title: "汴京酒肆",
      eraId: "tang-tianbao",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "酒旗迎风，伙计笑脸相迎。",
        choices: ["点一碟牛肉", "向邻桌搭话"],
        state,
      },
    });

    const playSpy = vi.spyOn(game, "play").mockImplementation(() => ({
      done: Promise.resolve(),
      stop: () => {},
      catchUp: async () => {},
      detach: () => {},
    }));

    const appVal = makeAppValue({
      route: { name: "play", worldId: created.world.id },
      reading: { ...DEFAULT_READING, motion: "off", choiceTap: "fill" },
    });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id }),
      }),
    );

    const textarea = dom.doc.querySelector<FakeElement>(".inputbar textarea")!;
    expect(textarea).toBeTruthy();

    // B6: With `choiceTap === "fill"`, tapping a choice fills Composer instead of calling `game.play`
    await clickEl(dom.doc.querySelector(".next-choices .choice"));
    await flushAsync();
    expect(playSpy).not.toHaveBeenCalled();
    expect(textarea.value).toBe("点一碟牛肉");

    // Clear composer and focus to inspect D2 QuickPhrasesBar
    await changeTextEl(textarea, "");
    await focusEl(textarea);
    await flushAsync();

    const quickBar = dom.doc.querySelector(".quick-phrases-bar");
    expect(quickBar).toBeTruthy();
    expect(quickBar!.textContent).toContain("四处看看");
    expect(quickBar!.textContent).toContain("打听消息");

    // Tapping a quick phrase fills composer without sending
    await clickEl(findButtonByText(quickBar!, "打听消息"));
    expect(textarea.value).toBe("打听消息");
    expect(playSpy).not.toHaveBeenCalled();

    // Typing a new phrase exposes `+ 存为常用` and saves to repo
    await changeTextEl(textarea, "盘点随身铜钱");
    await flushAsync();
    const saveBtn = findButtonByText(dom.doc.querySelector(".quick-phrases-bar")!, "+ 存为常用");
    expect(saveBtn).toBeTruthy();
    await clickEl(saveBtn);
    await flushAsync();
    expect(await repo.getSetting<string[]>("quickActions", [])).toContain("盘点随身铜钱");

    // Manage sheet reorders and deletes phrases
    await clickEl(dom.doc.querySelector('[aria-label="管理常用行动"]'));
    await flushAsync();
    await clickEl(dom.doc.querySelector('[aria-label="上移：盘点随身铜钱"]'));
    await flushAsync();
    const reordered = await repo.getSetting<string[]>("quickActions", []);
    expect(reordered.indexOf("盘点随身铜钱")).toBe(2);
    await clickEl(dom.doc.querySelector('[aria-label="删除：四处看看"]'));
    await flushAsync();
    expect(await repo.getSetting<string[]>("quickActions", [])).not.toContain("四处看看");
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();

    // D3: Clicking `“”` quote button on empty input inserts `“”` and switches mode to "说"
    await changeTextEl(textarea, "");
    await focusEl(textarea);
    await flushAsync();
    const quoteBtn = dom.doc.querySelector('[aria-label="插入引号"]');
    expect(quoteBtn).toBeTruthy();
    await clickEl(quoteBtn);
    await flushAsync();
    expect(textarea.value).toBe("“”");
    expect(dom.doc.querySelector(".inputbar .mode-btn")?.textContent).toBe("说");

    // B6: Alt+1 keyboard shortcut STILL sends directly even when choiceTap === "fill"
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "keydown",
        key: "1",
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        defaultPrevented: false,
        target: textarea,
        preventDefault() {},
        stopPropagation() {},
      });
    });
    await flushAsync();
    expect(playSpy).toHaveBeenCalledWith(
      created.world.id,
      expect.objectContaining({ mode: "do", text: "点一碟牛肉" }),
      expect.any(Function),
    );
  });

  it("D5: speaks passage via TTS from PassageMoreMenu and stops automatically when Play becomes inactive", async () => {
    const ttsSpeakSpy = vi.fn(async () => true);
    const ttsStopSpy = vi.fn(async () => {});
    const androidPlatform: Platform = {
      ...platform,
      name: "android",
      system: {
        ...platform.system,
        ttsSpeak: ttsSpeakSpy,
        ttsStop: ttsStopSpy,
      },
    };

    const state = sampleState();
    const created = await repo.createWorld({
      title: "夜航船",
      eraId: "tang-tianbao",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "江风浩荡，船头灯笼轻晃。",
        choices: ["进舱歇息"],
        state,
      },
    });
    const cur0 = await tree.cursor(repo, created.world.id);
    await repo.appendNode(created.world.id, cur0.line.id, {
      parentId: cur0.head.id,
      kind: "turn",
      actionMode: "do",
      actionText: "进舱歇息",
      narrative: "船舱里茶香袅袅，老艄公正在补网。",
      choices: ["搭话"],
      state,
    });

    const customGame = await Game.open(androidPlatform, {
      slot: "slot-1",
      url: "https://api.deepseek.com/v1/chat/completions",
      model: "deepseek-chat",
      auxModel: "deepseek-chat",
      includeUsage: true,
    });
    vi.spyOn(customGame, "currentExecution").mockResolvedValue(null);
    const appVal = makeAppValue({
      platform: androidPlatform,
      game: customGame,
      route: { name: "play", worldId: created.world.id },
    });
    const root = await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id, active: true }),
      }),
    );

    // Open head turn menu -> 更多… -> 听这一段
    await clickEl(dom.doc.querySelector('.turn-tools [aria-label="这一段还能做什么"]'));
    await flushAsync();
    await clickEl(findButtonByText(dom.doc.body, "更多…"));
    await flushAsync();
    const listenBtn = findButtonByText(dom.doc.body, "听这一段");
    expect(listenBtn).toBeTruthy();
    await clickEl(listenBtn);
    await flushAsync();

    expect(ttsSpeakSpy).toHaveBeenCalledTimes(1);
    expect(ttsSpeakSpy).toHaveBeenCalledWith(
      expect.objectContaining({ text: "船舱里茶香袅袅，老艄公正在补网。" }),
    );

    // Re-opening PassageMoreMenu while speaking shows "停止朗读"
    await clickEl(dom.doc.querySelector('.turn-tools [aria-label="这一段还能做什么"]'));
    await flushAsync();
    await clickEl(findButtonByText(dom.doc.body, "更多…"));
    await flushAsync();
    expect(findButtonByText(dom.doc.body, "停止朗读")).toBeTruthy();
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();

    // Marking Play inactive (`active: false`) immediately stops TTS
    ttsStopSpy.mockClear();
    await act(async () => {
      root.render(
        createElement(AppProvider, {
          value: appVal,
          children: createElement(Play, { worldId: created.world.id, active: false }),
        }),
      );
    });
    await flushAsync();
    expect(ttsStopSpy).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 6. F3 + D4 UI: Turn Reference Transparency & World Epilogue Sheet
// ---------------------------------------------------------------------------

describe("F3 + D4 UI: Turn references ('参考了 N 项') and World Epilogue sheet ('写完这一局')", () => {
  it("F3: hides button on old passages without contextReport and lists referenced items when contextReport exists", async () => {
    const oldNode = {
      id: "old-1",
      worldId: "w-1",
      parentId: null,
      lastChildId: null,
      seq: 1,
      kind: "turn",
      actionMode: "do",
      actionText: "行走",
      directorNote: null,
      narrative: "旧存档没有上下文报告。",
      record: null,
      choices: [],
      status: "ok",
      rewritten: false,
      fate: null,
      meta: { notesUsed: ["旧札记"] },
      createdAt: "2026-11-30T00:00:00Z",
    } satisfies StoryNode;
    expect(extractTurnReferences(oldNode)).toBeNull();

    const state = sampleState();
    const created = await repo.createWorld({
      title: "剑阁闻铃",
      eraId: "tang-tianbao",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "剑门关外细雨霏霏。",
        choices: ["登关远眺"],
        state,
      },
    });
    const cur0 = await tree.cursor(repo, created.world.id);
    await repo.appendNode(created.world.id, cur0.line.id, {
      parentId: cur0.head.id,
      kind: "turn",
      actionMode: "do",
      actionText: "登关远眺",
      narrative: "关城之上旌旗猎猎，裴校尉迎面走来。",
      choices: ["抱拳行礼"],
      state,
      meta: {
        chips: [{ text: "结识 裴校尉", tone: "gain" }],
        notesUsed: ["蜀道风物札记"],
        reference: {
          status: "ready",
          passages: [{ title: "第十二章 剑门险隘", chunk: 1, kind: "original" }],
        },
        contextReport: {
          chapters: ["第一回　初入蜀道"],
          people: ["裴校尉"],
          cards: ["剑门军制"],
          pins: ["密信藏于靴筒"],
        },
      },
    });

    const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id }),
      }),
    );

    const turns = dom.doc.querySelectorAll(".story .turn[data-node-id]");
    expect(turns).toHaveLength(2);
    // Opening has no contextReport -> no `.turn-refs-btn`
    expect(turns[0]!.querySelector(".turn-refs-btn")).toBeNull();
    // Second turn has 6 referenced items across all 6 categories
    const refsBtn = turns[1]!.querySelector(".turn-refs-btn");
    expect(refsBtn).toBeTruthy();
    expect(refsBtn!.textContent).toBe("参考了 6 项");

    await clickEl(refsBtn);
    await flushAsync();
    const sheetText = dom.doc.body.textContent;
    expect(sheetText).toContain("这段参考了 6 项资料");
    expect(sheetText).toContain("第一回　初入蜀道");
    expect(sheetText).toContain("裴校尉");
    expect(sheetText).toContain("剑门军制");
    expect(sheetText).toContain("密信藏于靴筒");
    expect(sheetText).toContain("蜀道风物札记");
    expect(sheetText).toContain("第十二章 剑门险隘（片段 2）");
  });

  it("D4 UI: generates epilogue via concludeWorld, recovers cleanly on error, shares as card, and withdraws seal", async () => {
    const state = {
      ...sampleState(),
      protagonist: { ...sampleState().protagonist, name: "顾长风" },
    };
    const created = await repo.createWorld({
      title: "沧海归帆",
      eraId: "tang-tianbao",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "扬州港千帆竞发。",
        choices: ["登船出海"],
        state,
      },
    });
    const cur0 = await tree.cursor(repo, created.world.id);

    const sampleEpilogue: WorldEpilogue = {
      text: "顾长风自扬州起家，历涉风涛十余载，终成东南海商之首，晚岁归隐太湖。",
      seal: "完",
      headId: cur0.head.id,
      lineId: cur0.line.id,
      createdAt: "2026-11-30T08:00:00+08:00",
      model: "deepseek-chat",
      promptVersion: "epilogue-1",
    };

    const bridge = game as unknown as {
      concludeWorld?: (worldId: string) => Promise<WorldEpilogue>;
      clearWorldEpilogue?: (worldId: string) => Promise<void>;
    };
    let shouldFail = true;
    bridge.concludeWorld = vi.fn(async (wid: string) => {
      if (shouldFail) {
        throw new Error("上游模型连接超时");
      }
      const w = (await repo.getWorld(wid))!;
      await repo.updateSettings(wid, { ...w.settings, epilogue: sampleEpilogue });
      return sampleEpilogue;
    });
    bridge.clearWorldEpilogue = vi.fn(async (wid: string) => {
      const w = (await repo.getWorld(wid))!;
      await repo.updateSettings(wid, { ...w.settings, epilogue: null });
    });

    const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id }),
      }),
    );

    // Open MoreMenu -> 写完这一局
    await clickEl(dom.doc.querySelector('.topbar [aria-label="更多"]'));
    await flushAsync();
    await clickEl(findButtonByText(dom.doc.body, "写完这一局"));
    await flushAsync();

    expect(dom.doc.body.textContent).toContain("会请求一次 AI");
    const writeBtn = findButtonByText(dom.doc.body, "请 AI 写本局结语");
    expect(writeBtn).toBeTruthy();

    // 1. First attempt rejects -> A1 finally resets button & shows error
    await clickEl(writeBtn);
    await flushAsync();
    expect(dom.doc.body.textContent).toContain("上游模型连接超时");
    expect(findButtonByText(dom.doc.body, "请 AI 写本局结语")!.disabled).toBe(false);

    // 2. Second attempt succeeds -> displays CinnabarSeal + prose + actions
    shouldFail = false;
    await clickEl(findButtonByText(dom.doc.body, "请 AI 写本局结语"));
    await flushAsync();
    expect(dom.doc.body.textContent).toContain("顾长风传");
    expect(dom.doc.body.textContent).toContain("终成东南海商之首");
    expect(dom.doc.querySelector('[aria-label="完结印：完"]')).toBeTruthy();

    // 3. 做成书摘卡 opens CardSheet
    await clickEl(findButtonByText(dom.doc.body, "做成书摘卡"));
    await flushAsync();
    expect(dom.doc.body.textContent).toContain("结语书摘卡");
    await clickEl(dom.doc.querySelector(".sheet-close"));
    await flushAsync();

    // 4. Reopen 写完这一局 and click 撤回完结印
    await clickEl(dom.doc.querySelector('.topbar [aria-label="更多"]'));
    await flushAsync();
    await clickEl(findButtonByText(dom.doc.body, "写完这一局"));
    await flushAsync();
    await clickEl(findButtonByText(dom.doc.body, "撤回完结印"));
    await flushAsync();
    expect(bridge.clearWorldEpilogue).toHaveBeenCalledWith(created.world.id);
    expect(findButtonByText(dom.doc.body, "请 AI 写本局结语")).toBeTruthy();
  });

  it("C4: ReaderScreen memoizes chapter prose so HUD toggles, scroll ticks, and progress scrubbing cause 0 paragraph mutations", async () => {
    const state = sampleState();
    const created = await repo.createWorld({
      title: "书卷重绘测试",
      eraId: "tang-tianbao",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "第一段春风拂过曲江池。\n\n第二段画舫灯火初上。\n\n第三段岸边游人如织。",
        choices: ["登船"],
        state,
      },
    });
    const cur0 = await tree.cursor(repo, created.world.id);
    await repo.appendNode(created.world.id, cur0.line.id, {
      parentId: cur0.head.id,
      kind: "turn",
      actionMode: "do",
      actionText: "登船",
      narrative: "第四段船家撑篙离岸。\n\n第五段江心月影如练。",
      choices: [],
      state,
    });

    const appVal = makeAppValue({
      route: { name: "reader", worldId: created.world.id },
      reading: { ...DEFAULT_READING, pageMode: "scroll", motion: "off" },
    });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(ReaderScreen, { worldId: created.world.id }),
      }),
    );

    await vi.waitFor(async () => {
      await flushAsync(6);
      expect(dom.doc.querySelector(".reader-prose .reader-para")).toBeTruthy();
    });

    const prose = dom.doc.querySelector(".reader-prose")!;
    const baselineMutations = prose.mutationCount;

    // Trigger HUD hide/show via center tap on `.reader-scroller` and scroll events
    const scroller = dom.doc.querySelector(".reader-scroller")!;
    const scrollerProps = reactPropsOf(scroller);
    await act(async () => {
      (scrollerProps.onClick as (e: unknown) => void)?.({
        target: scroller,
        currentTarget: scroller,
        clientY: 420,
      });
    });
    await flushAsync(3);
    expect(dom.doc.querySelector(".reader-screen.hud-hidden")).toBeTruthy();

    await act(async () => {
      (scrollerProps.onScroll as () => void)?.();
    });
    await flushAsync(3);

    expect(prose.mutationCount).toBe(baselineMutations);
  });
});
