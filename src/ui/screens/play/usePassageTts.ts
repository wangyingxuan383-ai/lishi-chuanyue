// Single-passage TTS reader for Play screen ("听这一段", R44 D5):
// Reuses `splitTtsParagraphChunks` from ReaderScreen's TTS engine to support both
// Android native `platform.system.ttsSpeak` and desktop/web `window.speechSynthesis`,
// automatically stopping when Play becomes inactive or unmounts.
import { useCallback, useEffect, useRef, useState } from "react";
import { parseNovelProseBlocks } from "../../../engine/text/proseClean";
import type { StoryNode } from "../../../engine/types";
import type { Platform } from "../../../platform";
import type { ToastAction } from "../../app/context";
import { splitTtsParagraphChunks } from "../reader/readerTts";

const MISSING_TTS_MSG = "当前设备未安装系统语音朗读引擎";

function isTtsSpeakOk(res: unknown): boolean {
  if (typeof res === "object" && res !== null && "ok" in res) {
    return Boolean((res as { ok?: unknown }).ok);
  }
  return Boolean(res);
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

export function extractPassageSpeechChunks(narrative: string): string[] {
  const blocks = parseNovelProseBlocks(narrative);
  const chunks: string[] = [];
  for (const b of blocks) {
    if (b.kind === "divider") continue;
    for (const c of splitTtsParagraphChunks(b.text)) {
      if (c.trim()) chunks.push(c.trim());
    }
  }
  return chunks;
}

export function usePassageTts(
  platform: Platform,
  active: boolean,
  toast: (msg: string, action?: ToastAction) => void,
) {
  const [speakingNodeId, setSpeakingNodeId] = useState<string | null>(null);
  const seqRef = useRef(0);
  const sessionIdRef = useRef<string | null>(null);
  if (sessionIdRef.current === null) sessionIdRef.current = crypto.randomUUID();
  const ownsSpeechRef = useRef(false);
  const utteranceIdRef = useRef<string | null>(null);
  const paragraphsRef = useRef<string[]>([]);
  const nextChunkRef = useRef<(() => void) | null>(null);
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const toastUnavailable = useCallback(() => {
    if (platform.name === "android" && typeof platform.system.openSystemSettings === "function") {
      toastRef.current(MISSING_TTS_MSG, {
        label: "去语音设置",
        run: () => {
          void platform.system.openSystemSettings("tts").catch(() => {});
        },
      });
    } else {
      toastRef.current("当前设备暂不支持语音朗读");
    }
  }, [platform.name, platform.system]);

  const stopSpeak = useCallback(
    (silent = true) => {
      const owned = ownsSpeechRef.current;
      ownsSpeechRef.current = false;
      seqRef.current += 1;
      utteranceIdRef.current = null;
      paragraphsRef.current = [];
      nextChunkRef.current = null;
      setSpeakingNodeId(null);
      if (owned) void platform.system.ttsStop?.().catch(() => {});
      if (owned && hasWebSpeech()) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          /* ignore */
        }
      }
      if (!silent) {
        toastRef.current("已停止朗读");
      }
    },
    [platform.system],
  );

  // Listen for Android native TTS chunk completion / errors / interruptions
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onNativeEvent = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          utteranceId?: string;
          state?: "done" | "error" | "interrupted" | "stopped";
          type?: string;
        }>
      ).detail;
      if (!detail?.utteranceId || detail.utteranceId !== utteranceIdRef.current) return;
      const state = detail.state ?? detail.type;
      if (state === "done") {
        nextChunkRef.current?.();
      } else if (state === "error") {
        stopSpeak(true);
        toastUnavailable();
      } else if (state === "interrupted" || state === "stopped") {
        ownsSpeechRef.current = false;
        seqRef.current += 1;
        utteranceIdRef.current = null;
        paragraphsRef.current = [];
        nextChunkRef.current = null;
        setSpeakingNodeId(null);
      }
    };
    window.addEventListener("lishi:tts-event", onNativeEvent);
    return () => window.removeEventListener("lishi:tts-event", onNativeEvent);
  }, [stopSpeak, toastUnavailable]);

  // Stop automatically when leaving Play (`!active`) or unmounting
  useEffect(() => {
    if (!active) {
      stopSpeak(true);
    }
  }, [active, stopSpeak]);

  useEffect(() => () => stopSpeak(true), [stopSpeak]);

  const toggleSpeak = useCallback(
    (node: StoryNode) => {
      if (!active) return;
      if (speakingNodeId === node.id) {
        stopSpeak(false);
        return;
      }
      const chunks = extractPassageSpeechChunks(node.narrative);
      if (chunks.length === 0) {
        toastRef.current("这一段没有可朗读的正文");
        return;
      }

      stopSpeak(true);
      const runSeq = ++seqRef.current;
      ownsSpeechRef.current = true;
      paragraphsRef.current = chunks;
      setSpeakingNodeId(node.id);

      const playChunk = (idx: number) => {
        if (seqRef.current !== runSeq) return;
        if (idx >= chunks.length) {
          ownsSpeechRef.current = false;
          utteranceIdRef.current = null;
          paragraphsRef.current = [];
          nextChunkRef.current = null;
          setSpeakingNodeId(null);
          return;
        }
        const text = chunks[idx]!;
        const uttId = `play-tts-${sessionIdRef.current}-${runSeq}-${idx}`;
        utteranceIdRef.current = uttId;
        nextChunkRef.current = () => playChunk(idx + 1);

        const speakViaWeb = () => {
          if (seqRef.current !== runSeq) return;
          if (!hasWebSpeech()) {
            stopSpeak(true);
            toastUnavailable();
            return;
          }
          try {
            const synth = window.speechSynthesis;
            synth.cancel();
            const utt = new SpeechSynthesisUtterance(text);
            utt.lang = "zh-CN";
            utt.rate = 1.0;
            const voice = pickChineseVoice(synth);
            if (voice) utt.voice = voice;
            utt.onend = () => {
              if (seqRef.current !== runSeq) return;
              playChunk(idx + 1);
            };
            utt.onerror = () => {
              if (seqRef.current !== runSeq) return;
              stopSpeak(true);
            };
            synth.speak(utt);
          } catch {
            stopSpeak(true);
            toastUnavailable();
          }
        };

        if (platform.name === "android" && typeof platform.system.ttsSpeak === "function") {
          void platform.system
            .ttsSpeak({ utteranceId: uttId, text, rate: 1.0 })
            .then((res) => {
              if (seqRef.current !== runSeq) return;
              if (!isTtsSpeakOk(res)) {
                utteranceIdRef.current = null;
                stopSpeak(true);
                toastUnavailable();
              }
            })
            .catch(() => {
              if (seqRef.current !== runSeq) return;
              utteranceIdRef.current = null;
              stopSpeak(true);
              toastUnavailable();
            });
        } else if (typeof platform.system.ttsSpeak === "function" && !hasWebSpeech()) {
          void platform.system
            .ttsSpeak({ utteranceId: uttId, text, rate: 1.0 })
            .then((res) => {
              if (seqRef.current !== runSeq) return;
              if (!isTtsSpeakOk(res)) {
                utteranceIdRef.current = null;
                stopSpeak(true);
                toastUnavailable();
              }
            })
            .catch(() => {
              if (seqRef.current !== runSeq) return;
              utteranceIdRef.current = null;
              stopSpeak(true);
              toastUnavailable();
            });
        } else {
          utteranceIdRef.current = null;
          speakViaWeb();
        }
      };

      playChunk(0);
    },
    [active, platform.name, platform.system, speakingNodeId, stopSpeak, toastUnavailable],
  );

  return {
    speakingNodeId,
    toggleSpeak,
    stopSpeak,
  };
}
