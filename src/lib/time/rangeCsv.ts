import { format } from "date-fns";
import type { RangeReport } from "~/server/services/timeEntry/rangeReport";

const HEADER = [
  "date",
  "workspace",
  "product",
  "project",
  "ticket",
  "action",
  "calendar_minutes",
  "session_minutes",
];

function cell(value: string | number | null | undefined): string {
  let s = value === null || value === undefined ? "" : String(value);
  // Names can carry text an agent read elsewhere: a leading = + - @ (or tab /
  // CR) would run as a formula in a spreadsheet, so make it literal text.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * The range report as CSV, one row per day and Action (ticket 1033 icy.mango,
 * criterion 4): what gets sent to a client. Calendar minutes are the Action's
 * overlap-split share of the day, so the column sums to the report's total.
 */
export function rangeReportCsv(
  report: Pick<RangeReport, "days" | "byAction">,
  workspaceNames: Map<string, string>,
): string {
  const actions = new Map(report.byAction.map((a) => [a.actionId, a]));
  const lines = [HEADER.join(",")];
  for (const day of report.days) {
    for (const row of day.actions) {
      const a = actions.get(row.actionId);
      lines.push(
        [
          format(new Date(day.dayStart), "yyyy-MM-dd"),
          a?.workspaceId ? (workspaceNames.get(a.workspaceId) ?? a.workspaceId) : "",
          a?.productName,
          a?.projectName,
          a?.ticket ? `${a.ticket.number} ${a.ticket.title}` : "",
          a?.name,
          row.minutes,
          row.sessionMinutes,
        ]
          .map(cell)
          .join(","),
      );
    }
  }
  return lines.join("\n") + "\n";
}
