// Quick inline lookup card for characters and codex entries tapped in story prose (R44 D1).
// Zero AI calls: reads current `WorldState` directly and offers 1-tap jumps to Character Panel,
// Codex, or AskSheet ("查一查").
import { useState } from "react";
import type { Card, Person } from "../../../engine/types";
import type { Tab } from "../../components/Panel";
import { Sheet } from "../../components/Sheet";

export type InspectedEntity =
  | { kind: "person"; person: Person; matchedText: string }
  | { kind: "card"; card: Card; matchedText: string };

const CARD_PREVIEW_CHARS = 220;

export function EntityLookupSheet({
  entity,
  onOpenPanel,
  onAsk,
  onClose,
}: {
  entity: InspectedEntity;
  onOpenPanel: (tab: Tab) => void;
  onAsk: (initialQuestion: string) => void;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

  if (entity.kind === "person") {
    const { person } = entity;
    const aliases = (person.aliases ?? []).map((a) => a.trim()).filter((a) => a && a !== person.name);
    return (
      <Sheet title={person.name} onClose={onClose}>
        <div className="entity-sheet">
          <div className="entity-sheet-meta">
            {person.role && <span className="tag">{person.role}</span>}
            <span className="tag">{person.attitude}</span>
            {!person.alive && <span className="tag">已故</span>}
            {aliases.length > 0 && <small className="muted">又称：{aliases.join("、")}</small>}
          </div>
          {person.origin && (
            <p className="bio-line m-0">
              <span>来历</span>
              {person.origin}
            </p>
          )}
          {person.notes ? (
            <p className="entity-sheet-prose">{person.notes}</p>
          ) : (
            !person.origin && <p className="muted m-0">还没有更多关于此人的近况记录。</p>
          )}
          <div className="row wrap gap-2">
            <button
              type="button"
              className="primary grow"
              onClick={() => {
                onClose();
                onOpenPanel("人物");
              }}
            >
              在角色面板里看
            </button>
            <button
              type="button"
              className="grow"
              onClick={() => {
                onClose();
                onAsk(`${person.name}是什么来历，和主角现在是什么关系？`);
              }}
            >
              查一查
            </button>
          </div>
        </div>
      </Sheet>
    );
  }

  const { card } = entity;
  const fullContent = card.content.trim();
  const isLong = fullContent.length > CARD_PREVIEW_CHARS;
  const shownContent = !expanded && isLong ? `${fullContent.slice(0, CARD_PREVIEW_CHARS)}…` : fullContent;
  const keys = (card.keys ?? []).map((k) => k.trim()).filter((k) => k && k !== card.name);

  return (
    <Sheet title={card.name} onClose={onClose}>
      <div className="entity-sheet">
        <div className="entity-sheet-meta">
          <span className="tag">{card.kind}</span>
          {card.pinned && <span className="codex-pin-badge">常驻</span>}
          {keys.length > 0 && <small className="muted">关联词：{keys.join("、")}</small>}
        </div>
        {shownContent ? (
          <div className="stack gap-1">
            <p className="entity-sheet-prose">{shownContent}</p>
            {isLong && (
              <button type="button" className="ghost small" onClick={() => setExpanded((v) => !v)}>
                {expanded ? "收起" : "展开全文"}
              </button>
            )}
          </div>
        ) : (
          <p className="muted m-0">这张设定卡还没有正文内容。</p>
        )}
        <div className="row wrap gap-2">
          <button
            type="button"
            className="primary grow"
            onClick={() => {
              onClose();
              onOpenPanel("设定");
            }}
          >
            打开设定集
          </button>
          <button
            type="button"
            className="grow"
            onClick={() => {
              onClose();
              onAsk(`关于「${card.name}」的设定细节是什么？`);
            }}
          >
            查一查
          </button>
        </div>
      </div>
    </Sheet>
  );
}
