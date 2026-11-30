/**
 * "Where the work goes" on the Metrics page: tickets, points and logged time
 * grouped by label (or by Pillar), for a pie chart.
 *
 * A ticket with several labels has its weight **split evenly** across them, so
 * the slices add up to the real total and a pie reads as parts of one whole.
 * Each slice also carries the raw count of tickets tagged with it, which is
 * what the legend shows next to the share.
 *
 * Pure — the service loads the rows, this file does the arithmetic.
 */

/** The ticket states that count as work someone started or finished. */
export const WORKED_TICKET_STATUSES = [
  "IN_PROGRESS",
  "BLOCKED",
  "QA",
  "DONE",
  "DEPLOYED",
] as const;

export interface BreakdownTag {
  id: string;
  name: string;
  /** Semantic colour key (`Tag.color`, e.g. "avatar-red"). */
  color: string;
  /** "pillar" for a Pillar (ADR-0086); null or "label" for a label. */
  category: string | null;
}

export interface BreakdownTicket {
  id: string;
  points: number | null;
  /** False for tickets that only appear because time was logged on them. */
  counted: boolean;
  tags: BreakdownTag[];
}

export interface BreakdownTimeEntry {
  ticketId: string;
  minutes: number;
}

export interface BreakdownSlice {
  /** Null for the "no label" / "no Pillar" slice. */
  tagId: string | null;
  name: string;
  color: string | null;
  /** Ticket share, split across a ticket's labels (fractional). */
  tickets: number;
  points: number;
  minutes: number;
  /** Counted tickets carrying this label at all, unsplit. */
  taggedTickets: number;
  /** Tickets carrying this label with logged time, unsplit (any ticket). */
  timedTickets: number;
}

export interface BreakdownTotals {
  tickets: number;
  points: number;
  minutes: number;
}

export interface LabelBreakdown {
  slices: BreakdownSlice[];
  totals: BreakdownTotals;
  /** Counted tickets that carry two or more tags of this dimension. */
  multiTaggedTickets: number;
}

export interface LabelBreakdownResult {
  labels: LabelBreakdown;
  pillars: LabelBreakdown;
}

const PILLAR = "pillar";

function isPillar(tag: BreakdownTag): boolean {
  return tag.category === PILLAR;
}

function breakdownFor(
  tickets: BreakdownTicket[],
  minutesByTicket: Map<string, number>,
  pick: (tag: BreakdownTag) => boolean,
  untaggedName: string,
): LabelBreakdown {
  const slices = new Map<string | null, BreakdownSlice>();
  const sliceFor = (tag: BreakdownTag | null): BreakdownSlice => {
    const key = tag?.id ?? null;
    let slice = slices.get(key);
    if (!slice) {
      slice = {
        tagId: key,
        name: tag?.name ?? untaggedName,
        color: tag?.color ?? null,
        tickets: 0,
        points: 0,
        minutes: 0,
        taggedTickets: 0,
        timedTickets: 0,
      };
      slices.set(key, slice);
    }
    return slice;
  };

  const totals: BreakdownTotals = { tickets: 0, points: 0, minutes: 0 };
  let multiTaggedTickets = 0;

  for (const ticket of tickets) {
    const tags = dedupeById(ticket.tags.filter(pick));
    const minutes = minutesByTicket.get(ticket.id) ?? 0;
    const points = ticket.counted ? (ticket.points ?? 0) : 0;
    const count = ticket.counted ? 1 : 0;
    if (count === 0 && minutes === 0) continue;

    totals.tickets += count;
    totals.points += points;
    totals.minutes += minutes;
    if (count && tags.length > 1) multiTaggedTickets += 1;

    const targets: (BreakdownTag | null)[] = tags.length > 0 ? tags : [null];
    const share = 1 / targets.length;
    for (const tag of targets) {
      const slice = sliceFor(tag);
      slice.tickets += count * share;
      slice.points += points * share;
      slice.minutes += minutes * share;
      slice.taggedTickets += count;
      if (minutes > 0) slice.timedTickets += 1;
    }
  }

  // Biggest first by tickets, then time; the untagged slice always last.
  const ordered = [...slices.values()].sort((a, b) => {
    if (a.tagId == null) return 1;
    if (b.tagId == null) return -1;
    return (
      b.tickets - a.tickets ||
      b.minutes - a.minutes ||
      a.name.localeCompare(b.name)
    );
  });

  return { slices: ordered, totals, multiTaggedTickets };
}

function dedupeById(tags: BreakdownTag[]): BreakdownTag[] {
  const seen = new Set<string>();
  return tags.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
}

/**
 * Group tickets and the time logged on them by label and by Pillar.
 *
 * `tickets` must include every ticket a time entry points at (pass those with
 * `counted: false` when they are outside the ticket scope, e.g. still in the
 * backlog) so their minutes land on the right label.
 */
export function computeLabelBreakdown(
  tickets: BreakdownTicket[],
  timeEntries: BreakdownTimeEntry[],
): LabelBreakdownResult {
  const minutesByTicket = new Map<string, number>();
  for (const entry of timeEntries) {
    if (entry.minutes <= 0) continue;
    minutesByTicket.set(
      entry.ticketId,
      (minutesByTicket.get(entry.ticketId) ?? 0) + entry.minutes,
    );
  }

  return {
    labels: breakdownFor(tickets, minutesByTicket, (t) => !isPillar(t), "No label"),
    pillars: breakdownFor(tickets, minutesByTicket, isPillar, "No Pillar"),
  };
}

export interface TrendCycle {
  id: string;
  name: string;
  startDate: Date | null;
  endDate: Date | null;
}

export interface LabelTrendPoint extends LabelBreakdownResult {
  cycleId: string;
  cycleName: string;
  startDate: Date | null;
  endDate: Date | null;
}

/**
 * The same breakdown, once per cycle, for the line view of "Where the work
 * goes". A ticket — and the time logged on it — lands in its own cycle.
 * Tickets with no cycle, or in a cycle not listed, are left out.
 */
export function computeLabelTrend(
  cycles: TrendCycle[],
  tickets: (BreakdownTicket & { cycleId: string | null })[],
  timeEntries: BreakdownTimeEntry[],
): LabelTrendPoint[] {
  const cycleByTicket = new Map<string, string>();
  const ticketsByCycle = new Map<string, BreakdownTicket[]>();
  for (const t of tickets) {
    if (!t.cycleId) continue;
    cycleByTicket.set(t.id, t.cycleId);
    const list = ticketsByCycle.get(t.cycleId) ?? [];
    list.push(t);
    ticketsByCycle.set(t.cycleId, list);
  }
  const entriesByCycle = new Map<string, BreakdownTimeEntry[]>();
  for (const e of timeEntries) {
    const cycleId = cycleByTicket.get(e.ticketId);
    if (!cycleId) continue;
    const list = entriesByCycle.get(cycleId) ?? [];
    list.push(e);
    entriesByCycle.set(cycleId, list);
  }

  return cycles.map((c) => ({
    cycleId: c.id,
    cycleName: c.name,
    startDate: c.startDate,
    endDate: c.endDate,
    ...computeLabelBreakdown(ticketsByCycle.get(c.id) ?? [], entriesByCycle.get(c.id) ?? []),
  }));
}
