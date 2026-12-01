import type { RefObject } from "react";
import type { Cursor } from "../../../engine/tree";
import { useBack, type AppValue } from "../../app/context";
import { Icon } from "../../components/Icon";
import { Sheet } from "../../components/Sheet";
import { MODE_NOTES, WATCH_NOTES, type MODES } from "./constants";

interface InputModeSheetProps {
  watch?: boolean; modeList: typeof MODES; modeIndex: number; inputBox: RefObject<HTMLTextAreaElement | null>;
  noteOpen: boolean; mode: typeof MODES[number]; worldId: string; cursor: Cursor;
  setModePicker: (open: boolean) => void;
  setModeIndex: (index: number) => void;
  setNoteOpen: (open: boolean) => void;
  onOpenAsk: () => void;
  captureReading: () => void;
  push: AppValue["push"];
}

export function InputModeSheet({ watch, modeList, modeIndex, inputBox, noteOpen, mode, worldId, cursor,
  setModePicker, setModeIndex, setNoteOpen, onOpenAsk, captureReading, push }: InputModeSheetProps) {
  return (
    <Sheet title={watch ? "怎么指点这一段" : "怎么写这一回合"} onClose={() => setModePicker(false)}>
      <div className="sheet-menu">
        {modeList.map((m, i) => (
          <button key={m.mode} aria-pressed={i === modeIndex} className="mode-option" onClick={() => { setModeIndex(i); setModePicker(false); inputBox.current?.focus(); }}>
            <b>{m.label}</b><small>{(watch ? WATCH_NOTES : MODE_NOTES)[m.mode]}</small>
          </button>
        ))}
        {!watch && !noteOpen && mode.mode !== "direct" && <button className="mode-option" onClick={() => { setNoteOpen(true); setModePicker(false); }}><b><Icon name="plus" size={16} />幕后要求</b><small>行动照写，另外告诉叙事者这一段怎么写</small></button>}
        <button className="mode-option" onClick={() => { setModePicker(false); onOpenAsk(); }}><b>查一查 ›</b><small>问本局人物旧事、时代常识或原著设定，不推进剧情</small></button>
        <button className="mode-option" onClick={() => { captureReading(); setModePicker(false); push({ name: "companion", worldId, lineId: cursor.line.id }); }}><b>伴聊 ›</b><small>角色畅谈、查原著与史料，或让智能体预演修改本局</small></button>
      </div>
    </Sheet>
  );
}

/**
 * R44 A3 preview: Compact anchored popover right above `.mode-btn` (<= 200ms)
 * containing ONLY the writing modes + "幕后要求" toggle.
 */
export function InputModePopover({
  watch,
  modeList,
  modeIndex,
  inputBox,
  noteOpen,
  mode,
  setModePicker,
  setModeIndex,
  setNoteOpen,
}: {
  watch?: boolean;
  modeList: typeof MODES;
  modeIndex: number;
  inputBox: RefObject<HTMLTextAreaElement | null>;
  noteOpen: boolean;
  mode: typeof MODES[number];
  setModePicker: (open: boolean) => void;
  setModeIndex: (index: number) => void;
  setNoteOpen: (open: boolean) => void;
}) {
  useBack(() => {
    setModePicker(false);
    return true;
  });

  return (
    <>
      <div className="mode-popover-backdrop" onClick={() => setModePicker(false)} />
      <div
        className="mode-popover"
        role="dialog"
        aria-label={watch ? "怎么指点这一段" : "选择输入方式"}
      >
        {modeList.map((m, i) => (
          <button
            key={m.mode}
            type="button"
            aria-pressed={i === modeIndex}
            className="mode-option"
            onClick={() => {
              setModeIndex(i);
              setModePicker(false);
              inputBox.current?.focus();
            }}
          >
            <b>{m.label}</b>
            <small>{(watch ? WATCH_NOTES : MODE_NOTES)[m.mode]}</small>
          </button>
        ))}
        {!watch && mode.mode !== "direct" && (
          <>
            <div className="mode-popover-divider" aria-hidden="true" />
            <button
              type="button"
              aria-pressed={noteOpen}
              className="mode-option"
              onClick={() => {
                setNoteOpen(!noteOpen);
                setModePicker(false);
              }}
            >
              <b>
                <Icon name={noteOpen ? "check" : "plus"} size={16} />
                幕后要求
              </b>
              <small>{noteOpen ? "已开启本段幕后要求，点一下收起" : "行动照写，另外告诉叙事者这一段怎么写"}</small>
            </button>
          </>
        )}
      </div>
    </>
  );
}
