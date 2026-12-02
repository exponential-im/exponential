import { describe, it, expect } from "vitest";
import { rangeReportCsv } from "../rangeCsv";

describe("rangeReportCsv", () => {
  it("turns a cell that starts like a formula into literal text", () => {
    const csv = rangeReportCsv(
      {
        days: [
          {
            dayStart: new Date(2026, 10, 29),
            attentionMinutes: 10,
            sessionMinutes: 10,
            agentRunMinutes: 0,
            proposedCount: 0,
            actions: [{ actionId: "a", minutes: 10, sessionMinutes: 10 }],
          },
        ],
        byAction: [
          {
            actionId: "a",
            name: '=HYPERLINK("http://x","y")',
            workspaceId: null,
            minutes: 10,
            sessionMinutes: 10,
            agentRunMinutes: 0,
            productId: null,
            productName: null,
            projectId: null,
            projectName: "@sum",
            ticket: null,
          },
        ],
      },
      new Map(),
    );
    expect(csv.split("\n")[1]).toBe('2026-11-29,,,\'@sum,,"\'=HYPERLINK(""http://x"",""y"")",10,10');
  });

  it("writes one row per day and action, quoting commas", () => {
    const csv = rangeReportCsv(
      {
        days: [
          {
            dayStart: new Date(2026, 10, 29),
            attentionMinutes: 80,
            sessionMinutes: 240,
            agentRunMinutes: 0,
            proposedCount: 0,
            actions: [{ actionId: "a", minutes: 80, sessionMinutes: 240 }],
          },
        ],
        byAction: [
          {
            actionId: "a",
            name: "Fix import, again",
            workspaceId: "ws1",
            minutes: 80,
            sessionMinutes: 240,
            agentRunMinutes: 0,
            productId: null,
            productName: "CLEAR",
            projectId: "p",
            projectName: "Pipeline",
            ticket: { id: "t", number: 153, shortId: null, title: "Airflow" },
          },
        ],
      },
      new Map([["ws1", "CLEAR"]]),
    );
    expect(csv.split("\n")[1]).toBe('2026-11-29,CLEAR,CLEAR,Pipeline,153 Airflow,"Fix import, again",80,240');
  });
});
