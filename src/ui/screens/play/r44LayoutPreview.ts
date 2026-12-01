// R44 layout/tools preview flags (Plan §5–§6: A2, A3, A4, E2, A9 screenshot-gated)
// and E1 compact topbar date/shichen formatter.
import { useEffect, useState } from "react";

export type ToolsPreviewVariant = "a" | "b" | null;

export interface R44PreviewConfig {
  /** Enables A2 (compact 4-tile MoreMenu), A3 (compact mode popover + topbar companion), and A4 (hide topbar 标). */
  layoutPreview: boolean;
  /** Enables E2 turn-tools visual weight variants: "a" (甲 lighter text) or "b" (乙 corner button). */
  toolsVariant: ToolsPreviewVariant;
  /** Enables A9 simplified passage long-press labels ("让 AI 改" / "自己改"). */
  passageMenuPreview: boolean;
}

declare global {
  interface Window {
    __r44Preview?: Partial<{
      layout: boolean;
      tools: ToolsPreviewVariant;
      passageMenu: boolean;
    }>;
    __setR44Preview?: (patch: Partial<{ layout: boolean; tools: ToolsPreviewVariant; passageMenu: boolean }>) => void;
  }
}

const PREVIEW_EVENT = "lishi:r44-preview";

function parseBoolParam(val: string | null | undefined): boolean | undefined {
  if (val == null || val === "") return undefined;
  const v = val.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  return undefined;
}

function parseToolsParam(val: string | null | undefined): ToolsPreviewVariant | undefined {
  if (val == null || val === "") return undefined;
  const v = val.trim().toLowerCase();
  if (v === "a" || v === "甲" || v === "1") return "a";
  if (v === "b" || v === "乙" || v === "2") return "b";
  if (v === "0" || v === "none" || v === "off" || v === "default") return null;
  return undefined;
}

function readSearchParams(): URLSearchParams | null {
  if (typeof window === "undefined") return null;
  try {
    const search = window.location?.search ?? "";
    if (search && search.length > 1) return new URLSearchParams(search);
    const hash = window.location?.hash ?? "";
    const qIndex = hash.indexOf("?");
    if (qIndex >= 0) return new URLSearchParams(hash.slice(qIndex + 1));
  } catch {
    /* ignore malformed URLs in test environments */
  }
  return null;
}

function safeLocalGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

export function readR44LayoutPreview(): R44PreviewConfig {
  let layoutPreview = true;
  let toolsVariant: ToolsPreviewVariant = "a";
  let passageMenuPreview = true;

  // 1. localStorage baseline
  const rawJson = safeLocalGet("r44Preview");
  if (rawJson) {
    const directBool = parseBoolParam(rawJson);
    if (directBool !== undefined) {
      layoutPreview = directBool;
    } else {
      try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        if (typeof parsed.layout === "boolean") layoutPreview = parsed.layout;
        if (parsed.tools === "a" || parsed.tools === "b" || parsed.tools === null) toolsVariant = parsed.tools;
        if (typeof parsed.passageMenu === "boolean") passageMenuPreview = parsed.passageMenu;
      } catch {
        /* ignore invalid JSON */
      }
    }
  }
  const lsLayout = parseBoolParam(safeLocalGet("r44Layout"));
  if (lsLayout !== undefined) layoutPreview = lsLayout;
  const lsTools = parseToolsParam(safeLocalGet("r44Tools"));
  if (lsTools !== undefined) toolsVariant = lsTools;
  const lsMenu = parseBoolParam(safeLocalGet("r44PassageMenu"));
  if (lsMenu !== undefined) passageMenuPreview = lsMenu;

  // 2. URL query params override localStorage
  const params = readSearchParams();
  if (params) {
    const qLayout = parseBoolParam(params.get("r44Layout") ?? params.get("r44Preview"));
    if (qLayout !== undefined) layoutPreview = qLayout;
    const qTools = parseToolsParam(params.get("r44Tools"));
    if (qTools !== undefined) toolsVariant = qTools;
    const qMenu = parseBoolParam(params.get("r44PassageMenu") ?? params.get("r44A9"));
    if (qMenu !== undefined) passageMenuPreview = qMenu;
  }

  // 3. In-memory window.__r44Preview override (handy for live screenshot scripts & tests)
  if (typeof window !== "undefined" && window.__r44Preview) {
    const w = window.__r44Preview;
    if (typeof w.layout === "boolean") layoutPreview = w.layout;
    if (w.tools !== undefined) toolsVariant = w.tools;
    if (typeof w.passageMenu === "boolean") passageMenuPreview = w.passageMenu;
  }

  return { layoutPreview, toolsVariant, passageMenuPreview };
}

export function setR44LayoutPreview(patch: Partial<{ layout: boolean; tools: ToolsPreviewVariant; passageMenu: boolean }>): void {
  if (typeof window === "undefined") return;
  window.__r44Preview = { ...(window.__r44Preview ?? {}), ...patch };
  window.dispatchEvent(new Event(PREVIEW_EVENT));
}

export function useR44LayoutPreview(): R44PreviewConfig {
  const [config, setConfig] = useState<R44PreviewConfig>(() => readR44LayoutPreview());
  useEffect(() => {
    if (typeof window === "undefined") return;
    window.__setR44Preview = setR44LayoutPreview;
    const sync = () => {
      const next = readR44LayoutPreview();
      setConfig((prev) =>
        prev.layoutPreview === next.layoutPreview &&
        prev.toolsVariant === next.toolsVariant &&
        prev.passageMenuPreview === next.passageMenuPreview
          ? prev
          : next,
      );
    };
    sync();
    window.addEventListener(PREVIEW_EVENT, sync);
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(PREVIEW_EVENT, sync);
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return config;
}

/**
 * E1: Formats `now.text` ("天宝七载 冬月十七 · 辰时", "第 3 天 · 08:00", "中平元年秋 · 第 3 日 · 酉时")
 * into compact `{ datePart, timePart, full }` so the topbar shows "天宝七载冬月十七 辰时"
 * and clips the date part first on narrow 360px screens while keeping `时辰` visible.
 */
export function formatCompactTopbarTime(nowText: string): { datePart: string; timePart: string; full: string } {
  const trimmed = nowText.trim();
  if (!trimmed) return { datePart: "", timePart: "", full: "" };
  const parts = trimmed.split(/\s*·\s*/).filter(Boolean);
  if (parts.length < 2) {
    return { datePart: trimmed, timePart: "", full: trimmed };
  }
  const timePart = parts[parts.length - 1]!;
  const rawDate = parts.slice(0, -1).join("·");
  // Remove spaces between CJK/digits in Chinese dates ("天宝七载 冬月十七" -> "天宝七载冬月十七", "第 3 天" -> "第3天")
  const datePart = rawDate
    .replace(/([\u4e00-\u9fff])\s+(\d+)\s*([\u4e00-\u9fff])/g, "$1$2$3")
    .replace(/([\u4e00-\u9fff\d])\s+([\u4e00-\u9fff])/g, "$1$2")
    .trim();
  const full = timePart ? `${datePart} ${timePart}` : datePart;
  return { datePart, timePart, full };
}
