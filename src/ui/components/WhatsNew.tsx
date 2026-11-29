// 这一版新增: a quiet line on the home screen until it is read or dismissed,
// remembered per installed version, and the same notes from 设置 → 关于与更新.
import { useEffect, useState } from "react";
import { useApp } from "../app/context";
import { Icon } from "./Icon";
import { Sheet } from "./Sheet";

/** What this version adds, in the player's words: a name and one line each. Update with the version. */
const NOTES: [string, string][] = [
  ["修复安卓听书误报无语音引擎与翻页画线保位", "修复小米澎湃等自带语音或装有第三方语音引擎的安卓手机点「听书」误报“未安装系统语音朗读引擎”的问题，自动跳过纯等号分隔线并在语音启动慢时支持即刻停止；左右翻页画线稳停当前页，安卓长按选词自动弹出画线栏并避开系统复制菜单。"],
  ["「查一查」连续追问不失忆与自动整理省心保护", "连续追问始终保留当前故事背景与人物关系；备用服务接手中断后直接复用已写段落，只差记录时点「接着写」不再误报无正文；手动暂停的主线梗概不会自行重启，整理失败每到新章才自动再试一次。"],
  ["伴聊全文搜索与「改档」预览续跑加固", "对话列表支持按聊过的内容和角色名检索并分页加载更早会话，删掉改档会话不再冒出旧记录；改档「先看预览」在多步计划未走完或追问时不提前锁死，支持继续执行并在多轮间始终保留目标与计划。"],
  ["原书划线防误删、电子书兼容与系统衔接完善", "覆盖导入或删除故事时原书上的划线批注完好保留；兼容更多转换工具生成的 EPUB 并即时释放 PDF 提取内存；电脑版防止重复双开互写存档，完善应用内更新授权返回、安卓长文件导出与后台改档完成提醒。"],
];
const SUMMARY = "修复安卓听书误报无语音引擎、翻页画线保位与选词避让、查一查保记忆与伴聊加固";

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
