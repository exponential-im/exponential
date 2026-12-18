/**
 * The project check's brief (feature "Project driver", Agent PRD D3/D4): a
 * compact snapshot of each project one desk drives, so that a check of ten
 * projects needs no read tools. Bounded: at most 30 open Actions and 20
 * activity rows per project. Data of the desk's workspace only.
 */

import type { PrismaClient } from "@prisma/client";

import { drivenProjectsWhere, loadDriverSchedule, localDate } from "./driven";

export const SNAPSHOT_MAX_ACTIONS = 30;
export const SNAPSHOT_MAX_ACTIVITY = 20;
const ACTIVITY_DAYS = 7;
const DECISIONS_MAX = 5;

const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

export interface DriverSnapshot {
  /** The driven projects' ids, in the order they appear in `text`. */
  projectIds: string[];
  text: string;
}

/**
 * The snapshot for the desk. `answered` adds questions answered since the
 * last check, so a check started by an answer applies it.
 */
export async function buildDriverSnapshot(
  db: PrismaClient,
  deskId: string,
  now: Date = new Date(),
): Promise<DriverSnapshot> {
  const desk = await db.projectDriverDesk.findUniqueOrThrow({
    where: { id: deskId },
    select: { userId: true, workspaceId: true, workspace: { select: { name: true } } },
  });
  const { tz } = await loadDriverSchedule(db, desk.userId);
  const today = localDate(now, tz);
  const since = new Date(now.getTime() - ACTIVITY_DAYS * 24 * 60 * 60 * 1000);

  const projects = await db.project.findMany({
    where: drivenProjectsWhere(desk),
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      description: true,
      endDate: true,
      nextActionDate: true,
      driver: {
        select: { nextMove: true, waitingOn: true, waitingOnText: true, waitingOnUserId: true, lastCheckedAt: true },
      },
      actions: {
        where: { status: "ACTIVE" },
        orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
        take: SNAPSHOT_MAX_ACTIONS,
        select: {
          id: true,
          name: true,
          dueDate: true,
          kanbanStatus: true,
          assignees: { select: { user: { select: { id: true, name: true, isAgent: true } } } },
        },
      },
      activities: {
        where: { changedAt: { gte: since } },
        orderBy: { changedAt: "desc" },
        take: SNAPSHOT_MAX_ACTIVITY,
        select: { type: true, fromValue: true, toValue: true, changedAt: true, changedBy: { select: { name: true } } },
      },
      decisions: {
        orderBy: { createdAt: "desc" },
        take: DECISIONS_MAX,
        select: { title: true, statement: true, status: true },
      },
    },
  });
  const projectIds = projects.map((p) => p.id);

  const questions = await db.driverQuestion.findMany({
    where: {
      userId: desk.userId,
      projectId: { in: projectIds },
      OR: [
        { status: { in: ["OPEN", "PARK_PROPOSED"] } },
        { status: { in: ["ANSWERED", "PARKED"] }, answeredAt: { gte: since } },
      ],
    },
    orderBy: { number: "asc" },
    select: { projectId: true, number: true, text: true, status: true, answer: true, answeredAt: true },
  });
  const work = await db.projectDriverWork.findMany({
    where: { projectId: { in: projectIds }, startedAt: { gte: since } },
    orderBy: { startedAt: "desc" },
    select: { projectId: true, runId: true, startedAt: true, action: { select: { id: true, name: true } } },
  });
  const runIds = work.map((w) => w.runId).filter((id): id is string => Boolean(id));
  const runs = runIds.length
    ? await db.agentRun.findMany({ where: { id: { in: runIds } }, select: { id: true, status: true, reviewedAt: true } })
    : [];
  const runById = new Map(runs.map((r) => [r.id, r]));
  const waitingIds = projects.map((p) => p.driver?.waitingOnUserId).filter((id): id is string => Boolean(id));
  const waitingUsers = waitingIds.length
    ? await db.user.findMany({ where: { id: { in: waitingIds } }, select: { id: true, name: true } })
    : [];
  const nameById = new Map(waitingUsers.map((u) => [u.id, u.name]));

  const blocks = projects.map((p) => {
    const wake = day(p.nextActionDate);
    const due = !p.driver?.nextMove || !wake || wake <= today;
    const lines = [
      `### ${p.name} (projectId ${p.id})`,
      due ? "Review this project today: its wake-up date has arrived, or it has no next move." : `Wake-up date: ${wake}. Keep the current next move unless something below changed it.`,
      p.description ? `Description: ${p.description.slice(0, 500)}` : "",
      p.endDate ? `End date: ${day(p.endDate)}.` : "",
      p.driver?.nextMove
        ? `Current next move: ${p.driver.nextMove} (waiting on ${p.driver.waitingOn ?? "nobody"}${
            p.driver.waitingOnUserId ? `: ${nameById.get(p.driver.waitingOnUserId) ?? "a member"}` : ""
          }${p.driver.waitingOnText ? `: ${p.driver.waitingOnText}` : ""}).`
        : "No next move yet.",
    ];
    lines.push(
      p.actions.length
        ? "Open Actions:\n" +
            p.actions
              .map((a) => {
                const who = a.assignees.map((x) => `${x.user.name ?? "?"}${x.user.isAgent ? " (Assistant)" : ""}`);
                return `- ${a.name} (actionId ${a.id})${a.dueDate ? `, due ${day(a.dueDate)}` : ""}${
                  a.kanbanStatus ? `, ${a.kanbanStatus}` : ""
                }, assigned to ${who.length ? who.join(", ") : "nobody"}`;
              })
              .join("\n")
        : "No open Actions.",
    );
    if (p.activities.length) {
      lines.push(
        `Activity, last ${ACTIVITY_DAYS} days:\n` +
          p.activities
            .map((a) => `- ${day(a.changedAt)} ${a.changedBy?.name ?? "someone"}: ${a.type}${a.toValue ? ` → ${a.toValue}` : ""}`)
            .join("\n"),
      );
    }
    if (p.decisions.length) {
      lines.push("Recent Decisions:\n" + p.decisions.map((d) => `- ${d.title ?? d.statement} (${d.status})`).join("\n"));
    }
    // An answer is news until the first check after it has run.
    const checkedAt = p.driver?.lastCheckedAt ?? null;
    const qs = questions.filter(
      (q) =>
        q.projectId === p.id &&
        (!["ANSWERED", "PARKED"].includes(q.status) || !checkedAt || !q.answeredAt || q.answeredAt > checkedAt),
    );
    if (qs.length) {
      lines.push(
        "Questions to the DRI:\n" +
          qs
            .map((q) =>
              q.status === "ANSWERED"
                ? `- Q${q.number} ${q.text} — answered: ${q.answer ?? ""}. Apply this answer.`
                : q.status === "PARKED"
                  ? `- Q${q.number} ${q.text} — parked by the DRI. Do not ask it again; plan around it.`
                  : `- Q${q.number} ${q.text} — still open. Do not ask it again.`,
            )
            .join("\n"),
      );
    }
    const ws = work.filter((w) => w.projectId === p.id);
    if (ws.length) {
      lines.push(
        "Your recent work here:\n" +
          ws
            .map((w) => {
              const run = w.runId ? runById.get(w.runId) : undefined;
              const state = run ? `${run.status}${run.status === "SUCCEEDED" && !run.reviewedAt ? ", not reviewed" : ""}` : "not started";
              return `- ${day(w.startedAt)} ${w.action.name} (actionId ${w.action.id}): ${state}`;
            })
            .join("\n"),
      );
    }
    return lines.filter(Boolean).join("\n");
  });

  const header = [
    `Today is ${today}. These are the projects you drive in the workspace "${desk.workspace.name}".`,
  ];
  return {
    projectIds,
    text: [...header, ...(blocks.length ? blocks : ["You drive no projects in this workspace now."])].join("\n\n"),
  };
}

/**
 * The project check's rules (Agent PRD D4). The server enforces the limits as
 * well (`plan.ts`, `work.ts`); the rules keep the model inside them.
 */
export function driverCheckRules(workspaceName: string): string {
  return [
    "This is your morning project check. You keep these projects moving for their DRI, who is your owner.",
    `Use data from the workspace "${workspaceName}" only.`,
    "Set exactly one next move for each project, who it waits on (DRI, MEMBER, OUTSIDE or ASSISTANT) and a wake-up date between tomorrow and 30 days ahead.",
    "If the next move is work you can do, start at most one piece of work for each project with start-driver-work. Never start work on an Action assigned to someone other than the DRI.",
    "Ask the DRI at most three questions in total, ranked 1 (most important) to 3. Each has a short recommendation. Ask only what you cannot decide yourself. Do not repeat an open question.",
    "Never send a message to anyone. Never complete, cancel or delete anything.",
    "End with record-driver-plan, then finish-run.",
  ].join(" ");
}
