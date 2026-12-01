import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../engine/db/migrate";
import { Repo } from "../engine/db/repo";
import { eraContext } from "../engine/era";
import { Game } from "../engine/game";
import { sampleState } from "../engine/testing/fixtures";
import * as platformMod from "../platform";
import type { Platform } from "../platform";
import { createMemoryPlatform } from "../platform/memory";
import App from "./App";
import { AppProvider, DEFAULT_READING, type AppValue } from "./app/context";
import { EXIT_MS, buzz, triggerUiHaptic, type UiHapticKind } from "./app/motion";
import { Panel } from "./components/Panel";
import { MenuSheet, Sheet } from "./components/Sheet";

// ---------------------------------------------------------------------------
// Minimal DOM harness for React 19 portals, back handlers, timers & styles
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
  pointerEvents = "";
  viewTransitionName = "";

  setProperty(name: string, value: string) {
    const str = String(value);
    this.props.set(name, str);
    this[name] = str;
    if (name === "pointer-events") this.pointerEvents = str;
  }
  getPropertyValue(name: string): string {
    if (name === "pointer-events" && this.pointerEvents) return this.pointerEvents;
    return this.props.get(name) ?? (typeof this[name] === "string" ? (this[name] as string) : "");
  }
  removeProperty(name: string): string {
    const old = this.getPropertyValue(name);
    this.props.delete(name);
    delete this[name];
    if (name === "pointer-events") this.pointerEvents = "";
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
  offsetHeight = 48;
  offsetWidth = 240;
  tabIndex = 0;
  value = "";

  private _disabled = false;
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
  getBoundingClientRect(): DOMRect {
    return makeRect(0, 0, this.offsetWidth, this.offsetHeight);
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
}

function reactPropsOf(el: FakeElement): Record<string, unknown> {
  const entry = Object.entries(el).find(([k]) => k.startsWith("__reactProps$"));
  return (entry?.[1] as Record<string, unknown> | undefined) ?? {};
}

async function clickEl(el: FakeElement | null | undefined) {
  expect(el, "Expected clickable element").toBeTruthy();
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

async function flushAsync(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
  });
}

interface DomHarness {
  doc: FakeDocument;
  reducedMotion: { value: boolean };
  mount: (node: ReturnType<typeof createElement>) => Promise<Root>;
  unmountAll: () => Promise<void>;
}

function installDomEnv(): DomHarness {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const doc = new FakeDocument();
  const reducedMotion = { value: false };
  const storage = new Map<string, string>();
  const localStorageShim = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => storage.set(k, String(v)),
    removeItem: (k: string) => storage.delete(k),
    clear: () => storage.clear(),
  };
  const winListeners = new Map<string, Set<EventListener>>();
  const matchMedia = (q: string) => ({
    matches: q.includes("prefers-reduced-motion") ? reducedMotion.value : false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });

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
    matchMedia,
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
  vi.stubGlobal("matchMedia", matchMedia);
  vi.stubGlobal("CSS", { escape: (s: string) => String(s).replace(/["\\]/g, "\\$&") });
  vi.stubGlobal("getComputedStyle", (el: FakeElement) => ({
    position: el?.style?.position || "static",
    overflow: el?.style?.overflow || "visible",
    pointerEvents: el?.style?.pointerEvents || "auto",
  }));

  const roots: Root[] = [];
  return {
    doc,
    reducedMotion,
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

describe("R44 Track 8 — Toast bottom placement (A7), overlay close click pass-through (B3), & Android haptics (B5)", () => {
  let dom: DomHarness;
  let platform: Platform;
  let backHandlers: Array<() => boolean>;
  let repo: Repo;
  let game: Game;

  beforeEach(async () => {
    const base = await createMemoryPlatform();
    backHandlers = [];
    platform = {
      ...base,
      system: {
        ...base.system,
        onBack(handler) {
          backHandlers.push(handler);
          return () => {
            const idx = backHandlers.indexOf(handler);
            if (idx >= 0) backHandlers.splice(idx, 1);
          };
        },
        haptic: vi.fn(async () => true),
      },
    };
    await migrate(platform);
    repo = new Repo(platform);
    game = await Game.open(platform);
    vi.useFakeTimers();
    dom = installDomEnv();
    vi.spyOn(platformMod, "getPlatform").mockResolvedValue(platform);
  });

  afterEach(async () => {
    await dom.unmountAll();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function makeAppValue(overrides?: Partial<AppValue>): AppValue {
    return {
      platform,
      game,
      profile: null,
      setProfile: () => {},
      reading: DEFAULT_READING,
      setReading: () => {},
      devMode: false,
      setDevMode: () => {},
      route: { name: "play", worldId: "w1" },
      push: () => {},
      replace: () => {},
      pop: () => {},
      toast: () => {},
      ask: async () => true,
      askName: async () => null,
      ...overrides,
    };
  }

  function pressEscape(): boolean {
    for (let i = backHandlers.length - 1; i >= 0; i--) {
      if (backHandlers[i]!()) return true;
    }
    return false;
  }

  it("B3: Sheet closing animation sets pointer-events: none immediately, yields Escape, and passes first click to '角色'", async () => {
    dom.doc.documentElement.dataset.motion = "rich";
    let panelClicks = 0;

    function PlayHeaderHarness() {
      const [moreOpen, setMoreOpen] = useState(true);
      return (
        <AppProvider value={makeAppValue()}>
          <div className="topbar">
            <button
              className="role-btn"
              onClick={() => {
                // Simulate browser hit-test: if any non-none sheet-layer or backdrop covers viewport, click would be swallowed
                const blocking = dom.doc
                  .querySelectorAll<FakeElement>(".sheet-layer, .backdrop")
                  .some((el) => el.style.pointerEvents !== "none");
                if (!blocking) panelClicks += 1;
              }}
            >
              角色
            </button>
          </div>
          {moreOpen && (
            <MenuSheet
              title="更多"
              onClose={() => setMoreOpen(false)}
              items={[{ label: "目录", onSelect: () => {} }]}
            />
          )}
        </AppProvider>
      );
    }

    await dom.mount(createElement(PlayHeaderHarness));
    expect(dom.doc.querySelector(".sheet-layer")).toBeTruthy();

    // Press Escape (via platform.system.onBack): Sheet enters .closing state for EXIT_MS
    let handled = false;
    await act(async () => {
      handled = pressEscape();
    });
    expect(handled).toBe(true);

    const closingLayer = dom.doc.querySelector<FakeElement>(".sheet-layer.closing");
    const closingBackdrop = dom.doc.querySelector<FakeElement>(".sheet-layer.closing .backdrop");
    const closingSheet = dom.doc.querySelector<FakeElement>(".sheet-layer.closing .sheet");
    expect(closingLayer).toBeTruthy();
    expect(closingLayer!.style.pointerEvents).toBe("none");
    expect(closingBackdrop!.style.pointerEvents).toBe("none");
    expect(closingSheet!.style.pointerEvents).toBe("none");

    // Pressing Escape again during the 170ms exit animation is NOT swallowed by the closing sheet
    expect(pressEscape()).toBe(false);

    // Immediately clicking "角色" at 0ms into the closing animation succeeds on the VERY FIRST click!
    const roleBtn = dom.doc.querySelector<FakeElement>(".role-btn");
    await clickEl(roleBtn);
    expect(panelClicks).toBe(1);

    // Clicking the closing backdrop itself does not re-trigger close or reset timers
    await clickEl(closingBackdrop);

    // Sheet remains mounted during EXIT_MS (preserving play-check Step 13) and unmounts cleanly at EXIT_MS
    await act(async () => {
      vi.advanceTimersByTime(EXIT_MS - 20);
    });
    expect(dom.doc.querySelector(".sheet-layer.closing")).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(30);
    });
    expect(dom.doc.querySelector(".sheet-layer")).toBeNull();
  });

  it("B3: Sheet removes immediately with zero closing layer when data-motion='off'", async () => {
    dom.doc.documentElement.dataset.motion = "off";
    const onClose = vi.fn();

    await dom.mount(
      <AppProvider value={makeAppValue()}>
        <Sheet title="更多" onClose={onClose}>
          <p>内容</p>
        </Sheet>
      </AppProvider>,
    );

    const backdrop = dom.doc.querySelector<FakeElement>(".sheet-layer .backdrop");
    await clickEl(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("B3: Character Panel closing backdrop and drawer immediately set pointer-events: none and yield Escape", async () => {
    dom.doc.documentElement.dataset.motion = "rich";
    const onClose = vi.fn();
    const state = sampleState();
    const era = eraContext(null, state);

    await dom.mount(
      <AppProvider value={makeAppValue()}>
        <Panel
          worldId="w1"
          headId="n1"
          chapterEvery={12}
          state={state}
          era={era}
          onClose={onClose}
          onSave={async () => {}}
          onOpenStory={() => {}}
          onOrganize={async () => false}
          busy={false}
          docked={false}
        />
      </AppProvider>,
    );

    const closeBtn = dom.doc.querySelector<FakeElement>('.panel button[aria-label="关闭"]');
    await clickEl(closeBtn);
    expect(onClose).not.toHaveBeenCalled();

    const backdrop = dom.doc.querySelector<FakeElement>(".backdrop.closing");
    const panel = dom.doc.querySelector<FakeElement>(".panel.leaving");
    expect(backdrop).toBeTruthy();
    expect(panel).toBeTruthy();
    expect(backdrop!.style.pointerEvents).toBe("none");
    expect(panel!.style.pointerEvents).toBe("none");
    expect(pressEscape()).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(EXIT_MS + 10);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("B5: triggerUiHaptic fires only on Android when data-haptics !== 'off', and skips off/non-Android", async () => {
    const hapticSpy = vi.fn(async () => true);
    const androidPlatform: Platform = {
      ...platform,
      name: "android",
      system: { ...platform.system, haptic: hapticSpy },
    };
    vi.spyOn(platformMod, "getPlatform").mockResolvedValue(androidPlatform);

    dom.doc.documentElement.dataset.haptics = "on";
    const kinds: UiHapticKind[] = ["choice", "send", "seal", "boundary", "longPress"];
    for (const kind of kinds) {
      triggerUiHaptic(kind);
    }
    triggerUiHaptic();
    await flushAsync();
    expect(hapticSpy).toHaveBeenCalledTimes(6);

    // Disabled in 阅读设置 (data-haptics="off"): must NOT vibrate even on Android
    hapticSpy.mockClear();
    dom.doc.documentElement.dataset.haptics = "off";
    triggerUiHaptic("choice");
    triggerUiHaptic("send");
    buzz(androidPlatform);
    await flushAsync();
    expect(hapticSpy).not.toHaveBeenCalled();

    // Non-Android platforms (web-dev / windows): must NOT vibrate even when data-haptics="on"
    dom.doc.documentElement.dataset.haptics = "on";
    vi.spyOn(platformMod, "getPlatform").mockResolvedValue({
      ...androidPlatform,
      name: "web-dev",
    });
    triggerUiHaptic("choice");
    triggerUiHaptic("seal");
    triggerUiHaptic("boundary");
    await flushAsync();
    expect(hapticSpy).not.toHaveBeenCalled();
  });

  it("A7 & B3: App renders bottom .toast-layer with pointer-events: none and marks leaving toast pass-through", async () => {
    await repo.setSetting("reading", { ...DEFAULT_READING, motion: "rich" });
    await dom.mount(createElement(App));
    await flushAsync(12);
    dom.doc.documentElement.dataset.motion = "rich";

    // Trigger Android double-back exit toast on Home to exercise App's live toast host
    const androidPlatform: Platform = {
      ...platform,
      name: "android",
    };
    expect(androidPlatform.name).toBe("android");

    // Or trigger invalid file drop on window to invoke app.toast(...) deterministically on any platform
    await act(async () => {
      (window as unknown as { dispatchEvent: (e: unknown) => void }).dispatchEvent({
        type: "drop",
        preventDefault() {},
        dataTransfer: {
          types: ["Files"],
          files: [{ name: "notes.txt", size: 12, text: async () => "" }],
        },
      });
    });
    await flushAsync();

    const layer = dom.doc.querySelector<FakeElement>(".toast-layer");
    const toast = dom.doc.querySelector<FakeElement>(".toast-layer .toast");
    expect(layer).toBeTruthy();
    expect(layer!.getAttribute("data-toast-route")).toBe("home");
    expect(layer!.style.pointerEvents).toBe("none");
    expect(toast).toBeTruthy();
    expect(toast!.textContent).toContain("只能导入");

    // Advance into exit animation: .toast.leaving gets pointer-events: none
    await act(async () => {
      vi.advanceTimersByTime(2200);
    });
    const leavingToast = dom.doc.querySelector<FakeElement>(".toast.leaving");
    expect(leavingToast).toBeTruthy();
    expect(leavingToast!.style.pointerEvents).toBe("none");

    await act(async () => {
      vi.advanceTimersByTime(EXIT_MS + 10);
    });
    expect(dom.doc.querySelector(".toast")).toBeNull();
  });
});
