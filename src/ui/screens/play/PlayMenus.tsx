import type { ContextPreview } from "../../../engine/game";
import * as tree from "../../../engine/tree";
import type { StoryNode, WorldState } from "../../../engine/types";
import type { AppValue } from "../../app/context";
import { Icon, type IconName } from "../../components/Icon";
import { MenuSheet, Sheet } from "../../components/Sheet";

export type PlaySheetName =
  | "toc"
  | "excerpts"
  | "export"
  | "ask"
  | "reference"
  | "notes"
  | "usage"
  | "life"
  | "autoplay"
  | "skip"
  | "lines"
  | "story"
  | "settings"
  | "keys"
  | "epilogue"
  | "quickPhrases"
  | null;

interface PassageMenuProps {
  menuNode: StoryNode; head: StoryNode; turn?: StoryNode; busy?: boolean;
  passageMenuPreview?: boolean;
  setMenuNode: (node: StoryNode | null) => void;
  openWriting: (kind: "rewrite" | "polish", node: StoryNode) => void;
  setEditing: (value: { node: StoryNode; field: "narrative" | "action"; text: string }) => void;
  onAskAbout: (node: StoryNode) => void;
  setRemember: (value: { node: StoryNode; text: string }) => void;
  goBack: (node: StoryNode) => Promise<void>;
  toast: AppValue["toast"];
  setMenuMore: (node: StoryNode | null) => void;
}

export function PassageMenu({
  menuNode,
  head,
  turn,
  busy = false,
  passageMenuPreview = false,
  setMenuNode,
  openWriting,
  setEditing,
  onAskAbout,
  setRemember,
  goBack,
  toast,
  setMenuMore,
}: PassageMenuProps) {
  const isLatestStory = turn
    ? menuNode.id === turn.id
    : menuNode.id === head.id || (head.kind === "edit" && head.parentId === menuNode.id);
  return (
    <MenuSheet
      title={`“${menuNode.narrative.replace(/\s+/g, "").slice(0, 16)}…”`}
      onClose={() => setMenuNode(null)}
      items={[
        { icon: "sparkle", label: passageMenuPreview ? "让 AI 改" : "AI 改写", hidden: menuNode.kind === "edit" || !menuNode.narrative.trim() || busy, onSelect: () => openWriting("rewrite", menuNode) },
        { icon: "pen", label: passageMenuPreview ? "自己改" : "改写文字", hidden: menuNode.kind === "edit" || busy, onSelect: () => setEditing({ node: menuNode, field: "narrative", text: menuNode.narrative }) },
        { icon: "search", label: "问这段里的事", hidden: menuNode.kind === "edit" || !menuNode.narrative.trim(), onSelect: () => onAskAbout(menuNode) },
        { icon: "memo", label: "记住这件事", hidden: menuNode.kind === "edit" || !menuNode.narrative.trim() || busy, onSelect: () => setRemember({ node: menuNode, text: menuNode.narrative.trim() }) },
        { icon: "rewind", label: "回到这里", hidden: menuNode.kind === "edit" || isLatestStory || busy, onSelect: () => void goBack(menuNode) },
        { icon: "copy", label: "复制", onSelect: () => { void navigator.clipboard?.writeText(menuNode.narrative); toast("已复制"); } },
        { icon: "more", label: "更多…", onSelect: () => setMenuMore(menuNode) },
      ]}
    />
  );
}

interface PassageMoreMenuProps {
  menuMore: StoryNode; busy?: boolean; devMode: boolean; game: AppValue["game"];
  passageMenuPreview?: boolean;
  speakingNodeId?: string | null;
  onSpeak?: (node: StoryNode) => void;
  setMenuMore: (node: StoryNode | null) => void;
  setEditing: (value: { node: StoryNode; field: "narrative" | "action"; text: string }) => void;
  refresh: () => Promise<void>;
  toast: AppValue["toast"];
  setBookmark: (value: { node: StoryNode; name: string }) => void;
  setCardNode: (node: StoryNode) => void;
  onExcerpt?: (node: StoryNode) => void;
  setRawNode: (node: StoryNode) => void;
  setUsageNode: (id: string) => void;
}

export function PassageMoreMenu({
  menuMore,
  busy = false,
  devMode,
  game,
  passageMenuPreview = false,
  speakingNodeId = null,
  onSpeak,
  setMenuMore,
  setEditing,
  refresh,
  toast,
  setBookmark,
  setCardNode,
  onExcerpt,
  setRawNode,
  setUsageNode,
}: PassageMoreMenuProps) {
  const isSpeaking = speakingNodeId === menuMore.id;
  return (
    <MenuSheet
      title="这一段还可以"
      onClose={() => setMenuMore(null)}
      items={[
        { icon: isSpeaking ? "stop" : "volume", label: isSpeaking ? "停止朗读" : "听这一段", hidden: menuMore.kind === "edit" || !menuMore.narrative.trim() || !onSpeak, onSelect: () => onSpeak?.(menuMore) },
        { icon: "pen", label: "自己改写这段文字", hidden: passageMenuPreview || menuMore.kind === "edit" || busy, onSelect: () => setEditing({ node: menuMore, field: "narrative", text: menuMore.narrative }) },
        { icon: "undo", label: "恢复 AI 写的原文", hidden: !menuMore.rewritten || typeof menuMore.meta.original !== "string" || menuMore.meta.original === menuMore.narrative || busy, onSelect: () => void game.repo.restoreNarrative(menuMore.id).then(() => game.afterTextEdit(menuMore.worldId, menuMore.id)).then(() => { void refresh(); toast("已恢复原文"); }) },
        { icon: "feather", label: "改我的行动", hidden: !menuMore.actionText || menuMore.actionMode === "continue" || menuMore.actionMode === "skip" || busy, onSelect: () => setEditing({ node: menuMore, field: "action", text: menuMore.actionText ?? "" }) },
        { icon: "bookmark", label: "加书签", hidden: menuMore.kind === "edit", onSelect: () => setBookmark({ node: menuMore, name: menuMore.narrative.replace(/\s+/g, "").slice(0, 12) || "书签" }) },
        { icon: "highlight", label: "收入佳句摘录", hidden: menuMore.kind === "edit" || !menuMore.narrative.trim() || !onExcerpt, onSelect: () => onExcerpt?.(menuMore) },
        { icon: "share", label: "做成书摘卡", hidden: menuMore.kind === "edit" || !menuMore.narrative.trim(), onSelect: () => setCardNode(menuMore) },
        { icon: "coin", label: "这一段的用量", hidden: menuMore.kind === "edit", onSelect: () => setUsageNode(menuMore.id) },
        { icon: "key", label: "查看原始输出（开发者）", hidden: !devMode, onSelect: () => setRawNode(menuMore) },
      ]}
    />
  );
}

interface MoreMenuProps {
  mouse: boolean; busy?: boolean; state: WorldState; dead: boolean; watch?: boolean;
  head: StoryNode; cursor: tree.Cursor; noteOpen: boolean; devMode: boolean;
  layoutPreview?: boolean;
  game: AppValue["game"]; worldId: string;
  setSheet: (sheet: PlaySheetName) => void;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  setNoteOpen: (open: boolean) => void;
  push: AppValue["push"];
  captureReading?: () => void;
  again: (retry: boolean) => Promise<void>;
  setContext: (context: ContextPreview | null) => void;
}

export function MoreMenu({
  mouse,
  busy = false,
  state,
  dead,
  watch,
  head,
  cursor,
  noteOpen,
  devMode,
  layoutPreview = false,
  game,
  worldId,
  setSheet,
  undo,
  redo,
  setNoteOpen,
  push,
  captureReading,
  again,
  setContext,
}: MoreMenuProps) {
  if (layoutPreview) {
    // R44 A2 preview: Top 4 large icon-grid tiles (目录, 札记, 世界线, 查一查),
    // followed by 3 concise 2-column groups (阅读与收藏, 推进, 本局), removing
    // duplicate "撤销" and moving "伴聊" to `.topbar` so everything fits 390x844 without scrolling.
    const closeAnd = (fn: () => void) => () => {
      setSheet(null);
      fn();
    };
    const topTiles: { icon: IconName; label: string; onSelect: () => void }[] = [
      { icon: "toc", label: "目录", onSelect: () => setSheet("toc") },
      { icon: "memo", label: "札记", onSelect: () => setSheet("notes") },
      { icon: "branch", label: "世界线", onSelect: () => setSheet("lines") },
      { icon: "search", label: "查一查", onSelect: () => setSheet("ask") },
    ];
    const groups: {
      name: string;
      items: { icon: IconName; label: string; hidden?: boolean; onSelect: () => void }[];
    }[] = [
      {
        name: "阅读与收藏",
        items: [
          { icon: "book-open", label: "小说模式阅读", onSelect: () => { captureReading?.(); push({ name: "reader", worldId, lineId: cursor.line.id, initialNodeId: head.id }); } },
          { icon: "highlight", label: "佳句摘录簿", onSelect: () => setSheet("excerpts") },
          { icon: "person", label: "这一世小传", onSelect: () => setSheet("life") },
          { icon: "download", label: "导出成小说", onSelect: () => setSheet("export") },
          { icon: "book", label: "阅读原著", hidden: !state.source, onSelect: () => { captureReading?.(); push({ name: "reader", bookId: state.source!.bookId, worldId, initialSection: state.source!.position, fanfic: state.source!.fanfic }); } },
          { icon: "scroll", label: "参考资料", hidden: !state.source, onSelect: () => setSheet("reference") },
        ],
      },
      {
        name: "推进",
        items: [
          { icon: "play", label: "连播", hidden: busy || dead || watch, onSelect: () => setSheet("autoplay") },
          { icon: "clock", label: "过些日子", hidden: busy, onSelect: () => setSheet("skip") },
          { icon: "redo", label: "重做", hidden: !tree.canRedo(cursor) || busy, onSelect: () => void redo() },
          { icon: "feather", label: "幕后要求", hidden: noteOpen || watch, onSelect: () => setNoteOpen(true) },
        ],
      },
      {
        name: "本局",
        items: [
          { icon: "memo", label: "设定与要点", onSelect: () => setSheet("story") },
          { icon: "settings", label: "本局设置", onSelect: () => setSheet("settings") },
          { icon: "seal", label: "写完这一局", onSelect: () => setSheet("epilogue") },
          { icon: "coin", label: "本局用量", onSelect: () => setSheet("usage") },
          { icon: "info", label: "游玩指南", onSelect: () => push({ name: "guide" }) },
          { icon: "refresh", label: "同样设定重开", hidden: busy, onSelect: () => void again(false) },
          { icon: "key", label: "快捷键", hidden: !mouse, onSelect: () => setSheet("keys") },
          { icon: "database", label: "查看上下文", hidden: !devMode || busy, onSelect: () => { void game.previewContext(worldId).then(setContext); } },
        ],
      },
    ];

    return (
      <Sheet title="更多" onClose={() => setSheet(null)}>
        <div className="more-sheet-compact">
          <div className="more-top-grid" role="group" aria-label="常用入口">
            {topTiles.map((tile) => (
              <button
                key={tile.label}
                type="button"
                className="more-tile"
                onClick={closeAnd(tile.onSelect)}
              >
                <Icon name={tile.icon} size={22} />
                <span>{tile.label}</span>
              </button>
            ))}
          </div>
          {groups.map((group) => {
            const visible = group.items.filter((i) => !i.hidden);
            if (!visible.length) return null;
            return (
              <section key={group.name} className="more-compact-group">
                <h3 className="settings-sub">{group.name}</h3>
                <div className="more-group-grid">
                  {visible.map((item) => (
                    <button key={item.label} type="button" onClick={closeAnd(item.onSelect)}>
                      <Icon name={item.icon} size={17} />
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      </Sheet>
    );
  }

  return (
    <MenuSheet
      onClose={() => setSheet(null)}
      items={[
        { icon: "list", group: "阅读", label: "目录与搜索", onSelect: () => setSheet("toc") },
        { icon: "book-open", group: "阅读", label: "小说模式阅读", onSelect: () => { captureReading?.(); push({ name: "reader", worldId, lineId: cursor.line.id, initialNodeId: head.id }); } },
        { icon: "highlight", group: "阅读", label: "佳句摘录簿", onSelect: () => setSheet("excerpts") },
        { icon: "download", group: "阅读", label: "导出成小说（EPUB / TXT / MD）", onSelect: () => setSheet("export") },
        { icon: "search", group: "阅读", label: mouse ? "查一查（Ctrl+F）" : "查一查", onSelect: () => setSheet("ask") },
        { icon: "sparkle", group: "阅读", label: "伴聊（畅聊 · 查资料 · 改档）", onSelect: () => { captureReading?.(); push({ name: "companion", worldId, lineId: cursor.line.id }); } },
        { icon: "memo", group: "阅读", label: "札记", onSelect: () => setSheet("notes") },
        { icon: "book", group: "阅读", label: "沉浸阅读原著", hidden: !state.source, onSelect: () => { captureReading?.(); push({ name: "reader", bookId: state.source!.bookId, worldId, initialSection: state.source!.position, fanfic: state.source!.fanfic }); } },
        { icon: "scroll", group: "阅读", label: "参考资料引用", hidden: !state.source, onSelect: () => setSheet("reference") },
        { icon: "person", group: "阅读", label: "这一世小传", onSelect: () => setSheet("life") },
        { icon: "play", group: "推进", label: "连播", hidden: busy || dead || watch, onSelect: () => setSheet("autoplay") },
        { icon: "clock", group: "推进", label: "过些日子", hidden: busy, onSelect: () => setSheet("skip") },
        { icon: "undo", group: "推进", label: mouse ? "撤销（Ctrl+Z）" : "撤销", hidden: !head.parentId || busy, onSelect: () => void undo() },
        { icon: "redo", group: "推进", label: mouse ? "重做（Ctrl+Y）" : "重做", hidden: !tree.canRedo(cursor) || busy, onSelect: () => void redo() },
        { icon: "branch", group: "推进", label: "世界线", onSelect: () => setSheet("lines") },
        { icon: "memo", group: "本局", label: "故事设定与要点", onSelect: () => setSheet("story") },
        { icon: "settings", group: "本局", label: "本局设置", onSelect: () => setSheet("settings") },
        { icon: "seal", group: "本局", label: "写完这一局", onSelect: () => setSheet("epilogue") },
        { icon: "coin", group: "本局", label: "本局用量", onSelect: () => setSheet("usage") },
        { icon: "feather", group: "本局", label: "幕后要求", hidden: noteOpen || watch, onSelect: () => setNoteOpen(true) },
        { icon: "info", group: "其他", label: mouse ? "游玩指南（F1）" : "游玩指南", onSelect: () => push({ name: "guide" }) },
        { icon: "key", group: "其他", label: "快捷键", hidden: !mouse, onSelect: () => setSheet("keys") },
        { icon: "refresh", group: "其他", label: "用同样设定再开一局", hidden: busy, onSelect: () => void again(false) },
        { icon: "database", group: "其他", label: "查看上下文（开发者）", hidden: !devMode || busy, onSelect: async () => setContext(await game.previewContext(worldId)) },
      ]}
    />
  );
}
