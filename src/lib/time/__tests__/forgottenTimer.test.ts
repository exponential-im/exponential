import { describe, it, expect } from "vitest";
import { flagForgottenTimers, judgeForgottenTimer } from "../forgottenTimer";

const at = (h: number, m: number) => new Date(2026, 8, 11, h, m);
const entry = (id: string, source: string, start: Date, end: Date | null) => ({
  id,
  source,
  startedAt: start,
  endedAt: end,
});

describe("flagForgottenTimers", () => {
  it("flags a manual entry ending more than 60 minutes after the day's last other activity", () => {
    const flagged = flagForgottenTimers([
      entry("agent", "claude-desktop", at(9, 0), at(10, 30)),
      entry("timer", "plugin", at(10, 0), at(11, 31)), // 61 min past 10:30
    ]);
    expect([...flagged]).toEqual(["timer"]);
  });

  it("exactly 60 minutes is not flagged", () => {
    const flagged = flagForgottenTimers([
      entry("agent", "claude-desktop", at(9, 0), at(10, 30)),
      entry("timer", "manual", at(10, 0), at(11, 30)),
    ]);
    expect(flagged.size).toBe(0);
  });

  it("never flags proposed or agent-run entries, only manual ones", () => {
    const flagged = flagForgottenTimers([
      entry("manual", "manual", at(9, 0), at(9, 30)),
      entry("late-agent", "claude-desktop", at(9, 0), at(13, 0)),
      entry("late-run", "agent-run", at(9, 0), at(14, 0)),
    ]);
    expect(flagged.size).toBe(0);
  });

  it("ignores running entries and needs a second completed entry as reference", () => {
    expect(flagForgottenTimers([entry("only", "plugin", at(9, 0), at(18, 0))]).size).toBe(0);
    expect(
      flagForgottenTimers([
        entry("only", "plugin", at(9, 0), at(18, 0)),
        entry("running", "plugin", at(17, 0), null),
      ]).size,
    ).toBe(0);
  });

  it("uses the latest other end, not the earliest", () => {
    const flagged = flagForgottenTimers([
      entry("a", "claude-desktop", at(9, 0), at(9, 30)),
      entry("b", "claude-desktop", at(12, 0), at(12, 45)),
      entry("timer", "plugin", at(11, 0), at(13, 40)), // 55 min past 12:45
    ]);
    expect(flagged.size).toBe(0);
  });
});

describe("judgeForgottenTimer (decision 2026-11-29)", () => {
  const ms = (h: number, m: number) => at(h, m).getTime();
  const span = (id: string, actionId: string, source: string, s: number, e: number) => ({
    id,
    actionId,
    source,
    startMs: s,
    endMs: e,
  });
  // 17:00 → 08:40 next day, like the Timer on 24 Nov.
  const overnight = span("timer", "notion", "plugin", ms(17, 0), ms(17, 0) + 15 * 60 * 60_000 + 40 * 60_000);

  it("a Timer through an overnight quiet stretch is forgotten and stops at the first switch", () => {
    const verdict = judgeForgottenTimer(overnight, [
      overnight,
      span("chat", "clear", "claude-desktop", ms(17, 30), ms(18, 15)),
      span("later", "geo", "claude-desktop", ms(20, 0), ms(21, 0)),
    ]);
    expect(verdict).toEqual({ forgotten: true, cutoffMs: ms(17, 30) });
  });

  it("work on the Timer's own Action is not a switch", () => {
    const verdict = judgeForgottenTimer(overnight, [
      span("same", "notion", "claude-desktop", ms(17, 10), ms(17, 40)),
      span("other", "clear", "claude-desktop", ms(19, 0), ms(19, 30)),
    ]);
    expect(verdict.cutoffMs).toBe(ms(19, 0));
  });

  it("agent-run time is not a switch (nobody was at the keyboard)", () => {
    const verdict = judgeForgottenTimer(overnight, [span("run", "clear", "agent-run", ms(18, 0), ms(19, 0))]);
    expect(verdict).toEqual({ forgotten: true, cutoffMs: null });
  });

  it("a busy 4-hour Timer with no 3-hour quiet stretch is not forgotten", () => {
    const meeting = span("m", "mtg", "plugin", ms(9, 0), ms(13, 0));
    const verdict = judgeForgottenTimer(meeting, [
      span("a", "clear", "claude-desktop", ms(10, 0), ms(10, 20)),
      span("b", "clear", "claude-desktop", ms(12, 0), ms(12, 10)),
    ]);
    expect(verdict).toEqual({ forgotten: false, cutoffMs: null });
  });

  it("a short Timer is never forgotten by this rule", () => {
    const short = span("s", "mtg", "manual", ms(9, 0), ms(10, 0));
    expect(judgeForgottenTimer(short, []).forgotten).toBe(false);
  });
});
