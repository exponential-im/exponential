"use client";

import { useEffect, useState } from "react";
import { NumberInput, Tooltip, UnstyledButton } from "@mantine/core";
import { IconEye, IconLock, IconRefresh } from "@tabler/icons-react";
import type { PropertyDef } from "~/lib/databases/schema";
import type { PropertyValue } from "~/lib/databases/properties";
import { displayValue, type DisplayContext } from "~/lib/databases/display";
import { progressText, summarise, type SealedCellView } from "~/lib/databases/rounds";
import { Pill } from "~/app/_components/ui";
import { SelectCell } from "../cells/SelectCell";
import styles from "../DatabaseBlock.module.css";

/** What the block knows about one sealed cell: the round's rules, the row, the cell as the viewer may see it. */
export interface SealedCellContext {
  roundId: string;
  roundName: string;
  viewerId: string;
  anonymous: boolean;
  answeredBy: "each" | "person";
  afterReveal: "LOCK" | "CHANGE";
  revealScope: "ROW" | "ROUND";
  closed: boolean;
  canManage: boolean;
  /** The first sealed column of the round carries the row's Reveal / Vote again action. */
  showRowActions: boolean;
  cell: SealedCellView;
}

interface SealedCellProps {
  def: PropertyDef;
  ctx: SealedCellContext;
  display: DisplayContext;
  onAnswer: (value: unknown) => void;
  onRevealRow?: () => void;
  onRevote?: () => void;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase() : name.slice(0, 2);
}

/** Your own answer, editable: a number field or the select picker. */
function AnswerEditor({ def, value, onCommit }: { def: PropertyDef; value: PropertyValue | null | undefined; onCommit: (v: unknown) => void }) {
  const [draft, setDraft] = useState<string | number>(typeof value === "number" ? value : "");
  useEffect(() => setDraft(typeof value === "number" ? value : ""), [value]);
  if (def.type === "select") {
    return (
      <SelectCell
        def={def}
        value={typeof value === "string" ? value : null}
        editable
        onCommit={(next) => onCommit(next)}
      />
    );
  }
  const commit = () => {
    const next = draft === "" ? null : Number(draft);
    if (next === (typeof value === "number" ? value : null)) return;
    onCommit(next);
  };
  return (
    <NumberInput
      size="xs"
      variant="unstyled"
      hideControls
      placeholder="Your answer"
      aria-label={`Your answer for ${def.name}`}
      value={draft}
      onChange={setDraft}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") commit();
      }}
      onClick={(e) => e.stopPropagation()}
    />
  );
}

/**
 * A sealed cell (ADR-0092). Before the reveal it shows the viewer's own
 * answer (editable, "only you can see this") or a lock with who has answered;
 * after it, every answer as a chip with the average. It never shows another
 * person's value before the reveal: the server does not send one.
 */
export function SealedCell({ def, ctx, display, onAnswer, onRevealRow, onRevote }: SealedCellProps) {
  const { cell } = ctx;
  const name = (id: string) => display.personName?.(id) ?? "Someone";
  const canChangeAfter = ctx.afterReveal === "CHANGE" && !ctx.closed && cell.isMine;

  const rowAction =
    ctx.showRowActions && ctx.canManage && !ctx.closed && ctx.revealScope === "ROW" ? (
      cell.revealed ? (
        onRevote ? (
          <Tooltip label="Vote again on this row" withinPortal>
            <UnstyledButton className={styles.sealedAction} aria-label="Vote again" onClick={(e) => { e.stopPropagation(); onRevote(); }}>
              <IconRefresh size={14} stroke={1.5} />
            </UnstyledButton>
          </Tooltip>
        ) : null
      ) : onRevealRow ? (
        <Tooltip label="Reveal this row now" withinPortal>
          <UnstyledButton className={styles.sealedAction} aria-label="Reveal row" onClick={(e) => { e.stopPropagation(); onRevealRow(); }}>
            <IconEye size={14} stroke={1.5} />
          </UnstyledButton>
        </Tooltip>
      ) : null
    ) : null;

  if (!cell.revealed) {
    if (cell.isMine && !ctx.closed) {
      return (
        <span className={styles.sealedCell} data-state="mine">
          <Tooltip label="Only you can see this until the reveal" withinPortal>
            <IconLock size={14} stroke={1.5} className={styles.sealedIcon} aria-label="Sealed" />
          </Tooltip>
          <span className={styles.sealedEditor}>
            <AnswerEditor def={def} value={cell.mine} onCommit={onAnswer} />
          </span>
          {rowAction}
        </span>
      );
    }
    let label: string;
    if (cell.expectedCount === 0) label = "No one to answer";
    else if (ctx.answeredBy === "person" && !ctx.anonymous && cell.expectedCount === 1) {
      const who = cell.answeredBy?.[0] ?? cell.waitingFor?.[0];
      label = who ? (cell.answeredCount === 1 ? `${name(who)} answered` : `Waiting for ${name(who)}`) : "Sealed";
    } else {
      label = progressText(cell.answeredCount, cell.expectedCount);
    }
    const title =
      !ctx.anonymous && cell.waitingFor && cell.waitingFor.length > 0
        ? `Waiting for ${cell.waitingFor.map(name).join(", ")}`
        : `Sealed in ${ctx.roundName}`;
    return (
      <span className={styles.sealedCell} data-state="sealed" title={title}>
        <IconLock size={14} stroke={1.5} className={styles.sealedIcon} aria-hidden />
        <span className={styles.sealedText}>{label}</span>
        {ctx.answeredBy === "each" && cell.expectedCount > 0 ? (
          <span className={styles.sealedDots} aria-hidden>
            {Array.from({ length: cell.expectedCount }, (_, i) => (
              <span key={i} className={styles.sealedDot} data-filled={i < cell.answeredCount ? "true" : "false"} />
            ))}
          </span>
        ) : null}
        {rowAction}
      </span>
    );
  }

  // Revealed.
  const answers = cell.answers ?? [];
  const stats = answers.length > 1 ? summarise(def, answers.map((a) => a.value)) : null;
  // When you may still change yours, it is the editor; the chips are everyone else's.
  const shown = canChangeAfter && !ctx.anonymous ? answers.filter((a) => a.userId !== ctx.viewerId) : answers;
  return (
    <span className={styles.sealedCell} data-state="revealed">
      {canChangeAfter ? (
        <span className={styles.sealedEditor}>
          <AnswerEditor def={def} value={cell.mine} onCommit={onAnswer} />
        </span>
      ) : null}
      {shown.map((a, i) => {
        const value = displayValue(def, a.value, display);
        const was = a.was !== undefined ? displayValue(def, a.was, display) : null;
        const who = a.userId ? name(a.userId) : null;
        return (
          <Pill
            key={a.userId ?? i}
            size="xs"
            tone={a.userId !== undefined && a.userId === ctx.viewerId ? "brand" : "neutral"}
            title={`${who ? `${who}: ` : ""}${value}${was !== null ? ` (was ${was})` : ""}`}
          >
            {who && ctx.answeredBy === "each" ? `${initials(who)} ` : ""}
            {value}
            {was !== null ? <span className={styles.sealedWas}>was {was}</span> : null}
          </Pill>
        );
      })}
      {answers.length === 0 ? <span className={styles.sealedText}>No answer</span> : null}
      {stats && ctx.answeredBy === "each" ? (
        <span className={styles.sealedStats}>
          avg {stats.average}
          {stats.spread > 0 ? ` · spread ${stats.spread}` : ""}
        </span>
      ) : null}
      {rowAction}
    </span>
  );
}
