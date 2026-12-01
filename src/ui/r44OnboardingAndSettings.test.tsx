import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Repo } from "../engine/db/repo";
import { Game, type TurnEvent } from "../engine/game";
import { sampleState } from "../engine/testing/fixtures";
import { DEFAULT_SETTINGS, type WorldEpilogue } from "../engine/types";
import {
  autoContextTokensForWindow,
  effectiveContextTokens,
  estimatedRecentTurnsForBudget,
  modelWindowTokensOf,
} from "../engine/contextBudget";
import type { Platform } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import { AppProvider, DEFAULT_READING, type AppValue, type Reading } from "./app/context";
import { EXIT_MS } from "./app/motion";
import Home from "./screens/Home";
import NewGame from "./screens/NewGame";
import Settings from "./screens/Settings";
import Setup from "./screens/Setup";

// ---------------------------------------------------------------------------
// Minimal layout-aware DOM environment for mounting React 19 components in Vitest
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
  offsetWidth = 358;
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

  private layoutHeight(): number {
    const childElements = this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
    if (!childElements.length) return this.offsetHeight;
    return childElements.reduce((sum, ch) => sum + ch.layoutHeight(), 0);
  }

  /** Cumulative vertical offset so inserted siblings above an input measurably shift its .top! */
  getBoundingClientRect(): DOMRect {
    let top = 0;
    let cur: FakeElement | null = this;
    while (cur && cur.parentElement) {
      for (const sib of cur.parentElement.childNodes) {
        if (sib === cur) break;
        if (sib instanceof FakeElement) {
          top += sib.layoutHeight();
        }
      }
      cur = cur.parentElement;
    }
    return makeRect(16, top, this.offsetWidth, this.layoutHeight());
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

function accessibleNameOf(el: FakeElement): string {
  const aria = el.getAttribute("aria-label");
  if (aria && aria.trim()) return aria.trim();
  return el.textContent.trim();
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
    // Also bubble to ancestors with React onClick handlers (e.g., Home world seal sync wrapper)
    let parent = el!.parentElement;
    while (parent) {
      const pClick = reactPropsOf(parent).onClick as ((e: unknown) => void) | undefined;
      pClick?.({
        type: "click",
        button: 0,
        target: el,
        currentTarget: parent,
        preventDefault() {},
        stopPropagation() {},
      });
      parent = parent.parentElement;
    }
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

function findButtonByAccessibleName(root: FakeElement, exactName: string): FakeElement | null {
  return root.querySelectorAll<FakeElement>("button").find((b) => accessibleNameOf(b) === exactName) ?? null;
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
  doc.documentElement.dataset.motion = "off";
  const storage = new Map<string, string>();
  const localStorageShim = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => storage.set(k, String(v)),
    removeItem: (k: string) => storage.delete(k),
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
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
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
  vi.stubGlobal("__APP_VERSION__", "0.22.5");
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
// 1. A6: Setup HTTP Warning Never Shifts API Key Input Downward
// ---------------------------------------------------------------------------

describe("A6: Setup HTTP warning placement & Key input stability", () => {
  it("keeps API Key input boundingClientRect().top pixel-identical before and after entering an http:// URL, placing HTTP warning below Key", async () => {
    const appVal = makeAppValue({ profile: null, route: { name: "setup", first: true } });
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(Setup, { first: true }) }));

    // Switch provider to 自定义
    await clickEl(findButtonByText(dom.doc.body, "DeepSeek"));
    await clickEl(findButtonByText(dom.doc.body, "自定义"));

    const labels = dom.doc.querySelectorAll("label.field");
    const urlLabel = labels.find((l) => l.textContent.includes("服务地址"));
    const keyLabel = labels.find((l) => l.textContent.includes("API Key"));
    expect(urlLabel).toBeTruthy();
    expect(keyLabel).toBeTruthy();

    const urlInput = urlLabel!.querySelector("input");
    const keyInput = keyLabel!.querySelector("input");
    expect(urlInput).toBeTruthy();
    expect(keyInput).toBeTruthy();

    // Measure Key input top BEFORE typing http:// URL
    expect(dom.doc.querySelector(".setup-http-warn")).toBeNull();
    const topBefore = keyInput!.getBoundingClientRect().top;

    // Enter custom HTTP URL
    await changeTextEl(urlInput, "http://127.0.0.1:18800/v1");

    const httpWarn = dom.doc.querySelector(".setup-http-warn");
    expect(httpWarn).toBeTruthy();
    expect(httpWarn!.textContent).toContain("这是 HTTP 地址");

    // Key input top MUST remain 100% pixel-identical!
    const topAfter = keyInput!.getBoundingClientRect().top;
    expect(topAfter).toBe(topBefore);

    // Verify DOM order inside .screen-body: URL -> Key -> HTTP warning
    const bodyChildren = dom.doc.querySelector(".screen-body")!.childNodes.filter(
      (n): n is FakeElement => n instanceof FakeElement,
    );
    const urlIdx = bodyChildren.indexOf(urlLabel!);
    const keyIdx = bodyChildren.indexOf(keyLabel!);
    const warnIdx = bodyChildren.indexOf(httpWarn!);
    expect(urlIdx).toBeGreaterThanOrEqual(0);
    expect(keyIdx).toBeGreaterThan(urlIdx);
    expect(warnIdx).toBeGreaterThan(keyIdx);

    // Checking the HTTP confirmation still gates saving properly
    await changeTextEl(keyInput, "sk-test-1234567890");
    const modelInput = dom.doc.querySelectorAll("label.field").find((l) => l.textContent.includes("模型名"))?.querySelector("input");
    expect(modelInput).toBeTruthy();
    await changeTextEl(modelInput, "fake-normal");

    const saveBtn = findButtonByText(dom.doc.body, "连接并开始")!;
    expect(saveBtn.disabled).toBe(true);
    await changeCheckboxEl(httpWarn!.querySelector('input[type="checkbox"]'), true);
    expect(saveBtn.disabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. A5 + B7: NewGame "30 秒开局" Streamlined Onboarding & Opening Wait Card
// ---------------------------------------------------------------------------

describe("A5 + B7: NewGame 30s streamlined onboarding & opening wait setup card", () => {
  it("A5: defaults '更多设定（可选）' to collapsed for new players while keeping all play-check.mjs & fanfic controls visible", async () => {
    const appVal = makeAppValue({ route: { name: "newgame" } });
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));

    // Collapsible secondary section is collapsed by default with 1-line summary
    const moreToggle = dom.doc.querySelector(".more-settings-toggle");
    expect(moreToggle).toBeTruthy();
    expect(moreToggle!.getAttribute("aria-expanded")).toBe("false");
    expect(moreToggle!.textContent).toContain("更多设定（可选）");
    expect(moreToggle!.textContent).toContain("默认：魂穿 · AI 开场 · 标准玩法（点此展开调整）");

    // Secondary inputs are folded away
    expect(dom.doc.querySelector('[aria-label="年龄"]')).toBeNull();
    expect(dom.doc.querySelector(".fold")).toBeNull();

    // Essential fields & play-check Step 1 buttons are visible across all 3 modes
    const modeGroup = dom.doc.querySelector('[aria-label="故事模式"]')!;
    for (const label of ["历史穿越", "自由世界", "同人"]) {
      await clickEl(findButtonByText(modeGroup, label));
      const expected =
        label === "同人"
          ? ["随便穿", "我的开局", "AI 补全空着的设定"]
          : ["随便穿", "我的开局", "开局灵感", "AI 补全空着的设定"];
      for (const name of expected) {
        expect(findButtonByAccessibleName(dom.doc.body, name), `Missing ${name} in ${label}`).toBeTruthy();
      }
      expect(dom.doc.querySelector(".assist-start-btn")?.textContent).toContain("就这样开始（会用两次 AI）");
      expect(dom.doc.querySelector('[aria-label="故事设定"]')).toBeTruthy();
      expect(dom.doc.querySelector('[aria-label="名字"]')).toBeTruthy();
      expect(dom.doc.querySelector('[aria-label="身份与处境"]')).toBeTruthy();

      if (label === "同人") {
        // Fanfic keeps reference book picker above the fold so it stays immediately playable
        expect(dom.doc.body.textContent).toContain("原著与用法");
      }
    }

    // Switch back to 历史穿越 and tap 随便穿 (play-check Step 2)
    await clickEl(findButtonByText(modeGroup, "历史穿越"));
    await clickEl(findButtonByAccessibleName(dom.doc.body, "随便穿"));

    const stickyBar = dom.doc.querySelector(".sticky-bar")!;
    const startByAria = findButtonByAccessibleName(stickyBar, "开始");
    expect(startByAria).toBeTruthy();
    expect(startByAria!.classList.contains("ready-start")).toBe(true);
    expect(startByAria!.textContent).toContain("就这样开始");
  });

  it("A5: '就这样开始（会用两次 AI）' fills empty fields via assist() and immediately launches createWorld()", async () => {
    const appVal = makeAppValue({ route: { name: "newgame" } });
    const assistSpy = vi.spyOn(game, "assist").mockResolvedValueOnce({
      premise: "贞观五年春，长安万年县，胡商命案频发。",
      name: "韩昭",
      gender: "男",
      age: 23,
      identity: "万年县新任不良人，手头正压着一桩悬案。",
      hint: "细雨夜巡查东市。",
    });
    const createSpy = vi.spyOn(game, "createWorld").mockResolvedValueOnce("world-quick-1");

    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));

    await changeTextEl(dom.doc.querySelector('[aria-label="一句话想法"]'), "贞观年间长安小捕快");
    await clickEl(dom.doc.querySelector(".assist-start-btn"));
    await flushAsync(12);

    expect(assistSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy.mock.calls[0]![0]).toMatchObject({
      settings: expect.objectContaining({
        premise: "贞观五年春，长安万年县，胡商命案频发。",
      }),
      protagonist: expect.objectContaining({
        name: "韩昭",
        identity: "万年县新任不良人，手头正压着一桩悬案。",
      }),
    });
    expect(appVal.replace).toHaveBeenCalledWith({ name: "play", worldId: "world-quick-1" });
  });

  it("A5: persists 'newgameMoreOpen' in repo and defaults open once 3+ worlds exist (unless explicitly saved)", async () => {
    const appVal = makeAppValue({ route: { name: "newgame" } });
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));

    // Expand manually -> persists true
    await clickEl(dom.doc.querySelector(".more-settings-toggle"));
    expect(dom.doc.querySelector('[aria-label="年龄"]')).toBeTruthy();
    expect(await repo.getSetting("newgameMoreOpen", null)).toBe(true);

    await dom.unmountAll();

    // Remount -> stays open from saved setting
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));
    expect(dom.doc.querySelector(".more-settings-toggle")?.getAttribute("aria-expanded")).toBe("true");
    await dom.unmountAll();

    // Clear explicit setting and create 3 worlds -> defaults open for experienced player
    await repo.setSetting("newgameMoreOpen", null);
    for (let i = 0; i < 3; i++) {
      await repo.createWorld({
        title: `旧局${i + 1}`,
        eraId: "free",
        settings: DEFAULT_SETTINGS,
        opening: { parentId: null, kind: "opening", narrative: "开卷。", state: sampleState() },
      });
    }
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));
    expect(dom.doc.querySelector(".more-settings-toggle")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("B7: renders setup summary card while waiting for opening tokens, hides immediately when motion='off', and fades out when motion='rich'", async () => {
    const appVal = makeAppValue({ route: { name: "newgame" } });
    let emitOpening!: (e: TurnEvent) => void;
    let finishOpening!: (id: string | null) => void;
    vi.spyOn(game, "createWorld").mockImplementation(
      (_input, onEvent) =>
        new Promise((resolve) => {
          emitOpening = onEvent;
          finishOpening = resolve;
        }),
    );

    const longPremise =
      "天宝七载冬月十七，长安大雪封门，西市胡商云集，贡院放榜前夕暗流涌动，一封无名书信悄然塞进崇仁坊破院门缝，牵出十年前陇右军镇旧事与朝堂争端，风波将起，谁也无法置身事外，唯有步步为营方能求存。";

    // 1. motion="off": immediate hide with zero animation on first streamed text
    dom.doc.documentElement.dataset.motion = "off";
    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(NewGame) }));
    await changeTextEl(dom.doc.querySelector('[aria-label="故事设定"]'), longPremise);
    await changeTextEl(dom.doc.querySelector('[aria-label="名字"]'), "裴砚");
    await changeTextEl(dom.doc.querySelector('[aria-label="身份与处境"]'), "滞留崇仁坊的陇西寒门举子");
    await clickEl(findButtonByText(dom.doc.body, "开始"));
    await flushAsync();

    const waitCard = dom.doc.querySelector('[aria-label="本局开场设定"]');
    expect(waitCard).toBeTruthy();
    expect(waitCard!.textContent).toContain("历史穿越");
    expect(waitCard!.textContent).toContain("裴砚");
    expect(waitCard!.textContent).toContain("滞留崇仁坊的陇西寒门举子");
    expect(waitCard!.textContent).toContain(`${[...longPremise].slice(0, 90).join("")}…`);

    await act(async () => {
      emitOpening({ type: "text", delta: "暮雪扑打窗纸。", full: "暮雪扑打窗纸。" });
    });
    expect(dom.doc.querySelector('[aria-label="本局开场设定"]')).toBeNull();
    expect(dom.doc.body.textContent).toContain("暮雪扑打窗纸。");

    await act(async () => {
      finishOpening("w-done-1");
    });
    await dom.unmountAll();

    // 2. motion="rich": keeps .leaving card during EXIT_MS fade-out then unmounts
    vi.useFakeTimers();
    try {
      dom.doc.documentElement.dataset.motion = "rich";
      const richApp = makeAppValue({
        route: { name: "newgame" },
        reading: { ...DEFAULT_READING, motion: "rich" },
      });
      await dom.mount(createElement(AppProvider, { value: richApp, children: createElement(NewGame) }));
      await changeTextEl(dom.doc.querySelector('[aria-label="故事设定"]'), "星海边境空间站");
      await changeTextEl(dom.doc.querySelector('[aria-label="名字"]'), "林澈");
      await changeTextEl(dom.doc.querySelector('[aria-label="身份与处境"]'), "空间站检修师");
      await clickEl(findButtonByText(dom.doc.body, "开始"));
      await flushAsync();

      expect(dom.doc.querySelector(".opening-setup-card:not(.leaving)")).toBeTruthy();
      await act(async () => {
        emitOpening({ type: "text", delta: "舱门轻响。", full: "舱门轻响。" });
      });
      expect(dom.doc.querySelector(".opening-setup-card.leaving")).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(EXIT_MS + 20);
      });
      expect(dom.doc.querySelector(".opening-setup-card")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. D4: Home "完" CinnabarSeal on Completed World Cards (画卷 & 书阁)
// ---------------------------------------------------------------------------

describe("D4: Home epilogue '完' CinnabarSeal across scene and shelf views", () => {
  it("renders CinnabarSeal (aria-label='已完结') only on worlds with settings.epilogue in both 画卷 and 书阁 views", async () => {
    const epilogue: WorldEpilogue = {
      text: "太史公曰：观其一生，起于微末而终于江湖。",
      seal: "完",
      headId: "n-head",
      lineId: "l-main",
      createdAt: "2026-11-30T08:00:00+08:00",
      model: "deepseek-chat",
      promptVersion: "epilogue-1",
    };

    const finished = await repo.createWorld({
      title: "长安终卷",
      eraId: "tang-748",
      settings: { ...DEFAULT_SETTINGS },
      opening: { parentId: null, kind: "opening", narrative: "雪满长安道。", state: sampleState() },
    });
    await repo.updateSettings(finished.world.id, {
      epilogue: { ...epilogue, headId: finished.node.id, lineId: finished.line.id },
    });
    const ongoing = await repo.createWorld({
      title: "汴京未央",
      eraId: "free",
      settings: { ...DEFAULT_SETTINGS, epilogue: null },
      opening: { parentId: null, kind: "opening", narrative: "汴河春水生。", state: sampleState() },
    });

    // 1. Scene view (画卷): both hero / strip cards
    const sceneApp = makeAppValue({ reading: { ...DEFAULT_READING, home: "scene", motion: "off" } });
    await dom.mount(createElement(AppProvider, { value: sceneApp, children: createElement(Home) }));
    await flushAsync(12);

    const sceneSeals = dom.doc.querySelectorAll('[aria-label="已完结"]');
    expect(sceneSeals).toHaveLength(1);
    expect(sceneSeals[0]!.classList.contains("cinnabar-seal")).toBe(true);
    expect(sceneSeals[0]!.classList.contains("seal-yin")).toBe(true);
    expect(sceneSeals[0]!.textContent).toBe("完");

    const finishedSceneEl = dom.doc
      .querySelectorAll("[data-world-id]")
      .find((el) => el.getAttribute("data-world-id") === finished.world.id);
    const ongoingSceneEl = dom.doc
      .querySelectorAll("[data-world-id]")
      .find((el) => el.getAttribute("data-world-id") === ongoing.world.id);
    expect(finishedSceneEl?.querySelector('[aria-label="已完结"]')).toBeTruthy();
    expect(ongoingSceneEl?.querySelector('[aria-label="已完结"]')).toBeNull();

    // Switch active world in HomeScene -> seal follows finished world cleanly
    const nextWorldBtn = findButtonByAccessibleName(dom.doc.body, "下一个世界");
    expect(nextWorldBtn).toBeTruthy();
    await clickEl(nextWorldBtn);
    await flushAsync();

    const finishedAfterStep = dom.doc
      .querySelectorAll("[data-world-id]")
      .find((el) => el.getAttribute("data-world-id") === finished.world.id);
    expect(finishedAfterStep?.querySelector('[aria-label="已完结"]')).toBeTruthy();
    await dom.unmountAll();

    // 2. Shelf view (书阁)
    const shelfApp = makeAppValue({ reading: { ...DEFAULT_READING, home: "shelf", motion: "off" } });
    await dom.mount(createElement(AppProvider, { value: shelfApp, children: createElement(Home) }));
    await flushAsync(12);

    const shelfBooks = dom.doc.querySelectorAll(".shelf-book");
    const finishedBook = shelfBooks.find((b) => b.getAttribute("data-world-id") === finished.world.id);
    const ongoingBook = shelfBooks.find((b) => b.getAttribute("data-world-id") === ongoing.world.id);
    expect(finishedBook).toBeTruthy();
    expect(ongoingBook).toBeTruthy();
    expect(finishedBook!.querySelector('[aria-label="已完结"]')?.textContent).toBe("完");
    expect(ongoingBook!.querySelector('[aria-label="已完结"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. G1 + R44 Reading & Play Controls in Settings.tsx
// ---------------------------------------------------------------------------

describe("G1 + R44 Settings: dynamic memory option, plain-Chinese retention note & new switches", () => {
  it("G1: renders '自动（随模型）' alongside 8k/12k/24k with accurate plain-Chinese passage retention note and saves selection", async () => {
    const profileWithWindow = {
      id: "prof-1",
      keySlot: "slot-1",
      name: "DeepSeek主力",
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      mainModel: "deepseek-chat",
      auxModel: null,
      includeUsage: true,
      allowHttp: false,
      contextWindowTokens: 128_000,
    };
    let currentProfile = profileWithWindow as AppValue["profile"];
    const setProfile = vi.fn((next) => {
      currentProfile = next;
    });

    const appVal = makeAppValue({
      profile: currentProfile,
      setProfile,
      route: { name: "settings" },
    });

    await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(Settings) }));
    await clickEl(findButtonByText(dom.doc.body, "记忆与整理"));
    await flushAsync();

    const expectedAuto = autoContextTokensForWindow(modelWindowTokensOf(profileWithWindow));
    expect(expectedAuto).toBe(16_000);
    expect(effectiveContextTokens(profileWithWindow)).toBe(16_000);
    const nPlain = estimatedRecentTurnsForBudget(expectedAuto, false);
    const mBook = estimatedRecentTurnsForBudget(expectedAuto, true);

    const autoBtn = findButtonByText(dom.doc.body, "自动（随模型）");
    const save8kBtn = findButtonByText(dom.doc.body, "省一些");
    const std12kBtn = findButtonByText(dom.doc.body, "标准");
    const more24kBtn = findButtonByText(dom.doc.body, "记得更多");
    expect(autoBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(save8kBtn).toBeTruthy();
    expect(std12kBtn).toBeTruthy();
    expect(more24kBtn).toBeTruthy();

    expect(dom.doc.body.textContent).toContain(
      `当前档位大约能记住最近 ${nPlain} 段完整原文（绑有参考书时约 ${mBook} 段）；服务支持前缀缓存时，加大记忆的实际花费远低于字面比例。`,
    );

    // Selecting 24000 ("记得更多") persists contextTokens: 24000
    await clickEl(more24kBtn);
    await flushAsync();
    expect(setProfile).toHaveBeenCalledWith(expect.objectContaining({ contextTokens: 24_000 }));
  });

  it("exposes chapterEndCard, inlineLookup, updated haptics note in ReadingPage, and choiceTap in PlayPage", async () => {
    let currentReading: Reading = { ...DEFAULT_READING, motion: "off" };
    const setReading = vi.fn((next: Reading) => {
      currentReading = next;
    });

    const appVal = makeAppValue({
      reading: currentReading,
      setReading,
      route: { name: "settings" },
    });
    const root = await dom.mount(createElement(AppProvider, { value: appVal, children: createElement(Settings) }));

    // 1. ReadingPage switches & B5 haptics note
    await clickEl(findButtonByText(dom.doc.body, "阅读与外观"));
    await flushAsync();

    const endCardSwitch = findButtonByAccessibleName(dom.doc.body, "章末显示回末小结");
    const lookupSwitch = findButtonByAccessibleName(dom.doc.body, "正文名词点一下查");
    expect(endCardSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(lookupSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(dom.doc.body.textContent).toContain("点选项、发送、盖印和翻页到头时轻轻振一下（仅手机端生效）");

    await clickEl(endCardSwitch);
    expect(setReading).toHaveBeenLastCalledWith(expect.objectContaining({ chapterEndCard: false }));

    await clickEl(lookupSwitch);
    expect(setReading).toHaveBeenLastCalledWith(expect.objectContaining({ inlineLookup: false }));

    // 2. PlayPage choiceTap ("直接发送" / "先放进输入框")
    await clickEl(findButtonByAccessibleName(dom.doc.body, "返回"));
    await clickEl(findButtonByText(dom.doc.body, "游玩默认"));
    await flushAsync();

    const sendChoiceBtn = findButtonByText(dom.doc.body, "直接发送");
    const fillChoiceBtn = findButtonByText(dom.doc.body, "先放进输入框");
    expect(sendChoiceBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(fillChoiceBtn?.getAttribute("aria-pressed")).toBe("false");

    await clickEl(fillChoiceBtn);
    expect(setReading).toHaveBeenLastCalledWith(expect.objectContaining({ choiceTap: "fill" }));

    // Re-render with updated reading to confirm aria-pressed reflects "fill"
    await act(async () => {
      root.render(
        createElement(AppProvider, {
          value: { ...appVal, reading: currentReading },
          children: createElement(Settings),
        }),
      );
    });
    expect(findButtonByText(dom.doc.body, "先放进输入框")?.getAttribute("aria-pressed")).toBe("true");
  });
});
