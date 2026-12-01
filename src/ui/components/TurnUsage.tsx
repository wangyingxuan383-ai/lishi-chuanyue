// 每段用量 (R29-T004): what the latest passage cost, one small line under it;
// tapping it shows the requests by purpose. 本局用量 sums the whole story.
import { useEffect, useState } from "react";
import {
  cacheHitText,
  costText,
  recentUsage,
  runUsage,
  splitTurnUsage,
  storyHealthReport,
  tokenText,
  turnTimeline,
  turnUsage,
  usageCost,
  usageLine,
  worldUsage,
  type Prices,
  type StoryHealthReport,
  type TurnTimeline,
  type UsageTotal,
} from "../../engine/usage";
import { useApp } from "../app/context";
import { readBudget } from "./budgetMath";
import { Sheet } from "./Sheet";

function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} 秒`;
}

function fmtPct(rate: number): string {
  return `${Math.round(Math.max(0, rate) * 100)}%`;
}

function fmtClock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(11, 19);
}

const DEPTH_LABELS: Record<string, string> = {
  fast: "快速档",
  standard: "标准档",
  deep: "深度档",
};

export function usePrices(): Prices {
  const { game } = useApp();
  const [prices, setPrices] = useState<Prices>({ input: null, output: null, cachedInput: null });
  useEffect(() => { void readBudget(game.repo).then(({ input, output, cachedInput }) => setPrices({ input, output, cachedInput: cachedInput ?? null })); }, [game]);
  return prices;
}

/** Compact one-line usage readout for an interrupted/stopped/failed run (R31-P4). */
export function RunUsageLine({ runId, prefix = "本次消耗：" }: { runId?: string | null; prefix?: string }) {
  const { game } = useApp();
  const prices = usePrices();
  const [total, setTotal] = useState<UsageTotal | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!runId) { setTotal(null); return; }
    let live = true;
    void runUsage(game.platform, runId).then((t) => { if (live) setTotal(t); }).catch(() => {});
    return () => { live = false; };
  }, [game, runId]);
  if (!total) return null;
  const line = usageLine(total, prices);
  return <>
    <button type="button" className="usage-line notice-usage" aria-label={`${prefix}${line}`} onClick={() => setOpen(true)}>{prefix}{line}</button>
    {open && <UsageBreakdownSheet title="本次生成的用量" total={total} prices={prices} runId={runId} onClose={() => setOpen(false)} />}
  </>;
}

/** Compact one-line usage readout for helper sheets (改写, 改后同步, 查一查, 札记). */
export function RecentUsageLine({ worldId, purposes, since, refreshKey = 0, prefix = "本次消耗：" }: { worldId?: string | null; purposes: string[]; since: string | null; refreshKey?: number; prefix?: string }) {
  const { game } = useApp();
  const prices = usePrices();
  const [total, setTotal] = useState<UsageTotal | null>(null);
  const [open, setOpen] = useState(false);
  const key = purposes.join(",");
  useEffect(() => {
    if (!since) { setTotal(null); return; }
    let live = true;
    void recentUsage(game.platform, worldId ?? null, purposes, since).then((t) => { if (live) setTotal(t); }).catch(() => {});
    return () => { live = false; };
  }, [game, worldId, key, since, refreshKey]);
  if (!total) return null;
  const line = usageLine(total, prices);
  return <>
    <button type="button" className="usage-line" aria-label={`${prefix}${line}`} onClick={() => setOpen(true)}>{prefix}{line}</button>
    {open && <UsageBreakdownSheet title="本次用量" total={total} prices={prices} onClose={() => setOpen(false)} />}
  </>;
}

export function TurnUsageLine({ nodeId }: { nodeId: string }) {
  const { game } = useApp();
  const prices = usePrices();
  const [total, setTotal] = useState<UsageTotal | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    setTotal(null);
    void turnUsage(game.platform, nodeId).then((t) => { if (live) setTotal(t); });
    // Background tidying (补记, 设定集) may land a moment later.
    const later = setTimeout(() => void turnUsage(game.platform, nodeId).then((t) => { if (live && t) setTotal(t); }), 4000);
    return () => { live = false; clearTimeout(later); };
  }, [game, nodeId]);
  if (!total) return null;
  const { foreground, background } = splitTurnUsage(total);
  const displayTotal = foreground ?? total;
  const line = usageLine(displayTotal, prices);
  return <>
    <button className="usage-line" aria-label={`这一段的用量：${line}`} onClick={() => setOpen(true)}>{line}</button>
    {open && <UsageBreakdownSheet title="这一段的用量" total={displayTotal} background={foreground ? background : null} prices={prices} nodeId={nodeId} onClose={() => setOpen(false)} />}
  </>;
}

export function PassageUsageSheet({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const { game } = useApp();
  const prices = usePrices();
  const [total, setTotal] = useState<UsageTotal | null | undefined>(undefined);
  useEffect(() => { void turnUsage(game.platform, nodeId).then(setTotal); }, [game, nodeId]);
  if (!total) {
    return <Sheet title="这一段的用量" onClose={onClose}><p className="muted">{total === null ? "这一段没有用量记录（亲手写的、早期版本写的，或记录已清理）。" : "正在读取…"}</p></Sheet>;
  }
  const { foreground, background } = splitTurnUsage(total);
  const displayTotal = foreground ?? total;
  return <UsageBreakdownSheet title="这一段的用量" total={displayTotal} background={foreground ? background : null} prices={prices} nodeId={nodeId} onClose={onClose} />;
}

export function WorldUsageSheet({ worldId, onClose }: { worldId: string; onClose: () => void }) {
  const { game } = useApp();
  const prices = usePrices();
  const [total, setTotal] = useState<UsageTotal | null | undefined>(undefined);
  useEffect(() => { void worldUsage(game.platform, worldId).then(setTotal); }, [game, worldId]);
  return total ? <UsageBreakdownSheet title="本局用量" total={total} prices={prices} worldId={worldId} onClose={onClose} note="这个故事至今所有请求，包括整理设定、章节摘要和只给这个故事的札记。" />
    : <Sheet title="本局用量" onClose={onClose}><p className="muted">{total === null ? "这个故事还没有用量记录。" : "正在读取…"}</p></Sheet>;
}

export function UsageBreakdownContent({
  total,
  background,
  prices,
  note,
  devMode = false,
  timeline = null,
  health = null,
}: {
  total: UsageTotal;
  background?: UsageTotal | null;
  prices: Prices;
  note?: string;
  devMode?: boolean;
  timeline?: TurnTimeline | null;
  health?: StoryHealthReport | null;
}) {
  const cost = usageCost(total, prices);
  const showCacheLine = devMode || total.cachedInputTokens > 0;

  return (
    <div className="stack">
      {note && <p className="muted m-0">{note}</p>}
      <dl className="facts usage-facts">
        <dt>请求</dt><dd>{total.calls} 次{total.unknown ? `（${total.unknown} 次服务没报用量）` : ""}</dd>
        <dt>输入</dt><dd>{tokenText(total.input)} tokens</dd>
        {showCacheLine && (
          <><dt>缓存</dt><dd>{cacheHitText(total.cachedInputTokens, total.input)}</dd></>
        )}
        <dt>输出</dt><dd>{tokenText(total.output)} tokens</dd>
        <dt>用时</dt><dd>{(total.ms / 1000).toFixed(1)} 秒</dd>
        <dt>花费</dt><dd>{cost === null ? (prices.input !== null && prices.output !== null && total.unknown === total.calls ? "本次请求均未返回用量，花费未知" : "在 设置 → 用量与花费 填上单价后可以估算") : `${costText(cost)}${total.unknown > 0 ? `（另 ${total.unknown} 次未知）` : ""}`}</dd>
      </dl>
      <h3 className="settings-sub">按用途</h3>
      {total.parts.map((p) => (
        <div key={p.label} className="item-row">
          <div className="grow">
            <b>{p.label}</b>
            <small>
              {p.calls} 次 · 输入 {tokenText(p.input)} · 输出 {tokenText(p.output)}
              {p.cachedInputTokens > 0 ? ` · ${cacheHitText(p.cachedInputTokens, p.input)}` : ""}
              {p.ms ? ` · ${(p.ms / 1000).toFixed(1)} 秒` : ""}
            </small>
          </div>
          {usageCost(p, prices) !== null && <span className="tag">{costText(usageCost(p, prices)!)}</span>}
        </div>
      ))}
      {background && background.parts.length > 0 && (
        <>
          <h3 className="settings-sub">另后台整理设定/摘要</h3>
          {background.parts.map((p) => (
            <div key={`bg-${p.label}`} className="item-row">
              <div className="grow">
                <b>{p.label}</b>
                <small>
                  {p.calls} 次 · 输入 {tokenText(p.input)} · 输出 {tokenText(p.output)}
                  {p.cachedInputTokens > 0 ? ` · ${cacheHitText(p.cachedInputTokens, p.input)}` : ""}
                  {p.ms ? ` · ${(p.ms / 1000).toFixed(1)} 秒` : ""}
                </small>
              </div>
              {usageCost(p, prices) !== null && <span className="tag">{costText(usageCost(p, prices)!)}</span>}
            </div>
          ))}
        </>
      )}
      {devMode && timeline && (
        <>
          <h3 className="settings-sub">执行时间线（开发者）</h3>
          <dl className="facts usage-facts">
            <dt>上下文组装</dt>
            <dd>
              {timeline.contextAssemblyMs !== null ? fmtMs(timeline.contextAssemblyMs) : (timeline.hasContextReport ? "已记录" : "—")}
              {timeline.contextChars !== null ? `（${tokenText(timeline.contextChars)} 字${timeline.budgetChars ? ` / 预算 ${tokenText(timeline.budgetChars)} 字` : ""}）` : ""}
            </dd>
            <dt>首字耗时</dt><dd>{fmtMs(timeline.firstTokenMs)}</dd>
            <dt>模型总耗时</dt><dd>{fmtMs(timeline.totalModelMs)}</dd>
            <dt>工具轮数</dt><dd>{timeline.toolRounds > 0 ? `${timeline.toolRounds} 轮（共 ${timeline.totalToolCalls} 次查阅）` : "0 轮（直出正文）"}</dd>
            <dt>提交结算</dt><dd>{timeline.settleMs !== null ? fmtMs(timeline.settleMs) : (timeline.committedAt ? "已提交" : "未提交")}</dd>
          </dl>
          {timeline.steps.map((s) => (
            <div key={s.stepKey} className="item-row">
              <div className="grow">
                <b>{s.stepKey} · {s.label}（{s.purpose}）</b>
                <small>
                  首字 {fmtMs(s.firstTokenMs)} · 总耗时 {fmtMs(s.totalMs)}
                  {s.toolCallCount > 0 ? ` · 查阅工具 ${s.toolCallCount} 次${s.toolNames.length ? `（${s.toolNames.join("、")}）` : ""}` : ""}
                  {s.promptTokens !== null ? ` · 输入 ${tokenText(s.promptTokens)} / 输出 ${tokenText(s.completionTokens ?? 0)}` : ""}
                  {s.cachedTokens !== null && s.promptTokens !== null
                    ? ` · ${cacheHitText(s.cachedTokens, s.promptTokens)}`
                    : s.cachedTokens !== null ? ` · 缓存 ${tokenText(s.cachedTokens)} tokens` : ""}
                </small>
              </div>
              <span className="tag">{s.status}</span>
            </div>
          ))}
          {timeline.background.length > 0 ? (
            timeline.background.map((bg, idx) => (
              <div key={`tl-bg-${bg.purpose}-${idx}`} className="item-row">
                <div className="grow">
                  <b>后台 · {bg.label}（{bg.purpose}）</b>
                  <small>
                    首字 {fmtMs(bg.firstTokenMs)} · 总耗时 {fmtMs(bg.totalMs)}
                    {bg.finishedAt ? ` · ${fmtClock(bg.finishedAt)}` : ""}
                  </small>
                </div>
                <span className="tag">{bg.outcome}</span>
              </div>
            ))
          ) : (
            <p className="muted m-0">后台整理/摘要：本段暂无或尚未完成。</p>
          )}
        </>
      )}
      {devMode && health && (
        <>
          <h3 className="settings-sub">写段效率与准确度体检（最近 20 段 · 开发者）</h3>
          <dl className="facts usage-facts">
            <dt>统计样本</dt><dd>最近 {health.turns} 段</dd>
            <dt>首字耗时</dt><dd>p50 {fmtMs(health.firstTokenMs.p50)} · p90 {fmtMs(health.firstTokenMs.p90)}</dd>
            <dt>整段耗时</dt><dd>p50 {fmtMs(health.totalMs.p50)} · p90 {fmtMs(health.totalMs.p90)}</dd>
            <dt>平均请求轮数</dt><dd>{health.avgWritingRounds.toFixed(2)} 轮/段（多轮查阅 {health.multiRoundTurns}/{health.turns} 段）</dd>
            <dt>补记率</dt><dd>{fmtPct(health.noRecordRate)}（{health.noRecordTurns}/{health.turns} 段）</dd>
            <dt>轻核对改正率</dt>
            <dd>
              {health.referenceReview.triggeredTurns > 0
                ? `触发 ${fmtPct(health.referenceReview.triggeredRate)}（${health.referenceReview.triggeredTurns} 段） · 改正 ${fmtPct(health.referenceReview.modifiedRate)}（${health.referenceReview.modifiedTurns} 段）${health.referenceReview.avgMs !== null ? ` · 均耗时 ${fmtMs(health.referenceReview.avgMs)}` : ""}`
                : "0%（未触发）"}
            </dd>
            <dt>缓存命中率</dt>
            <dd>{health.cache.hitRate !== null ? cacheHitText(health.cache.cachedTokens, health.cache.promptTokens) : "暂无缓存统计"}</dd>
          </dl>
          {health.byGroup.length > 0 && (
            <>
              <h4 className="settings-sub">按档位与模型</h4>
              {health.byGroup.map((g) => (
                <div key={`${g.depth}:${g.model}`} className="item-row">
                  <div className="grow">
                    <b>{DEPTH_LABELS[g.depth] ?? g.depth} · {g.model}</b>
                    <small>
                      {g.turns} 段 · 均 {g.avgWritingRounds.toFixed(2)} 轮 · 首字 p50 {fmtMs(g.firstTokenMs.p50)} / p90 {fmtMs(g.firstTokenMs.p90)}
                    </small>
                  </div>
                </div>
              ))}
            </>
          )}
          {health.contextLayers.length > 0 && (
            <>
              <h4 className="settings-sub">上下文各层平均占比</h4>
              {health.contextLayers.map((layer) => (
                <div key={layer.key} className="item-row">
                  <div className="grow">
                    <b>{layer.label}</b>
                    <small>平均 {tokenText(layer.avgChars)} 字</small>
                  </div>
                  <span className="tag">{fmtPct(layer.share)}</span>
                </div>
              ))}
            </>
          )}
        </>
      )}
      <p className="muted m-0">嫌慢或嫌贵，可以点故事顶部“Aa”旁边的小字换成快速档。估算按你填的单价，不是账单。</p>
    </div>
  );
}

export function UsageBreakdownSheet({
  title,
  total,
  background,
  prices,
  note,
  nodeId,
  runId,
  worldId,
  onClose,
}: {
  title: string;
  total: UsageTotal;
  background?: UsageTotal | null;
  prices: Prices;
  note?: string;
  nodeId?: string | null;
  runId?: string | null;
  worldId?: string | null;
  onClose: () => void;
}) {
  const { game, devMode } = useApp();
  const timelineTarget = devMode ? (nodeId ?? runId ?? null) : null;
  const healthTarget = devMode && worldId ? worldId : null;
  const [timeline, setTimeline] = useState<TurnTimeline | null>(null);
  const [health, setHealth] = useState<StoryHealthReport | null>(null);

  useEffect(() => {
    if (!timelineTarget) { setTimeline(null); return; }
    let live = true;
    void turnTimeline(game.platform, timelineTarget).then((t) => { if (live) setTimeline(t); }).catch(() => {});
    return () => { live = false; };
  }, [game, timelineTarget]);

  useEffect(() => {
    if (!healthTarget) { setHealth(null); return; }
    let live = true;
    void storyHealthReport(game.platform, healthTarget, 20).then((h) => { if (live) setHealth(h); }).catch(() => {});
    return () => { live = false; };
  }, [game, healthTarget]);

  return (
    <Sheet title={title} onClose={onClose}>
      <UsageBreakdownContent
        total={total}
        background={background}
        prices={prices}
        note={note}
        devMode={devMode}
        timeline={timeline}
        health={health}
      />
    </Sheet>
  );
}
