import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LazyBoundary, lazyWithRetry } from "./app/lazyWithRetry";
import { loadNotifyPrefs } from "./app/notifyPrefs";
import { flushSync } from "react-dom";
import { installRipples, markNavigation, nameForTransition, withViewTransition } from "./app/motion";
import { getPlatform, type Platform } from "../platform";
import { Game, type LlmConfig } from "../engine/game";
import { chatCompletionsUrl, listProfiles, type Profile } from "../engine/llm/providers";
import { AppProvider, DEFAULT_READING, PAPER_TONES, STYLE_KEY, THEME_KEY, normalizeReading, resolvedTheme, useToast, type AppValue, type Reading, type Route } from "./app/context";
import { Dialog, type DialogRequest } from "./components/Dialog";
import { BootSplash as RawBootSplash } from "./components/BootSplash";
import { archiveProblems, importWorld } from "../engine/archive";
import { useMouse } from "./components/useMedia";
import { useShortcuts } from "./components/useShortcuts";
import Home from "./screens/Home";
import Play, { invalidatePlayViewCache } from "./screens/Play";
import { sweepDraftKey } from "./app/setupDraft";
import { applyFallback, llmFor } from "./app/llmConfig";
import { updateStore } from "./app/updateStore";

const loadSetupScreen = () => import("./screens/Setup");
const loadNewGameScreen = () => import("./screens/NewGame");
const loadAgentConversationScreen = () => import("./screens/AgentConversation");
const loadCompanionScreen = () => import("./screens/CompanionScreen");
const loadReaderScreen = () => import("./screens/ReaderScreen");
const loadSettingsScreen = () => import("./screens/Settings");
const loadGuideScreen = () => import("./screens/Guide");

export const LAZY_SCREEN_LOADERS: ReadonlyArray<() => Promise<unknown>> = [
  loadNewGameScreen,
  loadReaderScreen,
  loadCompanionScreen,
  loadSettingsScreen,
  loadSetupScreen,
  loadGuideScreen,
  loadAgentConversationScreen,
];

const Setup = lazyWithRetry(loadSetupScreen);
const NewGame = lazyWithRetry(loadNewGameScreen);
const AgentConversation = lazyWithRetry(loadAgentConversationScreen);
const CompanionScreen = lazyWithRetry(loadCompanionScreen);
const ReaderScreen = lazyWithRetry(loadReaderScreen);
const Settings = lazyWithRetry(loadSettingsScreen);
const Guide = lazyWithRetry(loadGuideScreen);

type IdleSchedulerHost = {
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
};

/** Schedules one background prefetch pass using requestIdleCallback with a 600ms setTimeout fallback (C1). */
export function scheduleIdleScreenPrefetch(
  onPrefetch: () => void,
  host: IdleSchedulerHost = typeof window !== "undefined" ? (window as unknown as IdleSchedulerHost) : globalThis,
): () => void {
  if (typeof host.requestIdleCallback === "function") {
    const id = host.requestIdleCallback(() => onPrefetch(), { timeout: 2000 });
    return () => host.cancelIdleCallback?.(id);
  }
  const timer = host.setTimeout(() => onPrefetch(), 600);
  return () => host.clearTimeout(timer);
}

const BootSplash: (props: { ready?: boolean }) => ReturnType<typeof RawBootSplash> = RawBootSplash;

export function applyPendingOpeningLaunch(
  _stack: Route[],
  prevSeq: number,
  pendingOpeningId: string,
): { stack: Route[]; resumeSeq: number } {
  return {
    stack: [{ name: "home" }, { name: "newgame", resumeRunId: pendingOpeningId }],
    resumeSeq: prevSeq + 1,
  };
}

/** Each style and theme's --bg (tokens.css), for the phone's status and navigation bars. */
const BAR_COLORS = {
  scroll: { paper: "#efe5cf", day: "#faf7f0", night: "#131518" },
  ink: { paper: "#f7f5f0", day: "#fbfaf7", night: "#121212" },
} as const;

function applyReading(r: Reading) {
  const root = document.documentElement;
  const theme = resolvedTheme(r.theme);
  root.dataset.theme = theme;
  root.dataset.style = r.style;
  const customTone = root.dataset.readerTone
    ? PAPER_TONES.find((t) => t.id === root.dataset.readerTone && t.bg)
    : undefined;
  void getPlatform()
    .then((p) =>
      p.system.setSystemBars(
        customTone ? customTone.bg : BAR_COLORS[r.style][theme],
        customTone ? customTone.dark : theme === "night",
      ),
    )
    .catch(() => {});
  root.dataset.font = r.fontFamily;
  root.dataset.motion = r.motion;
  root.dataset.indent = r.indent ? "on" : "off";
  root.dataset.haptics = r.haptics ? "on" : "off";
  try {
    localStorage.setItem(THEME_KEY, r.theme);
    localStorage.setItem(STYLE_KEY, r.style);
    localStorage.setItem("lishi.motion", r.motion);
  } catch { /* storage may be unavailable */ }
  root.style.setProperty("--story-size", `${r.size}px`);
  // Sans text reads better a little tighter (AUDIT_V4 10.3).
  root.style.setProperty("--story-leading", String(r.serif ? r.leading : Math.max(1.6, r.leading - 0.2)));
  root.style.setProperty("--story-paragraph", `${r.paragraph}em`);
  root.style.setProperty("--story-measure", `${r.measure}em`);
  root.style.setProperty("--story-tracking", `${r.letterSpacing}em`);
  root.style.setProperty("--story-pad-x", r.pageMargin === "compact" ? "14px" : r.pageMargin === "wide" ? "30px" : "20px");
}

/**
 * Drag a .lishi.json world file onto the window to import it (UX_APP_BASICS #59).
 * Tauri's own drop handling is off (dragDropEnabled: false), so the WebView
 * gets ordinary HTML drop events with the file's contents, as in a browser.
 * Anything else dropped is ignored, and the window never navigates to it.
 */
function useDropImport(value: AppValue | null, imported: () => void) {
  const latest = useRef({ value, imported });
  latest.current = { value, imported };
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = latest.current.value ? "copy" : "none";
    };
    const drop = async (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      const app = latest.current.value;
      const file = e.dataTransfer?.files[0];
      if (!app || !file) return;
      if (!/\.json$/i.test(file.name)) { app.toast("只能导入本游戏导出的世界文件（.lishi.json）"); return; }
      if (file.size > 64 * 1024 * 1024) { app.toast("没有导入：文件太大"); return; }
      let data: unknown = null;
      try { data = JSON.parse(await file.text()); } catch { /* reported below */ }
      const problems = archiveProblems(data);
      if (problems.length) { app.toast(`没有导入：${problems[0]}`); return; }
      const world = (data as { world: { id: string; title: string } }).world;
      let mode: "new" | "replace" = "replace";
      // The same world is already here: keep both, never overwrite from a drop.
      if (await app.game.repo.getWorld(world.id)) {
        if (!await app.ask({ title: `已经有“${world.title}”了`, message: "另存为新的世界，两个都留着，新的标“导入”。要覆盖现有的，请在首页用“从文件导入世界…”。", confirm: "另存为新的世界" })) return;
        mode = "new";
      }
      try {
        await importWorld(app.game.repo, data, mode);
        invalidatePlayViewCache(world.id);
      } catch {
        app.toast("没有导入，请再试一次");
        return;
      }
      app.toast(mode === "new" ? "已另存为新的世界" : `已导入“${world.title}”`);
      latest.current.imported();
    };
    const onDrop = (e: DragEvent) => void drop(e);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", onDrop);
    return () => { window.removeEventListener("dragover", over); window.removeEventListener("drop", onDrop); };
  }, []);
}

export default function App() {
  const [boot, setBoot] = useState<{ platform: Platform; game: Game } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfileState] = useState<Profile | null>(null);
  const [reading, setReadingState] = useState<Reading>(DEFAULT_READING);
  const [devMode, setDevModeState] = useState(false);
  const [stack, setStack] = useState<Route[]>([{ name: "home" }]);
  const [newGameResumeSeq, setNewGameResumeSeq] = useState(0);
  const [toastState, toast, clearToast] = useToast();
  // "Follow the system" follows it live, too.
  useEffect(() => {
    if (reading.theme !== "auto") return;
    const query = matchMedia("(prefers-color-scheme: dark)");
    const change = () => applyReading(reading);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, [reading]);
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const exitArmed = useRef(false);
  const mountedPlayWorldIdRef = useRef<string | null>(null);

  // Startup runs once. React's dev double-run would otherwise boot twice in parallel:
  // the second boot could read the "welcomed" mark the first-run page had just
  // written and drop that page, and the database and backup would start twice.
  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void (async () => {
      const platform = await getPlatform();
      const game = await Game.open(platform);
      void game.autoBackup();
      // Dev builds only: lets UI scripts build large test worlds (scripts/ui/long-world.mjs).
      if (import.meta.env.DEV) (window as unknown as { __lishi: unknown }).__lishi = { game };
      const profiles = await listProfiles(game.repo);
      const activeId = await game.repo.getSetting<string | null>("activeProfile", null);
      const active = profiles.find((p) => p.id === activeId) ?? profiles[0] ?? null;
      game.llm = llmFor(active);
      await applyFallback(game, active);
      const r = normalizeReading(await game.repo.getSetting<Partial<Reading>>("reading", {}));
      // The network choice applies to every request from the start, including recovery.
      const network = await game.repo.getSetting<{ proxy: "none" | "system" | "custom"; proxyUrl?: string | null }>("network", { proxy: "none" });
      await platform.llm.setNetwork(network).catch(() => {});
      void sweepDraftKey(platform, game.repo).catch(() => {});
      applyReading(r);
      setReadingState(r);
      setDevModeState(await game.repo.getSetting("devMode", false));
      setProfileState(active);
      // Reattaches runs still being written; it never opens a story by itself.
      if (active) await game.recoverPending().catch(() => {});
      setStack([{ name: "home" }]);
      setBoot({ platform, game });
    })().catch((e) => setError(String(e?.message ?? e)));
  }, []);

  // A message belongs to the screen it was shown on (AUDIT_V4 1.10): moving on clears it.
  // The direction picks the screen entry animation (base.css, :root[data-nav]).
  // At 华丽 a page change runs as a View Transition; opening a book grows its cover into the story (D160).
  // A new screen starts at its top; going back returns to where the screen under it was
  // (the window scrolls, so a pushed page otherwise opened halfway down: R30 step 3 walkthrough).
  const scrolls = useRef<number[]>([]);
  const push = useCallback((r: Route) => {
    clearToast(); markNavigation("push");
    const esc = (id: string) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id);
    if (r.name === "play") {
      nameForTransition(document.querySelector(`[data-world-id="${esc(r.worldId)}"] .book-art`), "story-card");
    } else if (r.name === "reader" && r.bookId) {
      const id = esc(r.bookId);
      nameForTransition(
        document.querySelector(`[data-book-id="${id}"].opening .book-art`) ??
          document.querySelector(`[data-book-id="${id}"] .book-art`),
        "story-card",
      );
    }
    scrolls.current.push(window.scrollY);
    withViewTransition("push", () => { flushSync(() => setStack((s) => [...s, r])); window.scrollTo?.(0, 0); }, () => {
      if (r.name === "play") nameForTransition(document.querySelector(".preserved-play:not([data-inactive]) > *"), "story-card");
      else if (r.name === "reader" && r.bookId) nameForTransition(document.querySelector(".reader-screen"), "story-card");
    });
  }, [clearToast]);
  const replace = useCallback((r: Route) => { clearToast(); markNavigation("push"); withViewTransition("push", () => { flushSync(() => setStack((s) => [...s.slice(0, -1), r])); window.scrollTo?.(0, 0); }); }, [clearToast]);
  const pop = useCallback(() => {
    clearToast(); markNavigation("pop");
    const back = scrolls.current.pop() ?? 0;
    withViewTransition("pop", () => { flushSync(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s))); window.scrollTo?.(0, back); });
  }, [clearToast]);
  useEffect(() => installRipples(), []);
  // R29-T006: a tapped "写好了" or "没写完" opens that story, at start, on resume, and from foreground taps.
  const topRoute = useRef<Route>(stack.at(-1) ?? { name: "home" });
  topRoute.current = stack.at(-1) ?? { name: "home" };
  const focusModeRef = useRef(reading.focusMode);
  focusModeRef.current = reading.focusMode;
  useEffect(() => {
    if (!boot?.platform.system.takeLaunchTarget) return;
    const { platform, game } = boot;
    void loadNotifyPrefs(game.repo).then((prefs) => platform.system.setNotifyPrefs?.(prefs)).catch(() => {});
    const take = async (event?: Event) => {
      if (event?.type === "visibilitychange" && document.visibilityState !== "visible") return;
      const target = await platform.system.takeLaunchTarget?.().catch(() => null);
      if (!target?.worldId) return;
      if (!(await game.repo.getWorld(target.worldId))) {
        // An interrupted or failed opening has not created its `worlds` row yet; open NewGame so the player can resume it (B04).
        const pendingOpening = await game.unfinishedOpening(target.runId ?? undefined).catch(() => null);
        if (pendingOpening && pendingOpening.worldId === target.worldId) {
          clearToast();
          setNewGameResumeSeq((seq) => applyPendingOpeningLaunch(topRoute.current ? [topRoute.current] : [], seq, pendingOpening.id).resumeSeq);
          setStack((s) => applyPendingOpeningLaunch(s, 0, pendingOpening.id).stack);
        }
        return;
      }
      const resumeRunId = target.action === "resume" ? target.runId ?? undefined : undefined;
      const next: Route = { name: "play", worldId: target.worldId, resumeRunId };
      const top = topRoute.current;
      const sameStory = top.name === "play" && top.worldId === next.worldId;
      setStack((s) => {
        const current = s.at(-1);
        return current?.name === "play" && current.worldId === next.worldId
          ? resumeRunId ? [...s.slice(0, -1), next] : s
          : [{ name: "home" }, next];
      });
      if (sameStory) {
        if (!resumeRunId) game.notifyAgentChange(target.worldId);
        window.dispatchEvent(new Event("lishi:catch-up"));
      }
    };
    void take();
    document.addEventListener("visibilitychange", take);
    window.addEventListener("lishi:launch-target", take);
    return () => {
      document.removeEventListener("visibilitychange", take);
      window.removeEventListener("lishi:launch-target", take);
    };
  }, [boot]);

  // Idle background update preparation (only acts when user explicitly enabled `autoUpdate`)
  // and cross-screen in-app toast when a background passage finishes writing while on another page.
  useEffect(() => {
    if (!boot) return;
    const { game, platform } = boot;
    const uStore = updateStore(game.repo, platform);
    const idleTimer = window.setTimeout(() => {
      void uStore.check().then(() => uStore.autoPrepare()).catch(() => {});
    }, 3500);

    let live = true;
    let pollTimer = 0;
    const trackedHeads = new Map<string, string | null>();
    const notifiedNodes = new Set<string>();
    const schedulePoll = (ms: number) => {
      window.clearTimeout(pollTimer);
      if (live) pollTimer = window.setTimeout(() => void syncRunning(), ms);
    };
    const syncRunning = async (changedWorldId?: string) => {
      if (!changedWorldId && typeof document !== "undefined" && document.visibilityState === "hidden") {
        schedulePoll(15000);
        return;
      }
      try {
        const rows = await platform.sql
          .query("SELECT DISTINCT world_id FROM execution_runs WHERE status IN ('running','committing')")
          .catch(() => []);
        if (!live) return;
        const activeIds = new Set(rows.map((r) => String((r as { world_id: string }).world_id)));
        for (const wid of activeIds) {
          if (!trackedHeads.has(wid)) {
            const w = await game.repo.getWorld(wid).catch(() => null);
            const line = w?.currentLineId ? await game.repo.getLine(w.currentLineId).catch(() => null) : null;
            trackedHeads.set(wid, line?.nodeId ?? null);
          }
        }
        const candidates = changedWorldId ? [changedWorldId] : [...trackedHeads.keys()];
        for (const wid of candidates) {
          if (!trackedHeads.has(wid) || activeIds.has(wid)) continue;
          const prevNodeId = trackedHeads.get(wid) ?? null;
          trackedHeads.delete(wid);
          const top = topRoute.current;
          if (top.name === "newgame" || (top.name === "play" && top.worldId === wid)) continue;
          const w = await game.repo.getWorld(wid).catch(() => null);
          const line = w?.currentLineId ? await game.repo.getLine(w.currentLineId).catch(() => null) : null;
          if (!w || !line || line.nodeId === prevNodeId || notifiedNodes.has(line.nodeId)) continue;
          const headNode = await game.repo.getNode(line.nodeId).catch(() => null);
          if (!headNode || headNode.kind === "edit" || headNode.status === "interrupted") continue;
          notifiedNodes.add(headNode.id);
          if (live && !(topRoute.current.name === "reader" && focusModeRef.current)) {
            toast(`《${w.title}》下一段写好了`, {
              label: "去看",
              run: () => push({ name: "play", worldId: wid }),
            });
          }
        }
        schedulePoll(trackedHeads.size > 0 ? 2500 : 15000);
      } catch {
        schedulePoll(15000);
      }
    };
    const onVisible = () => { if (document.visibilityState === "visible") void syncRunning(); };
    void syncRunning();
    const off = game.subscribe((wid) => void syncRunning(wid));
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      window.clearTimeout(idleTimer);
      window.clearTimeout(pollTimer);
      off();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [boot, push, toast]);
  // Each request gets its own id as the dialog's key, so re-renders keep what was typed;
  // a new request answers the one it replaces as cancelled.
  const dialogId = useRef(0);
  const openDialog = useCallback((next: DialogRequest) => setDialog((old) => {
    if (old) (old.resolve as (v: boolean | string | null) => void)(old.kind === "confirm" ? false : null);
    return next;
  }), []);
  const ask = useCallback((o: { title: string; message?: string; confirm: string; danger?: boolean }) =>
    new Promise<boolean>((resolve) => openDialog({ kind: "confirm", ...o, id: ++dialogId.current, resolve })), [openDialog]);
  const askName = useCallback((o: { title: string; initial?: string; placeholder?: string; confirm?: string; allowEmpty?: boolean }) =>
    new Promise<string | null>((resolve) => openDialog({ kind: "name", ...o, initial: o.initial ?? "", id: ++dialogId.current, resolve })), [openDialog]);

  const readingSaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingReadingSave = useRef<Reading | null>(null);
  const flushReadingSave = useCallback(() => {
    if (readingSaveTimer.current !== undefined) {
      clearTimeout(readingSaveTimer.current);
      readingSaveTimer.current = undefined;
    }
    if (pendingReadingSave.current && boot) {
      const latest = pendingReadingSave.current;
      pendingReadingSave.current = null;
      void boot.game.repo.setSetting("reading", latest).catch(() => {});
    }
  }, [boot]);

  useEffect(() => {
    if (!boot) return;
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushReadingSave();
      }
    };
    const onPageHide = () => {
      flushReadingSave();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      flushReadingSave();
    };
  }, [boot, flushReadingSave]);

  // Screen-level back, registered once so overlays opened later run first:
  // pop the stack; on the home screen, press twice to exit.
  const depth = useRef(1);
  depth.current = stack.length;
  useEffect(() => {
    if (!boot) return;
    return boot.platform.system.onBack(() => {
      if (depth.current > 1) {
        pop();
        return true;
      }
      // Only Android's back button can leave the app; Escape on a desktop stops here.
      if (boot.platform.name !== "android") return false;
      if (exitArmed.current) return false;
      exitArmed.current = true;
      toast("再按一次退出");
      setTimeout(() => (exitArmed.current = false), 2000);
      return true;
    });
  }, [boot, pop, toast]);

  const value = useMemo<AppValue | null>(() => boot && {
    platform: boot.platform,
    game: boot.game,
    profile,
    setProfile(p) {
      setProfileState(p);
      boot.game.llm = llmFor(p);
      void boot.game.repo.setSetting("activeProfile", p?.id ?? null).then(() => applyFallback(boot.game, p));
    },
    reading,
    setReading(r) {
      applyReading(r);
      setReadingState(r);
      pendingReadingSave.current = r;
      clearTimeout(readingSaveTimer.current);
      readingSaveTimer.current = setTimeout(() => {
        flushReadingSave();
      }, 200);
    },
    devMode,
    setDevMode(v) {
      setDevModeState(v);
      void boot.game.repo.setSetting("devMode", v);
    },
    route: stack[stack.length - 1],
    push, replace, pop, toast, ask, askName,
  }, [boot, profile, reading, devMode, stack, push, replace, pop, toast, ask, askName]);

  // A dropped world shows up on the home screen at once.
  const [homeKey, setHomeKey] = useState(0);
  useDropImport(value, () => setHomeKey((k) => k + 1));
  // Outside the play screen (which has its own, longer list): settings and the guide from anywhere.
  const mouse = useMouse();
  const here = value?.route.name;
  const prefetchedScreens = useRef(false);
  useEffect(() => {
    if (!boot || here !== "home" || prefetchedScreens.current) return;
    return scheduleIdleScreenPrefetch(() => {
      prefetchedScreens.current = true;
      for (const load of LAZY_SCREEN_LOADERS) {
        void load().catch(() => {});
      }
    });
  }, [boot, here]);
  useShortcuts({
    "Ctrl+,": { inInputs: true, run: () => { if (!value || here === "settings") return false; value.push({ name: "settings" }); } },
    "F1": { inInputs: true, run: () => { if (!value || here === "guide") return false; value.push({ name: "guide" }); } },
  }, mouse && !!value && here !== "play");

  if (error) {
    mountedPlayWorldIdRef.current = null;
    return (
      <div className="screen-body stack">
        <p>启动失败：{error}</p>
        <button type="button" onClick={() => window.location.reload()}>重试</button>
      </div>
    );
  }
  const route = value?.route ?? null;
  // Keep the player's ordinary draft, loaded passages and viewport alive
  // while the separate assistant, companion, or reader page is open on top of Play.
  const underlyingPlay = value
    ? [...stack].reverse().find((item): item is Extract<Route, { name: "play" }> => item.name === "play")
    : undefined;
  const canPreservePlay =
    route?.name === "agent" || route?.name === "companion" || route?.name === "reader";
  const storyId =
    route?.name === "play"
      ? route.worldId
      : canPreservePlay && underlyingPlay && mountedPlayWorldIdRef.current === underlyingPlay.worldId
        ? underlyingPlay.worldId
        : null;
  mountedPlayWorldIdRef.current = storyId;
  return (
    <>
      {value && route && (
        <AppProvider value={value}>
          {route.name === "home" && <Home key={homeKey} />}
          {storyId && <div className="preserved-play" data-inactive={route.name !== "play" || undefined} inert={route.name !== "play" || undefined} aria-hidden={route.name !== "play" || undefined}><Play key={storyId} worldId={storyId} active={route.name === "play"} resumeRunId={route.name === "play" ? route.resumeRunId : undefined} /></div>}
          {(route.name === "setup" ||
            route.name === "newgame" ||
            route.name === "agent" ||
            route.name === "companion" ||
            route.name === "reader" ||
            route.name === "settings" ||
            route.name === "guide") && (
            <LazyBoundary
              resetKey={route.name}
              onDismiss={stack.length > 1 ? value.pop : undefined}
              fallback={
                <main
                  className="page app-lazy-fallback"
                  aria-busy="true"
                  style={{ background: "var(--paper, var(--bg))", minHeight: "100dvh" }}
                />
              }
            >
              {route.name === "setup" && <Setup first={route.first} profileId={route.profileId} />}
              {route.name === "newgame" && <NewGame resumeRunId={route.resumeRunId} resumeSeq={newGameResumeSeq} />}
              {route.name === "agent" && <AgentConversation key={`${route.worldId}:${route.lineId}`} route={route} />}
              {route.name === "companion" && <CompanionScreen {...route} />}
              {route.name === "reader" && <ReaderScreen key={`${route.bookId ?? ""}:${route.worldId ?? ""}:${route.lineId ?? ""}`} {...route} />}
              {route.name === "settings" && <Settings />}
              {route.name === "guide" && <Guide />}
            </LazyBoundary>
          )}
          {toastState && (
            <div className="toast-layer" data-toast-route={route.name} style={{ pointerEvents: "none" }}>
              <div
                className={`toast${toastState.leaving ? " leaving" : ""}`}
                role="status"
                style={toastState.leaving ? { pointerEvents: "none" } : undefined}
              >
                <span>{toastState.text}</span>
                {toastState.action && <button className="toast-action" onClick={() => { const run = toastState.action!.run; clearToast(); run(); }}>{toastState.action.label}</button>}
              </div>
            </div>
          )}
          {dialog && <Dialog key={dialog.id} request={dialog} onDone={() => setDialog(null)} />}
        </AppProvider>
      )}
      <BootSplash ready={!!value} />
    </>
  );
}
