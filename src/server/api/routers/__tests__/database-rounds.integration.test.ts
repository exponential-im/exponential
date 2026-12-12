/**
 * Sealed answers against a real Postgres (ADR-0092): nobody sees an answer
 * before everybody sees it — not the other people in the round, not a
 * reader of the page, not an admin, not the Markdown or `listRows` — and the
 * reveal, change-after-reveal, Vote again, deadline and the guards on the
 * ordinary write path behave as the ADR says.
 */
import { describe, it, expect, beforeEach } from "vitest";

import { getTestDb } from "~/test/test-db";
import { createTestCaller } from "~/test/trpc-helpers";
import { createUser, createWorkspace, addWorkspaceMember, createKnowledgePage } from "~/test/factories";

type Db = ReturnType<typeof getTestDb>;

async function setup(db: Db, slug: string) {
  const owner = await createUser(db);
  const member = await createUser(db);
  const viewer = await createUser(db);
  const admin = await createUser(db);
  const ws = await createWorkspace(db, { ownerId: owner.id, slug });
  await addWorkspaceMember(db, ws.id, member.id, "member");
  await addWorkspaceMember(db, ws.id, viewer.id, "viewer");
  await addWorkspaceMember(db, ws.id, admin.id, "admin");
  const page = await createKnowledgePage(db, { createdById: owner.id, workspaceId: ws.id, title: "Sealed", body: "# Sealed" });
  return { owner, member, viewer, admin, ws, page };
}

/** Put the database's marker in its page body, so the page's Markdown carries the table. */
async function placeMarker(db: Db, ownerId: string, pageId: string, marker: string) {
  const { docVersion } = await db.knowledgePage.findUniqueOrThrow({ where: { id: pageId }, select: { docVersion: true } });
  await createTestCaller(ownerId).page.update({ id: pageId, body: `# Sealed\n\n${marker}`, baseVersion: docVersion });
}

describe("sealed answers", () => {
  let db: Db;
  beforeEach(() => {
    db = getTestDb();
  });

  it("planning poker: row by row, locked, Vote again — and nobody else sees an answer first", async () => {
    const { owner, member, viewer, admin, page } = await setup(db, "sealed-poker");
    const asOwner = createTestCaller(owner.id);
    const asViewer = createTestCaller(viewer.id);
    const asMember = createTestCaller(member.id);
    const asAdmin = createTestCaller(admin.id);

    const database = await asOwner.database.create({ pageId: page.id, name: "Estimates" });
    const { property: points } = await asOwner.database.addProperty({
      id: database.id,
      name: "Points",
      type: "select",
      options: [{ name: "2" }, { name: "3" }, { name: "8" }, { name: "13" }],
    });
    const opt = (name: string) => points.options!.find((o) => o.name === name)!.id;
    const login = await asOwner.database.createRow({ id: database.id, values: { Name: "Login" } });
    await placeMarker(db, owner.id, page.id, database.marker);

    // A viewer can answer: an answer is not an edit to the page.
    const round = await asOwner.database.createRound({
      id: database.id,
      name: "Sprint 12",
      sealed: [{ propertyId: points.id, answeredBy: { kind: "each" } }],
      memberIds: [owner.id, viewer.id],
      revealScope: "ROW",
      afterReveal: "LOCK",
    });
    expect(round.rowCount).toBe(1);

    await asViewer.database.answer({ roundId: round.id, rowId: login.id, propertyId: points.id, value: opt("13") });

    // The viewer sees their own answer.
    const mine = (await asViewer.database.getRounds({ id: database.id })).rounds[0]!.rows[login.id]!.cells[points.id]!;
    expect(mine).toMatchObject({ mine: opt("13"), answeredCount: 1, expectedCount: 2, revealed: false });

    // Nobody else does: the starter, a member not in the round, an admin.
    for (const caller of [asOwner, asMember, asAdmin]) {
      const seen = await caller.database.getRounds({ id: database.id });
      expect(JSON.stringify(seen)).not.toContain(opt("13"));
      expect(seen.rounds[0]!.rows[login.id]!.cells[points.id]!.answeredCount).toBe(1);
    }
    // Nor do listRows or the page's Markdown.
    const listed = await asAdmin.database.listRows({ id: database.id });
    expect(listed.rows.find((r) => r.id === login.id)!.values[points.id]).toBeUndefined();
    const md = await asAdmin.page.get({ id: page.id, format: "markdown" });
    expect(md.body).toContain("Sealed · 1 of 2 answered");
    expect(md.body).not.toContain("13");
    const rowMd = await asAdmin.page.get({ id: login.id, format: "markdown" });
    expect(rowMd.body).toContain("**Points:** Sealed · 1 of 2 answered");

    // The ordinary write path can't touch a sealed property.
    await expect(asOwner.database.updateRow({ rowId: login.id, values: { Points: opt("3") } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(asOwner.database.createRow({ id: database.id, values: { Name: "X", Points: opt("3") } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(asOwner.database.removeProperty({ id: database.id, propertyId: points.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(asOwner.database.updateProperty({ id: database.id, propertyId: points.id, type: "text" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // Someone not in the round can't answer.
    await expect(asMember.database.answer({ roundId: round.id, rowId: login.id, propertyId: points.id, value: opt("2") })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // The last answer reveals the row, for everyone at once.
    const effect = await asOwner.database.answer({ roundId: round.id, rowId: login.id, propertyId: points.id, value: opt("3") });
    expect(effect.revealedRowIds).toEqual([login.id]);
    const revealed = (await asMember.database.getRounds({ id: database.id })).rounds[0]!.rows[login.id]!;
    expect(revealed.revealed).toBe(true);
    expect(revealed.cells[points.id]!.answers).toEqual(
      expect.arrayContaining([
        { userId: viewer.id, value: opt("13") },
        { userId: owner.id, value: opt("3") },
      ]),
    );
    const after = await asAdmin.page.get({ id: page.id, format: "markdown" });
    expect(after.body).toContain("(avg 8)");

    // Locked after the reveal; Vote again is the starter's or the page owner's.
    await expect(asViewer.database.answer({ roundId: round.id, rowId: login.id, propertyId: points.id, value: opt("8") })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(asViewer.database.revoteRow({ roundId: round.id, rowId: login.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await asOwner.database.revoteRow({ roundId: round.id, rowId: login.id });
    const second = (await asOwner.database.getRounds({ id: database.id })).rounds[0]!.rows[login.id]!;
    expect(second).toMatchObject({ attempt: 2, revealed: false });
    expect(second.cells[points.id]).toMatchObject({ answeredCount: 0, mine: null });

    // A row added mid-round joins it.
    const signup = await asOwner.database.createRow({ id: database.id, values: { Name: "Signup" } });
    expect((await asOwner.database.getRounds({ id: database.id })).rounds[0]!.rows[signup.id]).toBeDefined();
  });

  it("meant vs landed: answered by the person a column names, revealed on Submit, can change", async () => {
    const { owner, member, admin, page } = await setup(db, "sealed-meant");
    const asOwner = createTestCaller(owner.id);
    const asMember = createTestCaller(member.id);
    const asAdmin = createTestCaller(admin.id);

    const database = await asOwner.database.create({ pageId: page.id, name: "Messages" });
    const { property: from } = await asOwner.database.addProperty({ id: database.id, name: "From", type: "person" });
    const { property: to } = await asOwner.database.addProperty({ id: database.id, name: "To", type: "person" });
    const { property: meant } = await asOwner.database.addProperty({ id: database.id, name: "Meant", type: "number" });
    const { property: landed } = await asOwner.database.addProperty({ id: database.id, name: "Landed", type: "number" });
    const message = await asOwner.database.createRow({
      id: database.id,
      values: { Name: "Monday note", From: [owner.id], To: [member.id] },
    });

    const round = await asOwner.database.createRound({
      id: database.id,
      name: "Week 50",
      sealed: [
        { propertyId: meant.id, answeredBy: { kind: "person", propertyId: from.id } },
        { propertyId: landed.id, answeredBy: { kind: "person", propertyId: to.id } },
      ],
      memberIds: [owner.id, member.id],
      revealScope: "ROUND",
      afterReveal: "CHANGE",
    });

    // Only the person the row names may answer a cell.
    await expect(asMember.database.answer({ roundId: round.id, rowId: message.id, propertyId: meant.id, value: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await asOwner.database.answer({ roundId: round.id, rowId: message.id, propertyId: meant.id, value: 4 });
    await asMember.database.answer({ roundId: round.id, rowId: message.id, propertyId: landed.id, value: 2 });

    // Once someone has answered, who answers is fixed until the reveal.
    await expect(asOwner.database.updateRow({ rowId: message.id, values: { From: [member.id] } })).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // All answered, but not revealed until everyone submits.
    await asOwner.database.submitRound({ roundId: round.id });
    let rows = await asAdmin.database.listRows({ id: database.id });
    expect(rows.rows[0]!.values[meant.id]).toBeUndefined();
    expect(rows.rows[0]!.values[landed.id]).toBeUndefined();
    const ownerView = (await asOwner.database.getRounds({ id: database.id })).rounds[0]!;
    expect(ownerView.rows[message.id]!.cells[landed.id]).toMatchObject({ answeredCount: 1, isMine: false });
    expect(ownerView.rows[message.id]!.cells[landed.id]!.answers).toBeUndefined();

    const effect = await asMember.database.submitRound({ roundId: round.id });
    expect(effect.revealedRowIds).toEqual([message.id]);
    rows = await asAdmin.database.listRows({ id: database.id });
    expect(rows.rows[0]!.values).toMatchObject({ [meant.id]: 4, [landed.id]: 2 });

    // Change after the reveal: the new value lands in the row, the first is kept.
    await asOwner.database.answer({ roundId: round.id, rowId: message.id, propertyId: meant.id, value: 3 });
    rows = await asAdmin.database.listRows({ id: database.id });
    expect(rows.rows[0]!.values[meant.id]).toBe(3);
    const changed = (await asMember.database.getRounds({ id: database.id })).rounds[0]!.rows[message.id]!.cells[meant.id]!;
    expect(changed.answers).toEqual([{ userId: owner.id, value: 3, was: 4 }]);

    // While the round is open the row's sealed cells are written only through it; after Close, as normal.
    await expect(asOwner.database.updateRow({ rowId: message.id, values: { Meant: 5 } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(asMember.database.closeRound({ roundId: round.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await asOwner.database.closeRound({ roundId: round.id });
    await asOwner.database.updateRow({ rowId: message.id, values: { Meant: 5 } });
    await expect(asOwner.database.answer({ roundId: round.id, rowId: message.id, propertyId: meant.id, value: 1 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("an anonymous retro round shows counts, and a passed deadline reveals what is in", async () => {
    const { owner, member, viewer, page } = await setup(db, "sealed-retro");
    const asOwner = createTestCaller(owner.id);
    const asMember = createTestCaller(member.id);

    const database = await asOwner.database.create({ pageId: page.id, name: "Retro" });
    const { property: votes } = await asOwner.database.addProperty({ id: database.id, name: "Votes", type: "number" });
    const item = await asOwner.database.createRow({ id: database.id, values: { Name: "Flaky CI" } });

    const round = await asOwner.database.createRound({
      id: database.id,
      name: "Retro votes",
      sealed: [{ propertyId: votes.id, answeredBy: { kind: "each" } }],
      memberIds: [owner.id, member.id, viewer.id],
      revealScope: "ROUND",
      afterReveal: "LOCK",
      anonymous: true,
      closesAt: new Date(Date.now() + 60_000),
    });
    await asMember.database.answer({ roundId: round.id, rowId: item.id, propertyId: votes.id, value: 2 });
    await asMember.database.submitRound({ roundId: round.id });

    const sealed = (await asOwner.database.getRounds({ id: database.id })).rounds[0]!;
    expect(sealed.rows[item.id]!.cells[votes.id]!.answeredBy).toBeUndefined();
    expect(sealed.members.find((m) => m.userId === member.id)!.submitted).toBeUndefined();
    expect(sealed.submittedCount).toBe(1);
    expect(sealed.events.find((e) => e.kind === "answered")!.actorId).toBeNull();

    // The deadline passes: the next read reveals the round, values without names.
    await db.databaseRound.update({ where: { id: round.id }, data: { closesAt: new Date(Date.now() - 1_000) } });
    const after = (await asOwner.database.getRounds({ id: database.id })).rounds[0]!;
    expect(after.revealReason).toBe("DEADLINE");
    expect(after.rows[item.id]!.cells[votes.id]!.answers).toEqual([{ value: 2 }]);
  });

  it("starting a round needs edit access; its people must be in the workspace", async () => {
    const { owner, viewer, page } = await setup(db, "sealed-start");
    const outsider = await createUser(db);
    const asOwner = createTestCaller(owner.id);
    const database = await asOwner.database.create({ pageId: page.id, name: "Scores" });
    const { property: score } = await asOwner.database.addProperty({ id: database.id, name: "Score", type: "number" });
    const { property: notes } = await asOwner.database.addProperty({ id: database.id, name: "Notes", type: "text" });
    const base = {
      id: database.id,
      name: "Scorecards",
      memberIds: [owner.id],
      revealScope: "ROW" as const,
    };
    await expect(
      createTestCaller(viewer.id).database.createRound({ ...base, sealed: [{ propertyId: score.id, answeredBy: { kind: "each" } }] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      asOwner.database.createRound({ ...base, sealed: [{ propertyId: notes.id, answeredBy: { kind: "each" } }] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      asOwner.database.createRound({ ...base, memberIds: [owner.id, outsider.id], sealed: [{ propertyId: score.id, answeredBy: { kind: "each" } }] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await asOwner.database.createRound({ ...base, sealed: [{ propertyId: score.id, answeredBy: { kind: "each" } }] });
    await expect(
      asOwner.database.createRound({ ...base, sealed: [{ propertyId: score.id, answeredBy: { kind: "each" } }] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
