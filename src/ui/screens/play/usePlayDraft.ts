// What the player is about to send, kept per story (R28): the words in the box,
// the 幕后要求 and the way of writing survive leaving the story or closing the
// app; sending clears them.
// R44 C2: Exported callbacks are stabilized with `useCallback` so memoized
// `Composer` and `NextChoices` do not invalidate on unrelated renders.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Game } from "../../../engine/game";
import type { Restore } from "./useGeneration";
import { MODES, WATCH_MODES } from "./constants";

export function usePlayDraft(game: Game, worldId: string, ready: boolean, watch: boolean) {
  const [input, setInputState] = useState("");
  const [note, setNoteState] = useState("");
  const [noteOpen, setNoteOpen] = useState(false);
  const [modeIndex, setModeIndex] = useState(0);
  const inputRef = useRef("");
  const noteRef = useRef("");
  const noteOpenRef = useRef(false);
  const watchRef = useRef(watch);
  inputRef.current = input;
  noteRef.current = note;
  noteOpenRef.current = noteOpen;
  watchRef.current = watch;

  const setInput: typeof setInputState = useCallback((next) => {
    const resolved = typeof next === "function" ? next(inputRef.current) : next;
    inputRef.current = resolved;
    setInputState(resolved);
  }, []);

  const setNote: typeof setNoteState = useCallback((next) => {
    const resolved = typeof next === "function" ? next(noteRef.current) : next;
    noteRef.current = resolved;
    setNoteState(resolved);
  }, []);

  const modeList = watch ? WATCH_MODES : MODES;
  const currentMode = modeList[modeIndex] ?? modeList[0];
  const currentModeRef = useRef(currentMode);
  currentModeRef.current = currentMode;

  const loaded = useRef(false);
  const touched = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pendingWriteRef = useRef(false);

  const buildDraftPayload = useCallback((rawInput: string, rawNote: string, isNoteOpen: boolean, modeName: string, isWatch: boolean) => {
    const list = isWatch ? WATCH_MODES : MODES;
    const text = rawInput.trim() ? rawInput : "";
    const kept = isNoteOpen && rawNote.trim() ? rawNote : "";
    return text || kept || modeName !== list[0].mode ? { text, note: kept, mode: modeName } : null;
  }, []);

  const latestRef = useRef<{ worldId: string; value: { text: string; note: string; mode: string } | null }>({
    worldId,
    value: null,
  });
  latestRef.current = {
    worldId,
    value: buildDraftPayload(input, note, noteOpen, currentMode.mode, watch),
  };

  // Switching who plays the protagonist starts again from the first way of writing.
  useEffect(() => { if (loaded.current) setModeIndex(0); }, [watch]);
  useEffect(() => {
    loaded.current = false;
    touched.current = false;
    pendingWriteRef.current = false;
  }, [worldId]);
  useEffect(() => {
    if (!ready || loaded.current) return;
    let live = true;
    void game.repo.getSetting<{ text?: string; note?: string; mode?: string } | null>(`draft:${worldId}`, null).then((saved) => {
      if (!live) return;
      loaded.current = true;
      if (!saved) return;
      if (saved.text) setInput((current) => current || saved.text!);
      if (saved.note && !touched.current) { setNote((current) => current || saved.note!); setNoteOpen(true); }
      const list = watchRef.current ? WATCH_MODES : MODES;
      const index = list.findIndex((m) => m.mode === saved.mode);
      if (index > 0 && !touched.current) setModeIndex(index);
    }).catch(() => { if (live) loaded.current = true; });
    return () => { live = false; };
  }, [ready, worldId, game.repo, setInput, setNote]);
  useEffect(() => {
    if (!loaded.current) return;
    clearTimeout(timer.current);
    pendingWriteRef.current = true;
    timer.current = setTimeout(() => {
      pendingWriteRef.current = false;
      timer.current = undefined;
      const { worldId: id, value } = latestRef.current;
      void game.repo.setSetting(`draft:${id}`, value).catch(() => {});
    }, 500);
    return () => clearTimeout(timer.current);
  }, [input, note, noteOpen, currentMode.mode, worldId, game.repo]);
  // Flush any pending debounced draft write synchronously when Play unmounts or switches worldId.
  useEffect(() => {
    return () => {
      if (timer.current !== undefined) {
        clearTimeout(timer.current);
        timer.current = undefined;
      }
      if (loaded.current && pendingWriteRef.current) {
        pendingWriteRef.current = false;
        const { worldId: id, value } = latestRef.current;
        void game.repo.setSetting(`draft:${id}`, value).catch(() => {});
      }
    };
  }, [game, worldId]);

  const selectMode = useCallback((mode: string) => {
    touched.current = true;
    const list = watchRef.current ? WATCH_MODES : MODES;
    setModeIndex(Math.max(0, list.findIndex((m) => m.mode === mode)));
  }, []);

  /** After sending: the box and the note are emptied; 写 and 幕后 are one-off ways of writing. */
  const clearAfterSend = useCallback((mode: string, keepInput = false) => {
    touched.current = true;
    if (timer.current !== undefined) {
      clearTimeout(timer.current);
      timer.current = undefined;
    }
    pendingWriteRef.current = false;
    setNote("");
    setNoteOpen(false);
    const isWatch = watchRef.current;
    const list = isWatch ? WATCH_MODES : MODES;
    const resetMode = mode === "write" || (mode === "direct" && !isWatch);
    const nextMode = resetMode ? list[0].mode : currentModeRef.current.mode;
    if (resetMode) setModeIndex(0);
    const nextValue = keepInput ? buildDraftPayload(inputRef.current, "", false, nextMode, isWatch) : null;
    latestRef.current = { worldId, value: nextValue };
    void game.repo.setSetting(`draft:${worldId}`, nextValue).catch(() => {});
  }, [buildDraftPayload, game.repo, setNote, worldId]);

  /** Clears only `input` while keeping any open `directorNote` (`note` + `noteOpen`) and mode intact. */
  const clearInputOnly = useCallback(() => {
    touched.current = true;
    if (timer.current !== undefined) {
      clearTimeout(timer.current);
      timer.current = undefined;
    }
    pendingWriteRef.current = false;
    setInput("");
    const nextValue = buildDraftPayload("", noteRef.current, noteOpenRef.current, currentModeRef.current.mode, watchRef.current);
    latestRef.current = { worldId, value: nextValue };
    void game.repo.setSetting(`draft:${worldId}`, nextValue).catch(() => {});
  }, [buildDraftPayload, game.repo, setInput, worldId]);

  /** A failed action comes back to the box, with its way of writing and note. */
  const restore = useCallback((r: Restore, force = false) => {
    touched.current = true;
    if (r.text.trim() || force) setInput((current) => (!force && current.trim() ? current : r.text));
    if (r.mode !== "continue" && r.mode !== "skip") selectMode(r.mode);
    if (r.note.trim()) { setNote((current) => (!force && current.trim() ? current : r.note)); setNoteOpen(true); }
  }, [selectMode, setInput, setNote]);

  /** Clears an auto-restored draft right before NoticeCard retries that exact saved run, preventing duplicates. */
  const clearIfMatches = useCallback((r: Restore) => {
    if (r.text.trim() && inputRef.current.trim() === r.text.trim()) {
      setInput("");
    }
    if (r.note.trim() && noteRef.current.trim() === r.note.trim()) {
      setNote("");
      setNoteOpen(false);
    }
  }, [setInput, setNote]);

  /** The 幕后要求 that goes with the next passage (typed action or tapped choice alike). */
  const directorNote = useCallback(
    () => (!watchRef.current && noteOpenRef.current && noteRef.current.trim() ? noteRef.current.trim() : null),
    [],
  );

  return { input, setInput, note, setNote, noteOpen, setNoteOpen, modeIndex, setModeIndex, modeList, currentMode, selectMode, clearAfterSend, clearInputOnly, restore, clearIfMatches, directorNote };
}
