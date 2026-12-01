// Offline dual-engine TTS audiobook controller for ReaderScreen (R36-T005).
// Supports:
// 1. Native Android TextToSpeech via `platform.system.ttsSpeak` / `ttsStop` + `lishi:tts-event`
// 2. Web / Desktop `window.speechSynthesis` (`SpeechSynthesisUtterance`, `zh-CN`)
// Gracefully detects headless / missing TTS engines without crashing or hanging.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Platform } from "../../../platform";

export type TtsRate = 0.75 | 1.0 | 1.25 | 1.5 | 2.0;
export type TtsSleepMode = "off" | 0 | 15 | 30 | 60 | "chapter";
export type TtsStatus = "idle" | "playing" | "paused" | "unavailable";

export const TTS_RATES: TtsRate[] = [0.75, 1.0, 1.25, 1.5, 2.0];
export const TTS_SLEEP_OPTIONS: [TtsSleepMode, string][] = [
  ["off", "不定时"],
  [15, "15 分钟"],
  [30, "30 分钟"],
  [60, "60 分钟"],
  ["chapter", "读完本章"],
];

const MISSING_TTS_MSG = "当前设备未安装系统语音朗读引擎";
const MAX_CONSECUTIVE_EMPTY_SECTIONS = 12;
export const TTS_MAX_CHUNK_CHARS = 1800;

export interface TtsParagraphInput {
  kind: string;
  text: string;
}

export function isSpeakableParagraph(p: TtsParagraphInput | undefined): boolean {
  if (!p || p.kind === "divider") return false;
  return /[\p{L}\p{N}]/u.test(p.text);
}

/**
 * Splits >1,800-char paragraphs at sentence/clause boundaries (falling back to surrogate-safe hard chunks)
 * so Android `TextToSpeech.getMaxSpeechInputLength()` (~4,000 chars) never truncates or skips long paragraphs (R43 G17).
 */
export function splitTtsParagraphChunks(rawText: string, maxChunkChars = TTS_MAX_CHUNK_CHARS): string[] {
  const text = rawText.trim();
  if (!text) return [];
  const limit = Math.max(64, Math.trunc(maxChunkChars));
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let pos = 0;
  const minBoundaryOffset = Math.floor(limit * 0.35);

  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos]!)) pos++;
    if (pos >= text.length) break;
    if (text.length - pos <= limit) {
      const tail = text.slice(pos).trim();
      if (tail && /[\p{L}\p{N}]/u.test(tail)) chunks.push(tail);
      break;
    }

    const slice = text.slice(pos, pos + limit);
    let cutLen = -1;

    for (const m of slice.matchAll(/[。！？!?；;\n][”’」』）》)\]]*/g)) {
      const end = m.index! + m[0].length;
      if (end >= minBoundaryOffset) cutLen = end;
    }
    if (cutLen < 0) {
      for (const m of slice.matchAll(/[，,、：:][”’」』）》)\]]*/g)) {
        const end = m.index! + m[0].length;
        if (end >= minBoundaryOffset) cutLen = end;
      }
    }
    if (cutLen < 0) {
      cutLen = limit;
      const lastCode = slice.charCodeAt(cutLen - 1);
      if (cutLen > 1 && lastCode >= 0xd800 && lastCode <= 0xdbff) {
        cutLen -= 1;
      }
    }

    const piece = text.slice(pos, pos + cutLen).trim();
    if (piece && /[\p{L}\p{N}]/u.test(piece)) {
      chunks.push(piece);
    }
    pos += cutLen;
  }

  return chunks.length > 0 ? chunks : [text.slice(0, limit)];
}

export function formatSleepRemaining(seconds: number | null): string {
  if (seconds == null || seconds <= 0) return "";
  const m = Math.floor(seconds / 60);
  const s = Math.max(0, seconds % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export interface TtsJumpTarget {
  nonce: number;
  sectionIndex: number;
  paragraphIndex: number;
}

export interface UseReaderTtsOptions {
  platform: Platform;
  paragraphs: TtsParagraphInput[];
  sectionIndex: number;
  sectionReady?: boolean;
  jumpTarget?: TtsJumpTarget | null;
  onParagraphFocus?: (paragraphIndex: number) => void;
  onSectionEnd?: () => void | boolean | Promise<void | boolean>;
  toast: (msg: string, action?: { label: string; run: () => void }) => void;
}

export interface ReaderTtsController {
  status: TtsStatus;
  speakingIndex: number | null;
  rate: TtsRate;
  sleepMode: TtsSleepMode;
  sleepRemainingSec: number | null;
  play: (fromIndex?: number) => void;
  playFrom: (fromIndex: number) => void;
  pause: () => void;
  resume: () => void;
  toggle: (fromIndex?: number) => void;
  stop: () => void;
  prevParagraph: () => void;
  nextParagraph: () => void;
  setRate: (next: TtsRate) => void;
  setSleepMode: (mode: TtsSleepMode) => void;
}

function hasWebSpeech(): boolean {
  return (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.speechSynthesis?.speak === "function" &&
    typeof SpeechSynthesisUtterance !== "undefined"
  );
}

function pickChineseVoice(synth: SpeechSynthesis): SpeechSynthesisVoice | null {
  const voices = synth.getVoices?.() ?? [];
  if (!voices.length) return null;
  return (
    voices.find((v) => /^zh[-_]?CN/i.test(v.lang)) ??
    voices.find((v) => /^zh/i.test(v.lang)) ??
    null
  );
}

function cancelAndUnpauseWebSpeech(synth: SpeechSynthesis): void {
  synth.cancel();
  if (typeof synth.resume === "function") {
    try {
      synth.resume();
    } catch {
      /* ignore browser resume quirks after cancel */
    }
  }
}

export function useReaderTts({
  platform,
  paragraphs,
  sectionIndex,
  sectionReady = true,
  jumpTarget = null,
  onParagraphFocus,
  onSectionEnd,
  toast,
}: UseReaderTtsOptions): ReaderTtsController {
  const [status, setStatus] = useState<TtsStatus>("idle");
  const [speakingIndex, setSpeakingIndex] = useState<number | null>(null);
  const [rate, setRateState] = useState<TtsRate>(1.0);
  const [sleepMode, setSleepModeState] = useState<TtsSleepMode>("off");
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(0);

  const statusRef = useRef<TtsStatus>("idle");
  statusRef.current = status;
  const indexRef = useRef<number | null>(null);
  indexRef.current = speakingIndex;
  const rateRef = useRef<TtsRate>(rate);
  rateRef.current = rate;
  const sleepModeRef = useRef<TtsSleepMode>(sleepMode);
  sleepModeRef.current = sleepMode;

  const paragraphsRef = useRef(paragraphs);
  paragraphsRef.current = paragraphs;
  const sectionIndexRef = useRef(sectionIndex);
  sectionIndexRef.current = sectionIndex;
  const sectionReadyRef = useRef(sectionReady);
  sectionReadyRef.current = sectionReady;
  const onFocusRef = useRef(onParagraphFocus);
  onFocusRef.current = onParagraphFocus;
  const onSectionEndRef = useRef(onSectionEnd);
  onSectionEndRef.current = onSectionEnd;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const seqRef = useRef(0);
  const activeUtteranceIdRef = useRef<string | null>(null);
  const activeChunksRef = useRef<string[]>([]);
  const activeChunkIdxRef = useRef(0);
  const webPausedUtteranceRef = useRef(false);
  const webGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sleepDeadlineRef = useRef<number | null>(null);
  const sleepIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const prevSectionRef = useRef(sectionIndex);
  const pendingSectionContinueRef = useRef(false);
  const awaitingAdvanceFromSectionRef = useRef<number | null>(null);
  const emptySectionStreakRef = useRef(0);
  const appliedJumpNonceRef = useRef<number | null>(jumpTarget?.nonce ?? null);
  const pendingJumpParaRef = useRef<{ sectionIndex: number; paragraphIndex: number } | null>(null);

  const clearSleepTimer = useCallback(() => {
    if (sleepIntervalRef.current) {
      clearInterval(sleepIntervalRef.current);
      sleepIntervalRef.current = null;
    }
    sleepDeadlineRef.current = null;
  }, []);

  const cancelEngines = useCallback(
    (opts?: { skipNativeStop?: boolean }) => {
      seqRef.current += 1;
      activeUtteranceIdRef.current = null;
      webPausedUtteranceRef.current = false;
      if (webGuardTimerRef.current) {
        clearTimeout(webGuardTimerRef.current);
        webGuardTimerRef.current = null;
      }
      if (!opts?.skipNativeStop) {
        void platform.system.ttsStop?.().catch(() => {});
      }
      if (hasWebSpeech()) {
        try {
          cancelAndUnpauseWebSpeech(window.speechSynthesis);
        } catch {
          /* ignore web speech cancel errors */
        }
      }
    },
    [platform.system],
  );

  const markUnavailable = useCallback(() => {
    cancelEngines();
    activeChunksRef.current = [];
    activeChunkIdxRef.current = 0;
    pendingSectionContinueRef.current = false;
    setStatus("unavailable");
    statusRef.current = "unavailable";
    setSpeakingIndex(null);
    indexRef.current = null;
    if (platform.name === "android" && typeof platform.system.openSystemSettings === "function") {
      toastRef.current(MISSING_TTS_MSG, {
        label: "去语音设置",
        run: () => {
          void platform.system.openSystemSettings("tts").catch(() => {});
        },
      });
    } else {
      toastRef.current(MISSING_TTS_MSG);
    }
  }, [cancelEngines, platform.name, platform.system]);

  const stop = useCallback(() => {
    cancelEngines();
    clearSleepTimer();
    activeChunksRef.current = [];
    activeChunkIdxRef.current = 0;
    pendingSectionContinueRef.current = false;
    awaitingAdvanceFromSectionRef.current = null;
    pendingJumpParaRef.current = null;
    emptySectionStreakRef.current = 0;
    sleepModeRef.current = "off";
    setSleepModeState("off");
    setSleepRemainingSec(0);
    setStatus("idle");
    statusRef.current = "idle";
    setSpeakingIndex(null);
    indexRef.current = null;
  }, [cancelEngines, clearSleepTimer]);

  const findSpeakable = useCallback((start: number, dir: 1 | -1): number | null => {
    const list = paragraphsRef.current;
    for (let i = start; i >= 0 && i < list.length; i += dir) {
      if (isSpeakableParagraph(list[i])) return i;
    }
    return null;
  }, []);

  const advanceNextSectionOrStop = useCallback(
    (opts?: { skipEmptySection?: boolean }) => {
      if (!opts?.skipEmptySection && sleepModeRef.current === "chapter") {
        stop();
        toastRef.current("已读完本章，定时朗读结束");
        return;
      }
      if (!onSectionEndRef.current) {
        stop();
        return;
      }
      if (emptySectionStreakRef.current > MAX_CONSECUTIVE_EMPTY_SECTIONS) {
        emptySectionStreakRef.current = 0;
        stop();
        toastRef.current("后续章节暂无可朗读正文");
        return;
      }
      cancelEngines();
      awaitingAdvanceFromSectionRef.current = sectionIndexRef.current;
      pendingSectionContinueRef.current = true;
      setStatus("playing");
      statusRef.current = "playing";
      setSpeakingIndex(null);
      indexRef.current = null;
      void Promise.resolve(onSectionEndRef.current())
        .then((res) => {
          if (res === false) {
            pendingSectionContinueRef.current = false;
            awaitingAdvanceFromSectionRef.current = null;
            stop();
          }
        })
        .catch(() => {
          pendingSectionContinueRef.current = false;
          awaitingAdvanceFromSectionRef.current = null;
          stop();
        });
    },
    [cancelEngines, stop],
  );

  const speakAtRef = useRef<(idx: number) => void>(() => {});
  const speakSubChunkRef = useRef<(idx: number, chunkIdx: number, focusParagraph: boolean) => void>(() => {});

  const handleParagraphFinished = useCallback(
    (finishedIdx: number) => {
      if (statusRef.current !== "playing") return;
      const nextIdx = findSpeakable(finishedIdx + 1, 1);
      if (nextIdx !== null) {
        speakAtRef.current(nextIdx);
        return;
      }
      // End of current chapter
      if (sleepModeRef.current === "chapter") {
        stop();
        toastRef.current("已读完本章，定时朗读结束");
        return;
      }
      advanceNextSectionOrStop();
    },
    [advanceNextSectionOrStop, findSpeakable, stop],
  );

  const handleChunkFinished = useCallback(
    (idx: number, finishedChunkIdx: number) => {
      if (statusRef.current !== "playing") return;
      if (indexRef.current === idx && finishedChunkIdx + 1 < activeChunksRef.current.length) {
        speakSubChunkRef.current(idx, finishedChunkIdx + 1, false);
        return;
      }
      activeChunksRef.current = [];
      activeChunkIdxRef.current = 0;
      handleParagraphFinished(idx);
    },
    [handleParagraphFinished],
  );

  const speakWithWeb = useCallback(
    async (idx: number, chunkIdx: number, text: string, seq: number) => {
      if (!hasWebSpeech()) {
        markUnavailable();
        return;
      }
      const synth = window.speechSynthesis;
      webPausedUtteranceRef.current = false;
      try {
        cancelAndUnpauseWebSpeech(synth);
      } catch {
        markUnavailable();
        return;
      }

      // Wait briefly if voices list is still warming up on first open
      let voices = synth.getVoices?.() ?? [];
      if (!voices.length && typeof synth.addEventListener === "function") {
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            synth.removeEventListener("voiceschanged", done);
            resolve();
          };
          synth.addEventListener("voiceschanged", done);
          setTimeout(done, 240);
        });
        if (seq !== seqRef.current || statusRef.current !== "playing") return;
        voices = synth.getVoices?.() ?? [];
      }

      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = "zh-CN";
      utter.rate = rateRef.current;
      const zhVoice = pickChineseVoice(synth);
      if (zhVoice) utter.voice = zhVoice;

      let startedOrEnded = false;
      utter.onstart = () => {
        startedOrEnded = true;
        if (webGuardTimerRef.current) {
          clearTimeout(webGuardTimerRef.current);
          webGuardTimerRef.current = null;
        }
      };
      utter.onend = () => {
        startedOrEnded = true;
        webPausedUtteranceRef.current = false;
        if (webGuardTimerRef.current) {
          clearTimeout(webGuardTimerRef.current);
          webGuardTimerRef.current = null;
        }
        if (seq !== seqRef.current) return;
        handleChunkFinished(idx, chunkIdx);
      };
      utter.onerror = (ev) => {
        startedOrEnded = true;
        webPausedUtteranceRef.current = false;
        if (webGuardTimerRef.current) {
          clearTimeout(webGuardTimerRef.current);
          webGuardTimerRef.current = null;
        }
        if (seq !== seqRef.current) return;
        const errCode = String((ev as SpeechSynthesisErrorEvent)?.error ?? "");
        if (errCode === "canceled" || errCode === "interrupted") return;
        markUnavailable();
      };

      try {
        if (synth.paused && typeof synth.resume === "function") {
          try {
            synth.resume();
          } catch {
            /* ignore */
          }
        }
        synth.speak(utter);
        if (synth.paused && typeof synth.resume === "function") {
          try {
            synth.resume();
          } catch {
            /* ignore */
          }
        }
      } catch {
        markUnavailable();
        return;
      }

      // Guard against stripped headless WebViews where zero voices exist and `speak()` hangs silently
      if (voices.length === 0) {
        webGuardTimerRef.current = setTimeout(() => {
          if (seq !== seqRef.current || startedOrEnded) return;
          if (!synth.speaking) {
            markUnavailable();
          }
        }, 1400);
      }
    },
    [handleChunkFinished, markUnavailable],
  );

  const speakSubChunk = useCallback(
    (targetIdx: number, chunkIdx: number, focusParagraph: boolean) => {
      const existingChunks =
        chunkIdx > 0 && indexRef.current === targetIdx && activeChunksRef.current.length > chunkIdx
          ? activeChunksRef.current
          : splitTtsParagraphChunks(paragraphsRef.current[targetIdx]?.text ?? "");
      if (!existingChunks.length) {
        activeChunksRef.current = [];
        activeChunkIdxRef.current = 0;
        if (onSectionEndRef.current) {
          emptySectionStreakRef.current += 1;
          advanceNextSectionOrStop({ skipEmptySection: true });
          return;
        }
        stop();
        return;
      }

      emptySectionStreakRef.current = 0;
      const safeChunkIdx = Math.max(0, Math.min(existingChunks.length - 1, chunkIdx));
      activeChunksRef.current = existingChunks;
      activeChunkIdxRef.current = safeChunkIdx;
      const chunkText = existingChunks[safeChunkIdx]!;

      const nativeTtsSpeak =
        platform.name === "android" && typeof platform.system.ttsSpeak === "function"
          ? platform.system.ttsSpeak.bind(platform.system)
          : null;
      cancelEngines({ skipNativeStop: nativeTtsSpeak !== null });
      const seq = ++seqRef.current;
      setStatus("playing");
      statusRef.current = "playing";
      setSpeakingIndex(targetIdx);
      indexRef.current = targetIdx;
      if (focusParagraph) {
        onFocusRef.current?.(targetIdx);
      }

      if (nativeTtsSpeak) {
        const utteranceId =
          existingChunks.length > 1
            ? `tts-${seq}-${targetIdx}-${safeChunkIdx}`
            : `tts-${seq}-${targetIdx}`;
        activeUtteranceIdRef.current = utteranceId;
        void nativeTtsSpeak({ utteranceId, text: chunkText, rate: rateRef.current })
          .then((ok) => {
            if (seq !== seqRef.current) return;
            if (!ok) {
              activeUtteranceIdRef.current = null;
              markUnavailable();
            }
          })
          .catch(() => {
            if (seq !== seqRef.current) return;
            activeUtteranceIdRef.current = null;
            markUnavailable();
          });
        return;
      }

      void speakWithWeb(targetIdx, safeChunkIdx, chunkText, seq);
    },
    [
      advanceNextSectionOrStop,
      cancelEngines,
      markUnavailable,
      platform.name,
      platform.system,
      speakWithWeb,
      stop,
    ],
  );

  speakSubChunkRef.current = speakSubChunk;

  const speakAt = useCallback(
    (rawIdx: number) => {
      const clampedStart = Math.max(0, Math.trunc(rawIdx));
      const targetIdx = findSpeakable(clampedStart, 1);
      if (targetIdx === null && clampedStart > 0) {
        // If user jumped to a trailing divider paragraph, try advancing to next chapter
        // rather than yanking back to paragraph 0.
        if (onSectionEndRef.current && sleepModeRef.current !== "chapter") {
          emptySectionStreakRef.current += 1;
          advanceNextSectionOrStop();
          return;
        }
        stop();
        return;
      }
      if (targetIdx === null) {
        // Entire chapter has zero speakable paragraphs (empty or pure ornament dividers):
        // automatically skip ahead to the next chapter up to MAX_CONSECUTIVE_EMPTY_SECTIONS.
        if (onSectionEndRef.current) {
          emptySectionStreakRef.current += 1;
          advanceNextSectionOrStop({ skipEmptySection: true });
          return;
        }
        stop();
        return;
      }
      activeChunksRef.current = [];
      activeChunkIdxRef.current = 0;
      speakSubChunk(targetIdx, 0, true);
    },
    [advanceNextSectionOrStop, findSpeakable, speakSubChunk, stop],
  );

  speakAtRef.current = speakAt;

  // Listen for Android native `lishi:tts-event` callbacks
  useEffect(() => {
    const onNativeTts = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          utteranceId?: string;
          state?: "done" | "error" | "interrupted" | "stopped";
        }>
      ).detail;
      if (!detail?.utteranceId || detail.utteranceId !== activeUtteranceIdRef.current) return;
      activeUtteranceIdRef.current = null;
      const curIdx = indexRef.current ?? 0;
      if (detail.state === "done") {
        handleChunkFinished(curIdx, activeChunkIdxRef.current);
      } else if (detail.state === "interrupted" || detail.state === "stopped") {
        if (statusRef.current === "playing") {
          pendingSectionContinueRef.current = false;
          statusRef.current = "paused";
          setStatus("paused");
        }
      } else {
        const chunkIdx = activeChunkIdxRef.current;
        const text =
          activeChunksRef.current[chunkIdx] ?? paragraphsRef.current[curIdx]?.text?.trim() ?? "";
        if (text && hasWebSpeech()) {
          void speakWithWeb(curIdx, chunkIdx, text, seqRef.current);
        } else {
          markUnavailable();
        }
      }
    };
    window.addEventListener("lishi:tts-event", onNativeTts);
    return () => window.removeEventListener("lishi:tts-event", onNativeTts);
  }, [handleChunkFinished, markUnavailable, speakWithWeb]);

  // Unified section-transition & external-jump effect so simultaneous `(sectionIndex, jumpTarget)`
  // updates in a single React commit never overwrite `jumpTarget.paragraphIndex` back to `0`.
  useEffect(() => {
    const hasNewJump = Boolean(jumpTarget && jumpTarget.nonce !== appliedJumpNonceRef.current);
    if (hasNewJump && jumpTarget) {
      appliedJumpNonceRef.current = jumpTarget.nonce;
      pendingJumpParaRef.current = {
        sectionIndex: jumpTarget.sectionIndex,
        paragraphIndex: Math.max(0, Math.trunc(jumpTarget.paragraphIndex)),
      };
      if (statusRef.current === "playing") {
        pendingSectionContinueRef.current = false;
      }
    }

    const sectionChanged = prevSectionRef.current !== sectionIndex;
    if (sectionChanged) {
      prevSectionRef.current = sectionIndex;
      awaitingAdvanceFromSectionRef.current = null;
      const explicitPara =
        pendingJumpParaRef.current?.sectionIndex === sectionIndex
          ? pendingJumpParaRef.current.paragraphIndex
          : 0;
      if (pendingSectionContinueRef.current || statusRef.current === "playing") {
        cancelEngines();
        if (sectionReady) {
          pendingSectionContinueRef.current = false;
          pendingJumpParaRef.current = null;
          speakAt(explicitPara);
        } else {
          setStatus("playing");
          statusRef.current = "playing";
          setSpeakingIndex(null);
          indexRef.current = null;
          pendingSectionContinueRef.current = true;
        }
      } else if (statusRef.current === "paused") {
        cancelEngines();
        activeChunksRef.current = [];
        activeChunkIdxRef.current = 0;
        if (pendingJumpParaRef.current?.sectionIndex === sectionIndex) {
          pendingJumpParaRef.current = null;
        }
        setSpeakingIndex(explicitPara);
        indexRef.current = explicitPara;
      }
      return;
    }

    // Same-section explicit jump while playing or paused
    if (hasNewJump && pendingJumpParaRef.current?.sectionIndex === sectionIndex) {
      const targetPara = pendingJumpParaRef.current.paragraphIndex;
      if (statusRef.current === "playing") {
        if (sectionReady && paragraphs.length > 0) {
          pendingJumpParaRef.current = null;
          speakAt(targetPara);
        } else {
          pendingSectionContinueRef.current = true;
        }
      } else if (statusRef.current === "paused") {
        cancelEngines();
        activeChunksRef.current = [];
        activeChunkIdxRef.current = 0;
        pendingJumpParaRef.current = null;
        setSpeakingIndex(targetPara);
        indexRef.current = targetPara;
      }
      return;
    }

    // Async section content finished loading while waiting to continue
    if (
      pendingSectionContinueRef.current &&
      awaitingAdvanceFromSectionRef.current !== sectionIndex &&
      statusRef.current === "playing" &&
      sectionReady
    ) {
      const explicitPara =
        pendingJumpParaRef.current?.sectionIndex === sectionIndex
          ? pendingJumpParaRef.current.paragraphIndex
          : 0;
      pendingSectionContinueRef.current = false;
      pendingJumpParaRef.current = null;
      speakAt(explicitPara);
    }
  }, [cancelEngines, jumpTarget, paragraphs, sectionIndex, sectionReady, speakAt]);

  // Sleep countdown timer (15 / 30 / 60 minutes)
  useEffect(() => {
    clearSleepTimer();
    if (typeof sleepMode !== "number" || sleepMode <= 0) {
      setSleepRemainingSec(0);
      return;
    }
    const deadline = Date.now() + sleepMode * 60_000;
    sleepDeadlineRef.current = deadline;
    setSleepRemainingSec(sleepMode * 60);

    const timer = setInterval(() => {
      if (!sleepDeadlineRef.current) return;
      const left = Math.max(0, Math.ceil((sleepDeadlineRef.current - Date.now()) / 1000));
      setSleepRemainingSec(left);
      if (left <= 0) {
        stop();
        toastRef.current("定时时间到，已停止朗读");
      }
    }, 1000);
    sleepIntervalRef.current = timer;
    return () => {
      if (sleepIntervalRef.current === timer) {
        sleepIntervalRef.current = null;
      }
      clearInterval(timer);
    };
  }, [clearSleepTimer, sleepMode, stop]);

  // Cleanly stop all TTS playback & timers on unmount
  useEffect(
    () => () => {
      clearSleepTimer();
      cancelEngines();
    },
    [cancelEngines, clearSleepTimer],
  );

  const play = useCallback(
    (fromIndex?: number) => {
      if (fromIndex !== undefined) {
        const cleanIdx = Math.max(0, Math.trunc(fromIndex));
        pendingJumpParaRef.current = { sectionIndex, paragraphIndex: cleanIdx };
        if (!sectionReadyRef.current) {
          setStatus("playing");
          statusRef.current = "playing";
          pendingSectionContinueRef.current = true;
          return;
        }
        pendingJumpParaRef.current = null;
        speakAt(cleanIdx);
        return;
      }
      const start = indexRef.current ?? 0;
      speakAt(start);
    },
    [sectionIndex, speakAt],
  );

  const pause = useCallback(() => {
    pendingSectionContinueRef.current = false;
    if (statusRef.current !== "playing") return;
    if (platform.name !== "android" && hasWebSpeech() && window.speechSynthesis.speaking) {
      try {
        window.speechSynthesis.pause();
        webPausedUtteranceRef.current = true;
        setStatus("paused");
        statusRef.current = "paused";
        return;
      } catch {
        webPausedUtteranceRef.current = false;
        /* fallback to cancel-and-remember-index below */
      }
    }
    cancelEngines();
    setStatus("paused");
    statusRef.current = "paused";
  }, [cancelEngines, platform.name]);

  const resume = useCallback(() => {
    if (statusRef.current !== "paused") {
      play();
      return;
    }
    if (
      platform.name !== "android" &&
      hasWebSpeech() &&
      webPausedUtteranceRef.current &&
      window.speechSynthesis.paused &&
      window.speechSynthesis.speaking
    ) {
      try {
        webPausedUtteranceRef.current = false;
        window.speechSynthesis.resume();
        setStatus("playing");
        statusRef.current = "playing";
        return;
      } catch {
        /* fallback to re-speaking current paragraph */
      }
    }
    webPausedUtteranceRef.current = false;
    const curIdx = indexRef.current ?? 0;
    if (activeChunksRef.current.length > 1 && activeChunkIdxRef.current > 0) {
      speakSubChunk(curIdx, activeChunkIdxRef.current, false);
      return;
    }
    speakAt(curIdx);
  }, [platform.name, play, speakAt, speakSubChunk]);

  const toggle = useCallback(
    (fromIndex?: number) => {
      if (statusRef.current === "playing") {
        pause();
      } else if (statusRef.current === "paused") {
        resume();
      } else {
        play(fromIndex);
      }
    },
    [pause, play, resume],
  );

  const prevParagraph = useCallback(() => {
    const cur = indexRef.current ?? 0;
    const prev = findSpeakable(cur - 1, -1) ?? findSpeakable(0, 1);
    if (prev !== null) speakAt(prev);
  }, [findSpeakable, speakAt]);

  const nextParagraph = useCallback(() => {
    const cur = indexRef.current ?? -1;
    const next = findSpeakable(cur + 1, 1);
    if (next !== null) {
      speakAt(next);
    } else {
      void advanceNextSectionOrStop();
    }
  }, [advanceNextSectionOrStop, findSpeakable, speakAt]);

  const setRate = useCallback(
    (next: TtsRate) => {
      setRateState(next);
      rateRef.current = next;
      if (statusRef.current === "playing") {
        const curIdx = indexRef.current ?? 0;
        if (activeChunksRef.current.length > 1 && activeChunkIdxRef.current > 0) {
          speakSubChunk(curIdx, activeChunkIdxRef.current, false);
        } else {
          speakAt(curIdx);
        }
      } else if (statusRef.current === "paused" && hasWebSpeech()) {
        // Cancel & unpause web utterance so resume re-speaks cleanly with the new rate
        webPausedUtteranceRef.current = false;
        try {
          cancelAndUnpauseWebSpeech(window.speechSynthesis);
        } catch {
          /* ignore */
        }
      }
    },
    [speakAt, speakSubChunk],
  );

  const setSleepMode = useCallback((mode: TtsSleepMode) => {
    setSleepModeState(mode);
  }, []);

  return {
    status,
    speakingIndex,
    rate,
    sleepMode,
    sleepRemainingSec,
    play,
    playFrom: play,
    pause,
    resume,
    toggle,
    stop,
    prevParagraph,
    nextParagraph,
    setRate,
    setSleepMode,
  };
}
