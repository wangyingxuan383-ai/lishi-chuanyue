// 这一版新增: a quiet line on the home screen until it is read or dismissed,
// remembered per installed version, and the same notes from 设置 → 关于与更新.
import { useEffect, useState } from "react";
import { useApp } from "../app/context";
import { Icon } from "./Icon";
import { Sheet } from "./Sheet";

/** What this version adds, in the player's words: a name and one line each. Update with the version. */
const NOTES: [string, string][] = [
  ["清爽故事页、正文章回与就地点查", "故事页顶栏新增直达「伴聊」按钮，「更多」升级为一屏直达的宫格菜单；正文里自然呈现章回标题与可展开的回末小结，首次出现的人物、地点与设定标有细虚线，轻点即可就地查看简介。"],
  ["三十秒极速开局与「写完这一局」完结印", "精简「新的故事」首屏，写下一句想法点「就这样开始」即可一键补全设定并开局，等待首段写出前先展示本局设定速览；随时可在「更多 → 本局 → 写完这一局」生成史书列传体结语、盖上朱砂「完」印并导出成书。"],
  ["顺手输入、单段朗读与参考来源透明", "聚焦输入框时展开可增删的「常用」行动短语条，新增一键插入中文引号按钮，可选点选建议行动是直接发送还是先填入输入框；长按段落新增「听这一段」连读，每段下方可点开「参考了 N 项」查看写作依据。"],
  ["自动放大记忆容量、常驻设定与流畅体验", "记忆预算默认随模型窗口自动放大，设定词条开启「常驻记忆」后每段必带，札记隔章合并更省请求；首屏加载更快、切页不闪白、长文流式写字更顺滑，支持按缓存命中折算预算花费，并修复朗读、开局与伴聊多项细节。"],
];
const SUMMARY = "清爽故事页与章回点查、三十秒极速开局与完结印、自动放大记忆容量";

export function WhatsNewSheet({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="这一版新增" onClose={onClose}>
      <div className="stack whats-new-body">
        <p className="muted">版本 {__APP_VERSION__}</p>
        <dl className="whats-new-list">
          {NOTES.map(([name, line]) => <div key={name}><dt>{name}</dt><dd>{line}</dd></div>)}
        </dl>
        <button className="primary" onClick={onClose}>知道了</button>
      </div>
    </Sheet>
  );
}

/** The home screen's line for a version not seen yet. */
export function WhatsNewNotice() {
  const { game, toast } = useApp();
  const [visible, setVisible] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    void game.repo.getSetting("whatsNewSeen", "")
      .then((seen) => { if (live) setVisible(seen !== __APP_VERSION__); })
      .catch(() => {});
    return () => { live = false; };
  }, [game]);
  const dismiss = async () => {
    try {
      await game.repo.setSetting("whatsNewSeen", __APP_VERSION__);
      setVisible(false);
      setOpen(false);
    } catch {
      toast("没能保存，下次还会显示这一条");
    }
  };
  if (!visible) return null;
  return (
    <>
      <div className="whats-new">
        <button className="whats-new-open" aria-label={`看看新增：${SUMMARY}`} onClick={() => setOpen(true)}>
          <span className="whats-new-mark" aria-hidden="true">新</span>
          <span className="whats-new-text"><b>这一版新增</b><small>{SUMMARY}</small></span>
          <Icon name="forward" size={18} />
        </button>
        <button className="icon-btn whats-new-close" aria-label="知道了" onClick={() => void dismiss()}><Icon name="close" size={20} /></button>
      </div>
      {open && <WhatsNewSheet onClose={() => void dismiss()} />}
    </>
  );
}
