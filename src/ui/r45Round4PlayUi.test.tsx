import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Repo } from "../engine/db/repo";
import { Game, type NewWorld, type TurnEvent } from "../engine/game";
import { getNote, newStoryNote, saveNote } from "../engine/sources/notes";
import { saveBook } from "../engine/sources/library";
import { sampleState } from "../engine/testing/fixtures";
import * as tree from "../engine/tree";
import type { WorldEpilogue } from "../engine/types";
import type { Platform } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import { AppProvider, DEFAULT_READING, type AppValue } from "./app/context";
import { CanonNotesSheet } from "./components/CanonNotes";
import { Paginator, type PaginatorHandle } from "./components/Paginator";
import { TocSheet } from "./components/Toc";
import NewGame from "./screens/NewGame";
import Play, { invalidatePlayViewCache } from "./screens/Play";
import { EpilogueSheet } from "./screens/play/EpilogueSheet";
import { usePassageTts } from "./screens/play/usePassageTts";
import { ReaderAskSheet } from "./screens/reader/ReaderAskSheet";
import { worldClock } from "../engine/era";

// ---------------------------------------------------------------------------
// Minimal DOM + MutationObserver environment for React 19 in Node (Vitest)
// ---------------------------------------------------------------------------

function makeRect(left = 0, top = 0, width = 360, height = 600): DOMRect {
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

interface FakeObserverReg {
  target: FakeNode;
  options: MutationObserverInit;
  callback: MutationCallback;
  observer: MutationObserver;
}

const activeMutationRegs = new Set<FakeObserverReg>();

function notifyFakeMutations(
  target: FakeNode,
  type: "attributes" | "childList",
  attributeName?: string,
) {
  for (const reg of [...activeMutationRegs]) {
    let matches = reg.target === target;
    if (!matches && reg.options.subtree) {
      let cur: FakeNode | null = target.parentNode;
      while (cur) {
        if (cur === reg.target) {
          matches = true;
          break;
        }
        cur = cur.parentNode;
      }
    }
    if (!matches) continue;
    if (type === "attributes") {
      if (!reg.options.attributes) continue;
      if (
        reg.options.attributeFilter &&
        attributeName &&
        !reg.options.attributeFilter.includes(attributeName)
      ) {
        continue;
      }
    } else if (type === "childList" && !reg.options.childList) {
      continue;
    }
    reg.callback(
      [
        {
          type,
          target: target as unknown as Node,
          attributeName: attributeName ?? null,
          addedNodes: [] as unknown as NodeList,
          removedNodes: [] as unknown as NodeList,
        } as MutationRecord,
      ],
      reg.observer,
    );
  }
}

class FakeMutationObserver {
  private regs: FakeObserverReg[] = [];
  constructor(private cb: MutationCallback) {}
  observe(target: unknown, options: MutationObserverInit = {}) {
    const reg: FakeObserverReg = {
      target: target as FakeNode,
      options,
      callback: this.cb,
      observer: this as unknown as MutationObserver,
    };
    this.regs.push(reg);
    activeMutationRegs.add(reg);
  }
  disconnect() {
    for (const r of this.regs) activeMutationRegs.delete(r);
    this.regs = [];
  }
  takeRecords(): MutationRecord[] {
    return [];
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
  rest = rest.replace(/\[([a-zA-Z0-9_-]+)(?:=['"]?((?:\\.|[^'"\]])*)['"]?)?\]/g, (_, name: string, val?: string) => {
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
  scrollWidth = 360;
  scrollHeight = 600;
  clientHeight = 600;
  clientWidth = 360;
  offsetHeight = 48;
  offsetWidth = 360;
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
    if (prev !== str) notifyFakeMutations(this, "attributes", name);
  }
  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  getAttributeNames(): string[] {
    return [...this.attrs.keys()];
  }
  get attributes(): Array<{ name: string; value: string }> {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }
  get options(): FakeElement[] {
    return this.querySelectorAll<FakeElement>("option");
  }
  removeAttribute(name: string) {
    const existed = this.attrs.delete(name);
    this.syncDataset(name, null);
    if (name === "disabled") this._disabled = false;
    if (existed) notifyFakeMutations(this, "attributes", name);
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    notifyFakeMutations(this, "childList");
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
    notifyFakeMutations(this, "childList");
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      notifyFakeMutations(this, "childList");
    }
    return child;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...nodes: FakeNode[]) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    for (const n of nodes) {
      n.parentNode = this;
      this.childNodes.push(n);
    }
    notifyFakeMutations(this, "childList");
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

  addEventListener(type: string, fn: EventListener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: EventListener) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: Record<string, unknown> & { type: string; bubbles?: boolean }): boolean {
    if (!ev.target) ev.target = this;
    ev.currentTarget = this;
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev as unknown as Event);
    if (ev.bubbles !== false && this.parentElement) {
      this.parentElement.dispatchEvent(ev);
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
  scrollIntoView() {}
  scrollTo(opts?: number | { top?: number }) {
    if (typeof opts === "object" && opts && typeof opts.top === "number") this.scrollTop = opts.top;
  }
  getBoundingClientRect(): DOMRect {
    return makeRect(0, 0, this.clientWidth || this.offsetWidth, this.clientHeight || this.offsetHeight);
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
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev as unknown as Event);
    return true;
  }
}

function reactPropsOf(el: FakeElement): Record<string, unknown> {
  const entry = Object.entries(el).find(([k]) => k.startsWith("__reactProps$"));
  return (entry?.[1] as Record<string, unknown> | undefined) ?? {};
}

async function clickEl(el: FakeElement | null | undefined) {
  expect(el, "Expected clickable element to exist").toBeTruthy();
  expect(el!.disabled, `Expected "${el!.textContent}" to be enabled`).toBe(false);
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
  flushRaf: () => Promise<void>;
  setSearch: (search: string) => void;
  mount: (node: ReturnType<typeof createElement>) => Promise<Root>;
  unmountAll: () => Promise<void>;
}

let dom: DomHarness;
let platform: Platform;
let repo: Repo;
let game: Game;
let backHandlers: Array<() => boolean>;

function installDomEnv(initialSearch = ""): DomHarness {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  activeMutationRegs.clear();
  const doc = new FakeDocument();
  const winListeners = new Map<string, Set<EventListener>>();
  const storage = new Map<string, string>();
  const rafQueue = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;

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
  vi.stubGlobal("MutationObserver", FakeMutationObserver);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    rafQueue.delete(id);
  });

  const roots: Root[] = [];
  return {
    doc,
    win,
    container,
    async flushRaf() {
      await act(async () => {
        const callbacks = [...rafQueue.values()];
        rafQueue.clear();
        for (const cb of callbacks) cb(16);
      });
      await flushAsync(4);
    },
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
  backHandlers = [];
  const basePlatform = await createMemoryPlatform();
  platform = {
    ...basePlatform,
    system: {
      ...basePlatform.system,
      onBack(handler) {
        backHandlers.push(handler);
        return () => {
          const idx = backHandlers.lastIndexOf(handler);
          if (idx >= 0) backHandlers.splice(idx, 1);
        };
      },
    },
  };
  (dom.win.addEventListener as (t: string, fn: (e: KeyboardEvent) => void) => void)("keydown", (e) => {
    if (e.key !== "Escape") return;
    for (let i = backHandlers.length - 1; i >= 0; i--) {
      if (backHandlers[i]!()) return;
    }
  });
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

afterEach(async () => {
  await dom.unmountAll();
  activeMutationRegs.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// 1. [P1-1] Android `usePassageTts` state field, interruption, & settings action
// ---------------------------------------------------------------------------

describe("R45 Round 4 [P1-1]: Android passage TTS state handling & settings action", () => {
  it("advances across all paragraphs on { utteranceId, state: 'done' }, resets quietly on 'interrupted', and offers '去语音设置' on error or failed ttsSpeak", async () => {
    let speakResult: unknown = true;
    let shouldRejectSpeak = false;
    const speakSpy = vi.fn(async (_req: { utteranceId: string; text: string; rate: number }) => {
      if (shouldRejectSpeak) throw new Error("native_tts_unavailable");
      return speakResult as boolean;
    });
    const stopSpy = vi.fn(async () => {});
    const openSettingsSpy = vi.fn(async () => {});
    const toastSpy = vi.fn();

    const androidPlatform: Platform = {
      ...platform,
      name: "android",
      system: {
        ...platform.system,
        ttsSpeak: speakSpy,
        ttsStop: stopSpy,
        openSystemSettings: openSettingsSpy,
      },
    };

    const { node } = await repo.createWorld({
      title: "夜泊枫桥",
      eraId: "tang-748",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "月落乌啼霜满天。\n\n江枫渔火对愁眠。\n\n姑苏城外寒山寺，夜半钟声到客船。",
        state: sampleState(),
      },
    });

    let tts!: ReturnType<typeof usePassageTts>;
    function Harness({ active }: { active: boolean }) {
      tts = usePassageTts(androidPlatform, active, toastSpy);
      return null;
    }
    const root = await dom.mount(createElement(Harness, { active: true }));

    // 1. Multi-paragraph playback advancing via Android `{ utteranceId, state: "done" }`
    await act(async () => {
      tts.toggleSpeak(node);
    });
    expect(tts.speakingNodeId).toBe(node.id);
    expect(speakSpy).toHaveBeenCalledTimes(1);
    expect(speakSpy.mock.calls[0]![0].text).toBe("月落乌啼霜满天。");

    const utt0 = speakSpy.mock.calls[0]![0].utteranceId;
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "lishi:tts-event",
        detail: { utteranceId: utt0, state: "done" },
      });
    });
    expect(speakSpy).toHaveBeenCalledTimes(2);
    expect(speakSpy.mock.calls[1]![0].text).toBe("江枫渔火对愁眠。");

    const utt1 = speakSpy.mock.calls[1]![0].utteranceId;
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "lishi:tts-event",
        detail: { utteranceId: utt1, state: "done" },
      });
    });
    expect(speakSpy).toHaveBeenCalledTimes(3);
    expect(speakSpy.mock.calls[2]![0].text).toBe("姑苏城外寒山寺，夜半钟声到客船。");

    const utt2 = speakSpy.mock.calls[2]![0].utteranceId;
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "lishi:tts-event",
        detail: { utteranceId: utt2, state: "done" },
      });
    });
    expect(tts.speakingNodeId).toBeNull();

    // 2. `"interrupted"` resets ownership & speakingNodeId without calling `ttsStop` or showing error toast
    await act(async () => {
      tts.toggleSpeak(node);
    });
    stopSpy.mockClear();
    toastSpy.mockClear();
    const uttInterrupted = speakSpy.mock.calls.at(-1)![0].utteranceId;
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "lishi:tts-event",
        detail: { utteranceId: uttInterrupted, state: "interrupted" },
      });
    });
    expect(tts.speakingNodeId).toBeNull();
    expect(stopSpy).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();

    // Going inactive afterwards still does NOT call `ttsStop` because ownership was released
    await act(async () => {
      root.render(createElement(Harness, { active: false }));
    });
    expect(stopSpy).not.toHaveBeenCalled();
    await act(async () => {
      root.render(createElement(Harness, { active: true }));
    });

    // 3. `ttsSpeak` resolving `{ ok: false }` on Android offers `"去语音设置"` action
    speakResult = { ok: false };
    toastSpy.mockClear();
    await act(async () => {
      tts.toggleSpeak(node);
    });
    await flushAsync();
    expect(tts.speakingNodeId).toBeNull();
    expect(toastSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ label: "去语音设置", run: expect.any(Function) }),
    );
    (toastSpy.mock.calls.at(-1)![1] as { run: () => void }).run();
    expect(openSettingsSpy).toHaveBeenCalledWith("tts");

    // 4. `ttsSpeak` rejecting on Android also offers `"去语音设置"` action
    speakResult = true;
    shouldRejectSpeak = true;
    toastSpy.mockClear();
    openSettingsSpy.mockClear();
    await act(async () => {
      tts.toggleSpeak(node);
    });
    await flushAsync();
    expect(tts.speakingNodeId).toBeNull();
    expect(toastSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ label: "去语音设置", run: expect.any(Function) }),
    );
    (toastSpy.mock.calls.at(-1)![1] as { run: () => void }).run();
    expect(openSettingsSpy).toHaveBeenCalledWith("tts");
  });
});

// ---------------------------------------------------------------------------
// 2. [P1-4] Carried notes guarded against stale banner & destructive restart
// ---------------------------------------------------------------------------

describe("R45 Round 4 [P1-4]: CanonNotes carried note guard", () => {
  it("hides stale hint & restart button when originWorldId is set and preserves carried content", async () => {
    const created = await repo.createWorld({
      title: "续篇新局",
      eraId: "tang-748",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "新局初开，前尘往事历历在目。",
        state: sampleState(),
      },
    });

    const carriedNote = {
      ...newStoryNote(created.world.id, "plot", { from: 0, to: 5, staleFrom: 2 }, "前作梗概"),
      originWorldId: "world-origin-1",
      originTitle: "旧长安传",
      content: "前作主角曾在曲江池畔救下故人（第2回合）。",
      status: "done" as const,
      model: "deepseek-chat",
    };
    await saveNote(repo, carriedNote);

    const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(CanonNotesSheet, {
          bookId: null,
          worldId: created.world.id,
          onClose: vi.fn(),
        }),
      }),
    );
    await flushAsync(10);

    // List row must NOT display "之后的正文改过"
    expect(dom.doc.body.textContent).toContain("前作梗概");
    expect(dom.doc.body.textContent).not.toContain("之后的正文改过");

    // Open note detail
    await clickEl(findButtonByText(dom.doc.body, "前作梗概"));
    await flushAsync(6);

    expect(dom.doc.body.textContent).toContain("来自前作《旧长安传》");
    expect(dom.doc.body.textContent).not.toContain("之后的正文改过");
    expect(findButtonByText(dom.doc.body, "按现在的正文重新整理")).toBeNull();
    expect(findButtonByText(dom.doc.body, "按现在的路线重新整理")).toBeNull();

    // Stored note content remains untouched
    const saved = await getNote(repo, carriedNote.id);
    expect(saved?.content).toBe("前作主角曾在曲江池畔救下故人（第2回合）。");
  });
});

// ---------------------------------------------------------------------------
// 3. [P1-6] NewGame quick-start after random/preset + sticky lock + SourceLibrary usage
// ---------------------------------------------------------------------------

describe("R45 Round 4 [P1-6]: NewGame quick-start preset replacement, button lock, and SourceLibrary usage", () => {
  it("replaces random preset fields & clears stale eraId on quick-start with a new idea, and locks sticky 开始 while assisting", async () => {
    let resolveAssist!: (val: Record<string, unknown> | null) => void;
    const assistSpy = vi.spyOn(game, "assist").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAssist = resolve;
        }),
    );
    let capturedInput: NewWorld | null = null;
    const createWorldSpy = vi.spyOn(game, "createWorld").mockImplementation(async (input: NewWorld, onEvent: (e: TurnEvent) => void) => {
      capturedInput = input;
      const w = await repo.createWorld({
        title: input.title || "汴京新茗",
        eraId: input.eraId ?? "free",
        settings: input.settings,
        opening: {
          parentId: null,
          kind: "opening",
          narrative: "宣和春晓，汴河两岸茶肆初开。",
          state: sampleState(),
        },
      });
      const cur = await tree.cursor(repo, w.world.id);
      onEvent({ type: "done", cursor: cur, node: w.node, chips: [] });
      return w.world.id;
    });

    const replaceSpy = vi.fn();
    const appVal = makeAppValue({ route: { name: "newgame" }, replace: replaceSpy });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(NewGame, {}),
      }),
    );

    // 1. Click 「随便穿」 -> fills a historical preset (with non-empty premise/name/identity and eraId)
    await clickEl(dom.doc.querySelector('[aria-label="随便穿"]'));
    await flushAsync();
    const premiseBox = dom.doc.querySelector<FakeElement>('[aria-label="故事设定"]')!;
    expect(premiseBox.value.trim().length).toBeGreaterThan(0);

    // 2. Enter a brand-new idea in 「一句话想法」
    const ideaBox = dom.doc.querySelector<FakeElement>('[aria-label="一句话想法"]')!;
    await changeTextEl(ideaBox, "我想在北宋宣和年间的汴京州桥边开一家小茶坊");
    await flushAsync();

    // 3. Click 「就这样开始」 (`assist-start-btn`)
    const quickStartBtn = dom.doc.querySelector<FakeElement>(".assist-start-btn")!;
    await clickEl(quickStartBtn);
    await flushAsync(2);

    // Sticky primary 「开始」 button MUST be disabled while `assisting` is in flight
    const stickyStartBtn = dom.doc.querySelector<FakeElement>(".sticky-bar button.primary")!;
    expect(stickyStartBtn.disabled).toBe(true);
    expect(assistSpy).toHaveBeenCalledTimes(1);
    expect(createWorldSpy).not.toHaveBeenCalled();

    // Resolve AI assist with the new Song dynasty setup
    await act(async () => {
      resolveAssist({
        premise: "北宋宣和三年春，汴京州桥夜市车马喧阗，你刚盘下一间临河小茶坊。",
        name: "沈知味",
        gender: "男",
        age: 23,
        identity: "你是汴京州桥边新开张茶坊的年轻掌柜，手头刚够付首月租钱。",
        arrival: "魂穿",
        origin: "茶文化研究者",
        hint: "清晨卸下第一块门板，雾气漫过汴河石桥",
        essentials: "欠着房东十贯押金",
      });
    });
    await flushAsync(12);

    expect(createWorldSpy).toHaveBeenCalledTimes(1);
    expect(capturedInput).toBeTruthy();
    expect(capturedInput!.settings.premise).toContain("北宋宣和三年春");
    expect(capturedInput!.protagonist.name).toBe("沈知味");
    expect(capturedInput!.protagonist.identity).toContain("年轻掌柜");
    // Stale preset eraId from 「随便穿」 MUST be cleared and organize enabled!
    expect(capturedInput!.eraId).toBeNull();
    expect(capturedInput!.organize).toBe(true);
    expect(replaceSpy).toHaveBeenCalledWith(expect.objectContaining({ name: "play" }));
  });

  it("keeps fanfic: false and history mode when SourceLibrary selects usage='reference'", async () => {
    const importBytes = new TextEncoder().encode("第一章 汴京风物\n\n东京梦华，州桥夜市灯火连天。");
    platform.files.importBook = vi.fn(async () => ({
      name: "东京梦华录节选.txt",
      bytes: importBytes,
    }));

    const appVal = makeAppValue({ route: { name: "newgame" } });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(NewGame, {}),
      }),
    );

    // Switch to 同人 and click 开始 without a book -> opens NewGame's `<SourceLibrary>`
    await clickEl(findButtonByText(dom.doc.body, "同人"));
    await flushAsync();
    await clickEl(dom.doc.querySelector(".sticky-bar button.primary"));
    await flushAsync();

    // Import a book inside NewGame's SourceLibrary and explicitly choose 「用作参考」 (`usage = "reference"`)
    await clickEl(findButtonByText(dom.doc.body, "导入书籍"));
    await vi.waitFor(async () => {
      await flushAsync(4);
      expect(findButtonByText(dom.doc.body, "用作参考")).toBeTruthy();
    });
    const refUsageBtn = findButtonByText(dom.doc.body, "用作参考");
    await clickEl(refUsageBtn);
    await flushAsync();
    await clickEl(findButtonByText(dom.doc.body, "保存书籍"));
    await vi.waitFor(async () => {
      await flushAsync(4);
      expect(dom.doc.querySelector('.sheet[aria-label="参考书籍"]')).toBeNull();
    });

    // Because `usage === "reference"`, `draft.fanfic` must be `false`!
    const fanficTab = findButtonByText(dom.doc.querySelector('[aria-label="故事模式"]')!, "同人")!;
    expect(fanficTab.getAttribute("aria-pressed")).toBe("false");

    const savedDraft = await repo.getSetting<Record<string, unknown> | null>("newgameDraft", null);
    if (savedDraft) {
      expect(savedDraft.fanfic).toBe(false);
      expect((savedDraft.source as { fanfic?: boolean } | null)?.fanfic).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. [P1-7] Play transient overlays close on active=false & Toc -> NovelExportSheet -> Reader
// ---------------------------------------------------------------------------

describe("R45 Round 4 [P1-7]: Transient sheet cleanup on inactive Play and Toc export navigation", () => {
  it("closes open Toc sheet portal when Play becomes active={false} so no sheet leaks over ReaderScreen", async () => {
    const created = await repo.createWorld({
      title: "山居秋暝",
      eraId: "tang-748",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "空山新雨后，天气晚来秋。",
        choices: ["拾级而上"],
        state: sampleState(),
      },
    });

    const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
    const root = await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id, active: true }),
      }),
    );

    // Open MoreMenu -> 目录 (TocSheet)
    await clickEl(dom.doc.querySelector('.topbar [aria-label="更多"]'));
    await flushAsync();
    await clickEl(findButtonByText(dom.doc.body, "目录"));
    await flushAsync(8);

    expect(dom.doc.querySelector('.sheet[aria-label="目录"]')).toBeTruthy();

    // Navigate away -> preserved Play becomes `active={false}`
    await act(async () => {
      root.render(
        createElement(AppProvider, {
          value: appVal,
          children: createElement(Play, { worldId: created.world.id, active: false }),
        }),
      );
    });
    await flushAsync();

    // No `.sheet` or menu portal may remain on `document.body`
    expect(dom.doc.querySelector(".sheet")).toBeNull();
  });

  it("closes parent TocSheet when clicking '先在阅读器里翻阅' inside NovelExportSheet", async () => {
    const state = sampleState();
    const created = await repo.createWorld({
      title: "江雪孤舟",
      eraId: "tang-748",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "千山鸟飞绝，万径人踪灭。",
        state,
      },
    });
    const cur = await tree.cursor(repo, created.world.id);
    const onCloseToc = vi.fn();
    const pushSpy = vi.fn();
    const appVal = makeAppValue({ push: pushSpy });

    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(TocSheet, {
          worldId: created.world.id,
          headId: cur.head.id,
          lineId: cur.line.id,
          state,
          clock: worldClock(created.world.eraId, state),
          onJump: vi.fn(),
          onBookmark: vi.fn(),
          onClose: onCloseToc,
        }),
      }),
    );
    await flushAsync(10);

    await clickEl(findButtonByText(dom.doc.body, "导出成书"));
    await flushAsync(12);

    const previewReaderBtn = findButtonByText(dom.doc.body, "先在阅读器里翻阅");
    expect(previewReaderBtn).toBeTruthy();
    await clickEl(previewReaderBtn);
    await flushAsync();

    expect(onCloseToc).toHaveBeenCalledTimes(1);
    expect(pushSpy).toHaveBeenCalledWith({
      name: "reader",
      worldId: created.world.id,
      lineId: cur.line.id,
    });
  });
});

// ---------------------------------------------------------------------------
// 5. [P2-4] Play.updateSettings preserves concurrent epilogue + EpilogueSheet unmount guard
// ---------------------------------------------------------------------------

describe("R45 Round 4 [P2-4] & [P2-6]: Partial Play.updateSettings and EpilogueSheet unmount safety", () => {
  it("preserves concurrent epilogue in SQLite when Play.updateSettings writes a partial patch", async () => {
    dom.setSearch("?r44Layout=0");
    const created = await repo.createWorld({
      title: "烟波钓徒",
      eraId: "tang-748",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "西塞山前白鹭飞，桃花流水鳜鱼肥。",
        choices: ["收竿"],
        state: sampleState(),
      },
    });
    const cur = await tree.cursor(repo, created.world.id);

    const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id }),
      }),
    );

    // Simulate concurrent epilogue written directly to SQLite while Play holds an older `world` object
    const epilogue: WorldEpilogue = {
      text: "张志和泛舟江湖，终身不仕，世称烟波钓徒。",
      seal: "完",
      headId: cur.head.id,
      lineId: cur.line.id,
      createdAt: "2026-12-01T10:00:00+08:00",
      model: "deepseek-chat",
      promptVersion: "epilogue-1",
    };
    await repo.updateSettings(created.world.id, { epilogue });

    // Open DepthSheet in Play and switch depth -> invokes `Play.updateSettings({ depth: "fast" })`
    await clickEl(dom.doc.querySelector(".topbar .depth-btn"));
    await flushAsync();
    await clickEl(findButtonByText(dom.doc.body, "快速"));
    await flushAsync(8);

    const updatedWorld = await repo.getWorld(created.world.id);
    expect(updatedWorld?.settings.depth).toBe("fast");
    expect(updatedWorld?.settings.epilogue).toEqual(epilogue);
  });

  it("skips state updates and toast when EpilogueSheet unmounts before concludeWorld resolves", async () => {
    const state = sampleState();
    const created = await repo.createWorld({
      title: "归去来辞",
      eraId: "tang-748",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "舟遥遥以轻飏，风飘飘而吹衣。",
        state,
      },
    });
    const cur = await tree.cursor(repo, created.world.id);
    let resolveConclude!: (ep: WorldEpilogue) => void;
    vi.spyOn(game, "concludeWorld").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveConclude = resolve;
        }),
    );

    const onWorldUpdated = vi.fn(async () => {});
    const toastSpy = vi.fn();
    const appVal = makeAppValue({ toast: toastSpy });
    const root = await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(EpilogueSheet, {
          world: created.world,
          state,
          headId: cur.head.id,
          onWorldUpdated,
          onClose: vi.fn(),
        }),
      }),
    );

    await clickEl(findButtonByText(dom.doc.body, "请 AI 写本局结语"));
    await flushAsync(2);

    // Unmount before concludeWorld settles
    await act(async () => {
      root.unmount();
    });

    await act(async () => {
      resolveConclude({
        text: "归卧南山，采菊东篱。",
        seal: "完",
        headId: cur.head.id,
        lineId: cur.line.id,
        createdAt: "2026-12-01T10:00:00+08:00",
        model: "deepseek-chat",
        promptVersion: "epilogue-1",
      });
    });
    await flushAsync(4);

    expect(onWorldUpdated).not.toHaveBeenCalled();
    expect(toastSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 6. [P2-6] & [P2-3] InputModePopover Escape/OVERLAY/busy, Paginator subtree toggle, ReaderAskSheet cachedTokens
// ---------------------------------------------------------------------------

describe("R45 Round 4 [P2-6] & [P2-3]: InputModePopover Escape, Paginator MutationObserver, and ReaderAskSheet cachedTokens", () => {
  it("closes only InputModePopover on single Escape, suppresses shortcuts while open, and closes when busy", async () => {
    dom.setSearch("?r44Layout=1");
    const created = await repo.createWorld({
      title: "长安夜雨",
      eraId: "tang-748",
      opening: {
        parentId: null,
        kind: "opening",
        narrative: "秋雨淅沥，坊门将闭。",
        choices: ["投宿客栈"],
        state: sampleState(),
      },
    });

    let finishPlay!: () => void;
    vi.spyOn(game, "play").mockImplementation((_wid, _act, onEvent) => {
      onEvent({ type: "thinking" });
      return {
        done: new Promise<void>((resolve) => {
          finishPlay = resolve;
        }),
        stop: () => {
          finishPlay?.();
        },
        catchUp: async () => {},
        detach: () => {},
      };
    });

    // Register an outer LIFO back handler simulating a parent route/layer underneath InputModePopover
    const outerBackSpy = vi.fn(() => true);
    const offOuter = platform.system.onBack(outerBackSpy);

    const appVal = makeAppValue({ route: { name: "play", worldId: created.world.id } });
    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(Play, { worldId: created.world.id }),
      }),
    );

    // Open InputModePopover via `.mode-btn`
    await clickEl(dom.doc.querySelector(".inputbar .mode-btn"));
    await flushAsync();
    expect(dom.doc.querySelector(".mode-popover")).toBeTruthy();

    // Pressing `?` shortcut while `.mode-popover` is open must NOT open ShortcutsSheet (`OVERLAY` includes `.mode-popover`)
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "keydown",
        key: "?",
        code: "Slash",
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: dom.doc.body,
        preventDefault() {},
        stopPropagation() {},
      });
    });
    await flushAsync();
    expect(dom.doc.querySelector('.sheet[aria-label="快捷键"]')).toBeNull();

    // Single Escape closes ONLY InputModePopover without invoking outerBackSpy
    await act(async () => {
      (dom.win.dispatchEvent as (ev: Record<string, unknown>) => boolean)({
        type: "keydown",
        key: "Escape",
        code: "Escape",
        target: dom.doc.body,
        preventDefault() {},
        stopPropagation() {},
      });
    });
    await flushAsync();
    expect(dom.doc.querySelector(".mode-popover")).toBeNull();
    expect(outerBackSpy).not.toHaveBeenCalled();

    // Reopen InputModePopover, then trigger generation (`busy === true`) -> popover closes automatically
    await clickEl(dom.doc.querySelector(".inputbar .mode-btn"));
    await flushAsync();
    expect(dom.doc.querySelector(".mode-popover")).toBeTruthy();

    await clickEl(dom.doc.querySelector(".next-choices .choice"));
    await flushAsync(4);
    expect(dom.doc.querySelector(".mode-popover")).toBeNull();

    await act(async () => {
      finishPlay?.();
    });
    offOuter();
  });

  it("re-measures Paginator totalPages when a subtree <details> element toggles open", async () => {
    const handleBox: { current: PaginatorHandle | null } = { current: null };
    await dom.mount(
      <Paginator
        ref={(h) => {
          handleBox.current = h;
        }}
        contentKey="ch-1"
        initialPage={0}
      >
        <div className="story-inner">
          <p data-node-id="n-1">第一回正文内容。</p>
          <details className="chapter-end-card">
            <summary>回末小结</summary>
            <p>展开后的长篇章节回顾内容。</p>
          </details>
        </div>
      </Paginator>,
    );

    const stage = dom.doc.querySelector<FakeElement>(".paginator-stage")!;
    const cols = dom.doc.querySelector<FakeElement>(".paged-columns")!;
    stage.clientWidth = 360;
    stage.clientHeight = 600;
    // 2 columns initially: 2 * (360 + 32) - 32 = 752
    cols.scrollWidth = 752;

    await act(async () => {
      handleBox.current?.remeasure();
    });
    await flushAsync(4);
    expect(handleBox.current?.totalPages).toBe(2);

    // Toggle `<details open>` inside `.paged-columns` and expand column scrollWidth to 4 pages (4 * 392 - 32 = 1536)
    const details = cols.querySelector<FakeElement>("details.chapter-end-card")!;
    cols.scrollWidth = 1536;
    await act(async () => {
      details.setAttribute("open", "");
    });
    await dom.flushRaf();

    expect(handleBox.current?.totalPages).toBe(4);
  });

  it("passes cachedTokens into repo.usageStatement from ReaderAskSheet", async () => {
    await saveBook(repo, {
      id: "book-ask-1",
      title: "梦溪笔谈",
      format: "txt",
      createdAt: "2026-12-01T00:00:00Z",
      sections: [{ title: "卷一", text: "毕昇造活字之法，用胶泥刻字，薄如钱唇。" }],
    });

    platform.llm.stream = vi.fn(async (_req, onEvent) => {
      queueMicrotask(() => {
        onEvent({ type: "open", status: 200 });
        onEvent({
          type: "data",
          data: '{"choices":[{"delta":{"content":"胶泥活字始于庆历年间。"},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":36,"prompt_tokens_details":{"cached_tokens":96}}}',
        });
        onEvent({ type: "done" });
      });
      return "stream-ask-1";
    });
    platform.llm.ack = vi.fn(async () => {});

    const usageSpy = vi.spyOn(repo, "usageStatement");
    const appVal = makeAppValue();

    await dom.mount(
      createElement(AppProvider, {
        value: appVal,
        children: createElement(ReaderAskSheet, {
          bookId: "book-ask-1",
          bookTitle: "梦溪笔谈",
          sectionIndex: 0,
          sectionTitle: "卷一",
          selectedText: "毕昇造活字之法，用胶泥刻字，薄如钱唇。",
          contextParagraphs: ["毕昇造活字之法，用胶泥刻字，薄如钱唇。"],
          onOpenFullCompanion: vi.fn(),
          onClose: vi.fn(),
        }),
      }),
    );

    await clickEl(findButtonByText(dom.doc.body, "解释这段里的典故与名物"));
    await flushAsync(16);

    expect(usageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: "ask",
        promptTokens: 120,
        completionTokens: 36,
        cachedTokens: 96,
        outcome: "ok",
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// 7. R45 Round 5 [F1]: Persisted preset provenance across NewGame reopen
// ---------------------------------------------------------------------------

describe("R45 Round 5 [F1]: NewGame preset provenance survives leaving and reopening", () => {
  it("replaces random preset with new idea after unmount-flush or debounce reopen, calling assist once", async () => {
    let resolveAssist!: (val: Record<string, unknown> | null) => void;
    const assistSpy = vi.spyOn(game, "assist").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAssist = resolve;
        }),
    );
    let capturedInput: NewWorld | null = null;
    const createWorldSpy = vi.spyOn(game, "createWorld").mockImplementation(async (input: NewWorld, onEvent: (e: TurnEvent) => void) => {
      capturedInput = input;
      const w = await repo.createWorld({
        title: input.title || "汴京新茗",
        eraId: input.eraId ?? "free",
        settings: input.settings,
        opening: {
          parentId: null,
          kind: "opening",
          narrative: "宣和春晓，汴河两岸茶肆初开。",
          state: sampleState(),
        },
      });
      const cur = await tree.cursor(repo, w.world.id);
      onEvent({ type: "done", cursor: cur, node: w.node, chips: [] });
      return w.world.id;
    });

    const replaceSpy = vi.fn();
    const appVal = makeAppValue({ route: { name: "newgame" }, replace: replaceSpy });
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame, {}) }));

    await clickEl(dom.doc.querySelector('[aria-label="随便穿"]'));
    await flushAsync();
    expect(dom.doc.querySelector<FakeElement>('[aria-label="故事设定"]')!.value.trim().length).toBeGreaterThan(0);

    // Leave NewGame immediately (exercises unmount flush of dirty draft + presetSnap) and reopen
    await dom.unmountAll();
    await flushAsync(10);
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame, {}) }));
    await flushAsync(10);

    await changeTextEl(dom.doc.querySelector<FakeElement>('[aria-label="一句话想法"]'), "北宋宣和三年春在汴京州桥边开小茶坊");
    await flushAsync();
    await clickEl(dom.doc.querySelector<FakeElement>(".assist-start-btn"));
    await flushAsync(2);

    expect(assistSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveAssist({
        premise: "北宋宣和三年春，汴京州桥夜市车马喧阗，你刚盘下一间临河小茶坊。",
        name: "沈知味",
        gender: "男",
        age: 23,
        identity: "你是汴京州桥边新开张茶坊的年轻掌柜。",
        arrival: "魂穿",
        origin: "茶文化研究者",
        hint: "清晨卸下第一块门板",
        essentials: "欠着十贯押金",
      });
    });
    await flushAsync(12);

    expect(createWorldSpy).toHaveBeenCalledTimes(1);
    expect(capturedInput!.settings.premise).toContain("北宋宣和三年春");
    expect(capturedInput!.protagonist.name).toBe("沈知味");
    expect(capturedInput!.protagonist.identity).toContain("年轻掌柜");
    expect(capturedInput!.eraId).toBeNull();
    expect(capturedInput!.organize).toBe(true);
  });

  it("replaces template fields on reopen while keeping manually edited protagonist name, and keeps legacy drafts without presetSnap intact", async () => {
    const assistSpy = vi.spyOn(game, "assist").mockResolvedValue({
      premise: "明崇祯二年冬，京师风雪紧迫，你在琉璃厂经营一家旧书铺。",
      name: "AI给的名字",
      gender: "男",
      age: 29,
      identity: "你是琉璃厂旧书铺东家，暗中替友人递送邸报。",
    });
    let capturedInput: NewWorld | null = null;
    vi.spyOn(game, "createWorld").mockImplementation(async (input: NewWorld, onEvent: (e: TurnEvent) => void) => {
      capturedInput = input;
      const w = await repo.createWorld({
        title: "琉璃旧书",
        eraId: input.eraId ?? "free",
        settings: input.settings,
        opening: { parentId: null, kind: "opening", narrative: "风雪夜归人。", state: sampleState() },
      });
      const cur = await tree.cursor(repo, w.world.id);
      onEvent({ type: "done", cursor: cur, node: w.node, chips: [] });
      return w.world.id;
    });

    const appVal = makeAppValue({ route: { name: "newgame" } });
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame, {}) }));
    await flushAsync(6);

    // 1. Pick built-in template from 「开局灵感」, then manually edit protagonist name
    await clickEl(dom.doc.querySelector('[aria-label="开局灵感"]'));
    await flushAsync(4);
    const firstTemplateCard = dom.doc.querySelector<FakeElement>(".sheet .template-card")!;
    expect(firstTemplateCard).toBeTruthy();
    await clickEl(firstTemplateCard);
    await flushAsync(4);

    await changeTextEl(dom.doc.querySelector<FakeElement>('[aria-label="名字"]'), "顾砚之");
    await flushAsync(4);

    // Leave and reopen -> manually edited name stays protected, template premise/identity remain replaceable
    await dom.unmountAll();
    await flushAsync(10);
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame, {}) }));
    await flushAsync(10);

    await changeTextEl(dom.doc.querySelector<FakeElement>('[aria-label="一句话想法"]'), "明末京师琉璃厂旧书铺东家");
    await flushAsync();
    await clickEl(dom.doc.querySelector<FakeElement>(".assist-start-btn"));
    await flushAsync(14);

    expect(assistSpy).toHaveBeenCalledTimes(1);
    expect(capturedInput!.protagonist.name).toBe("顾砚之");
    expect(capturedInput!.settings.premise).toContain("明崇祯二年冬");
    expect(capturedInput!.protagonist.identity).toContain("旧书铺东家");
    expect(capturedInput!.eraId).toBeNull();

    // 2. Legacy saved draft without `presetSnap`: hand-written fields are NEVER overwritten
    await dom.unmountAll();
    assistSpy.mockClear();
    capturedInput = null;
    await repo.setSetting("newgameDraft", {
      templateId: null,
      lockedGender: null,
      title: "",
      titlePolicy: "auto",
      eraId: null,
      premise: "玩家手写旧草稿：南宋临安瓦舍说书人。",
      name: "林鹤年",
      gender: "男",
      age: "26",
      identity: "瓦舍勾栏里的年轻说书先生。",
      arrival: "魂穿",
      origin: "历史系研究生",
      openingMode: "ai",
      hint: "",
      openingText: "",
      organize: true,
      play: "plain",
      aiPilot: false,
      script: { line: "", beats: ["", "", ""], ending: "", steer: "gentle" },
      challenge: { goal: "", limit: "", failIf: "" },
      challengeId: null,
      fortune: null,
      settings: {
        mode: "history",
        clockStyle: "era",
        heroPanelEnabled: false,
        heroPanel: "",
        perspective: "你",
        style: "白话",
        length: "中",
        choiceCount: 3,
        intensity: { violence: "写实", romance: "含蓄", darkness: "写实" },
        essentials: "",
        directive: "",
        rules: "",
      },
      idea: "补充一点雨夜开场氛围",
    });

    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame, {}) }));
    await flushAsync(10);
    await clickEl(dom.doc.querySelector<FakeElement>(".assist-start-btn"));
    await flushAsync(14);

    expect(assistSpy).toHaveBeenCalledTimes(1);
    expect(capturedInput!.settings.premise).toBe("玩家手写旧草稿：南宋临安瓦舍说书人。");
    expect(capturedInput!.protagonist.name).toBe("林鹤年");
    expect(capturedInput!.protagonist.identity).toBe("瓦舍勾栏里的年轻说书先生。");
  });
});
