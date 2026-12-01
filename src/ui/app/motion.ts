// Exit motion and compositor transitions: overlays play a short closing animation
// before removal. With reduced motion (system setting or 阅读设置 → 动效 off)
// everything settles at once.
import { getPlatform } from "../../platform";

/** How long a closing overlay stays on screen; matches --dur-fast in base.css plus a frame. */
export const EXIT_MS = 170;

export type UiHapticKind = "choice" | "send" | "seal" | "boundary" | "longPress";

/** rich / simple / off; the system's "reduce motion" always means off. */
export function motionLevel(): "rich" | "simple" | "off" {
  if (typeof document === "undefined" || typeof matchMedia !== "function") return "off";
  const level = document.documentElement.dataset.motion;
  if (level === "off" || matchMedia("(prefers-reduced-motion: reduce)").matches) return "off";
  return level === "simple" ? "simple" : "rich";
}

export function motionOn(): boolean {
  if (typeof document === "undefined") return false;
  if (document.documentElement.dataset.motion === "off") return false;
  // Test environments without matchMedia get no motion, so overlays close at once there.
  if (typeof matchMedia !== "function") return false;
  return !matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Which way the last navigation went, for the screen entry animation. */
export function markNavigation(direction: "push" | "pop"): void {
  if (typeof document !== "undefined") document.documentElement.dataset.nav = direction;
}

/** A short vibration for a sent action, a finished passage or a failure; follows the 震动 setting. */
export function buzz(platform: { system: { haptic(): Promise<boolean> } }): void {
  if (typeof document !== "undefined" && document.documentElement.dataset.haptics === "off") return;
  void platform.system.haptic().catch(() => false);
}

/**
 * Semantic light haptic cue for choice taps, sending actions, milestone seals,
 * paginator boundaries, and long presses. Fires only on Android when haptics
 * are enabled in 阅读设置 (`data-haptics !== "off"`).
 */
export function triggerUiHaptic(_kind: UiHapticKind = "choice"): void {
  if (!(typeof document !== "undefined" && document.documentElement.dataset.haptics !== "off")) return;
  void getPlatform()
    .then((p) => {
      if (p.name === "android") return p.system.haptic();
      return false;
    })
    .catch(() => {});
}

/** Ink ripples on buttons at 华丽: one listener for the whole app. Never clips 3D/scene hosts. */
const RIPPLE = "button.primary, .choice, .tool-btn, .send-btn, .sheet-menu button, .world-open:not(.scene-hit), .mode-option, .settings-entry, .new-story, .theme-card, .style-card";

interface RippleHostState {
  count: number;
  prevOverflow: string;
  prevPosition: string;
  changedPosition: boolean;
}

const rippleHosts = new WeakMap<HTMLElement, RippleHostState>();

export function installRipples(): () => void {
  const onDown = (e: PointerEvent) => {
    if (motionLevel() !== "rich" || e.button !== 0) return;
    const target = (e.target as Element | null)?.closest<HTMLElement>(RIPPLE);
    if (!target || (target as HTMLButtonElement).disabled) return;
    const rect = target.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height);
    const dot = document.createElement("span");
    dot.className = "ripple";
    dot.style.width = dot.style.height = `${size}px`;
    dot.style.left = `${e.clientX - rect.left - size / 2}px`;
    dot.style.top = `${e.clientY - rect.top - size / 2}px`;
    let hostState = rippleHosts.get(target);
    if (!hostState || hostState.count === 0) {
      const computed = getComputedStyle(target);
      const changedPosition = computed.position === "static";
      hostState = {
        count: 0,
        prevOverflow: target.style.overflow,
        prevPosition: target.style.position,
        changedPosition,
      };
      rippleHosts.set(target, hostState);
      if (changedPosition) target.style.position = "relative";
      target.style.overflow = "hidden";
    }
    hostState.count += 1;
    target.appendChild(dot);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      dot.remove();
      const cur = rippleHosts.get(target);
      if (!cur) return;
      cur.count = Math.max(0, cur.count - 1);
      if (cur.count === 0 && !target.querySelector(".ripple")) {
        target.style.overflow = cur.prevOverflow;
        if (cur.changedPosition) target.style.position = cur.prevPosition;
        rippleHosts.delete(target);
      }
    };
    dot.addEventListener("animationend", finish, { once: true });
    dot.addEventListener("animationcancel", finish, { once: true });
    if (target.classList.contains("send-btn")) {
      target.classList.remove("fired"); void target.offsetWidth; target.classList.add("fired");
    }
  };
  document.addEventListener("pointerdown", onDown, { passive: true });
  return () => document.removeEventListener("pointerdown", onDown);
}

type ViewTransitionDocument = Document & { startViewTransition?: (update: () => void) => {
  ready?: Promise<void>;
  updateCallbackDone?: Promise<void>;
  finished: Promise<void>;
} };
/**
 * Runs a navigation inside a View Transition at 华丽 (where the WebView has the
 * API); otherwise just runs it. `prepare` can name shared elements in the new page.
 */
export function withViewTransition(direction: "push" | "pop", update: () => void, prepare?: () => void): void {
  const doc = document as ViewTransitionDocument;
  if (motionLevel() !== "rich" || typeof doc.startViewTransition !== "function") {
    if (typeof document !== "undefined") delete document.documentElement.dataset.bookOpen;
    update();
    prepare?.();
    return;
  }
  const root = document.documentElement;
  root.dataset.vt = direction;
  try {
    const vt = doc.startViewTransition(() => { update(); prepare?.(); });
    // These promises can reject even when their properties were never accessed.
    void vt.ready?.catch(() => {});
    void vt.updateCallbackDone?.catch(() => {});
    void vt.finished.finally(() => {
      delete root.dataset.vt;
      delete root.dataset.bookOpen;
      document.querySelectorAll<HTMLElement>("[data-vt-named]").forEach((el) => { el.style.viewTransitionName = ""; delete el.dataset.vtNamed; });
    }).catch(() => {}); // A skipped or timed-out animation must not leave an unhandled rejection.
  } catch {
    delete root.dataset.vt;
    delete root.dataset.bookOpen;
    update();
    prepare?.();
  }
}
/** Gives an element a View Transition name until the transition ends. */
export function nameForTransition(el: Element | null | undefined, name: string): void {
  if (!el) return;
  (el as HTMLElement).style.viewTransitionName = name;
  (el as HTMLElement).dataset.vtNamed = "1";
}

/** Gold dust bursting from a point: an opened book, a milestone. 华丽 only. */
export function burstDust(x: number, y: number, count = 18): void {
  if (motionLevel() !== "rich" || typeof document === "undefined") return;
  const layer = document.createElement("div");
  layer.className = "dust-burst";
  layer.style.left = `${x}px`; layer.style.top = `${y}px`;
  for (let i = 0; i < count; i++) {
    const dot = document.createElement("i");
    const angle = (360 / count) * i + Math.random() * 18;
    dot.style.setProperty("--a", `${angle}deg`);
    dot.style.setProperty("--d", `${50 + Math.random() * 90}px`);
    dot.style.setProperty("--s", `${0.6 + Math.random() * 0.9}`);
    dot.style.animationDelay = `${Math.random() * 120}ms`;
    layer.appendChild(dot);
  }
  document.body.appendChild(layer);
  window.setTimeout(() => layer.remove(), 1200);
}

/**
 * Opening a book from the home screen: the chosen design plays its crisp flourish
 * on `host`, then `go` transitions smoothly into the story (~580ms total).
 * Without 华丽 it navigates at once.
 */
export function openWithFlourish(host: HTMLElement | null, from: HTMLElement | null, go: () => void, ms = 120): void {
  if (!host || motionLevel() !== "rich") { go(); return; }
  const rect = (from ?? host).getBoundingClientRect();
  host.style.setProperty("--dx", `${Math.round(window.innerWidth / 2 - (rect.left + rect.width / 2))}px`);
  host.style.setProperty("--dy", `${Math.round(window.innerHeight * 0.42 - (rect.top + rect.height / 2))}px`);
  host.classList.add("opening");
  const group = host.closest(".home-shelf");
  group?.classList.add("opening");
  document.documentElement.dataset.bookOpen = "1";
  burstDust(rect.left + rect.width / 2, rect.top + rect.height / 2, 10);
  const clamped = Math.min(ms, 140);
  window.setTimeout(() => {
    go();
    window.setTimeout(() => {
      host.classList.remove("opening");
      group?.classList.remove("opening");
      delete document.documentElement.dataset.bookOpen;
    }, 320);
  }, clamped);
}
