/**
 * Databases against a real Postgres (ADR-0078): the migration applies (GIN
 * index included), the GIN-backed filters return the right rows, access to
 * rows resolves through the holding page, rows stay out of the Pages list
 * while the access where-clause still admits them, removing the block
 * detaches and the purge deletes, and deleting the database or the holding
 * page cascades to the rows.
 */
import { describe, it, expect, beforeEach } from "vitest";

import { getTestDb } from "~/test/test-db";
import { createTestCaller } from "~/test/trpc-helpers";
import {
  createUser,
  createWorkspace,
  addWorkspaceMember,
  createKnowledgePage,
  createProduct,
  createTicket,
  createGoal,
} from "~/test/factories";
import { buildKnowledgePageAccessWhere } from "~/server/services/access";
import { purgeDetachedDatabases } from "~/server/services/databases/lifecycle";
import { databaseMarker } from "~/lib/databases/marker";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Db = ReturnType<typeof getTestDb>;

/** An owner, a member and a viewer in one workspace, plus a page the owner holds. */
async function setup(db: Db, slug: string) {
  const owner = await createUser(db);
  const member = await createUser(db);
  const viewer = await createUser(db);
  const outsider = await createUser(db);
  const ws = await createWorkspace(db, { ownerId: owner.id, slug });
  await addWorkspaceMember(db, ws.id, member.id, "member");
  await addWorkspaceMember(db, ws.id, viewer.id, "viewer");
  const page = await createKnowledgePage(db, {
    createdById: owner.id,
    workspaceId: ws.id,
    title: "Data strategy",
    body: "# Data strategy\n\nIntro.",
  });
  return { owner, member, viewer, outsider, ws, page };
}

/** The tracer: a Metrics database with a select, a number, and two rows, its marker in the page body. */
async function seedMetrics(db: Db, ownerId: string, pageId: string) {
  const caller = createTestCaller(ownerId);
  const database = await caller.database.create({ pageId, name: "Metrics" });
  const { property: status } = await caller.database.addProperty({
    id: database.id,
    name: "Status",
    type: "select",
    options: [{ name: "Not measured" }, { name: "Instrumenting" }, { name: "Tracked" }],
  });
  const { property: score } = await caller.database.addProperty({
    id: database.id,
    name: "Score",
    type: "number",
  });
  const latency = await caller.database.createRow({
    id: database.id,
    values: { Name: "Alert latency", Status: "Tracked", Score: 7 },
  });
  const coverage = await caller.database.createRow({
    id: database.id,
    values: { Name: "Coverage", Status: "Instrumenting", Score: 42 },
  });
  const { docVersion } = await db.knowledgePage.findUniqueOrThrow({
    where: { id: pageId },
    select: { docVersion: true },
  });
  await caller.page.update({
    id: pageId,
    body: `# Data strategy\n\nIntro.\n\n${database.marker}`,
    baseVersion: docVersion,
  });
  return { caller, database, status, score, latency, coverage };
}

describe("database router (integration)", () => {
  let db: Db;
  beforeEach(() => {
    db = getTestDb();
  });

  it("the tracer: create, add properties, add rows, read the page with its table and the row with its header", async () => {
    const { owner, page } = await setup(db, "db-tracer");
    const { caller, database, status, latency, coverage } = await seedMetrics(db, owner.id, page.id);

    const read = await caller.page.get({ id: page.id, format: "markdown" });
    expect(read.body).toContain(databaseMarker(database.id));
    expect(read.body).toContain("| Name | Status | Score |");
    expect(read.body).toContain(`| [Alert latency](/w/db-tracer/pages/${latency.id}) | Tracked | 7 |`);
    expect(read.body).toContain(`| [Coverage](/w/db-tracer/pages/${coverage.id}) | Instrumenting | 42 |`);

    const row = await caller.page.get({ id: latency.id, format: "markdown" });
    expect(row.body).toBe("**Status:** Tracked\n**Score:** 7");
    expect(row.database).toEqual({
      id: database.id,
      name: "Metrics",
      pageId: page.id,
      pageTitle: "Data strategy",
      header: "**Status:** Tracked\n**Score:** 7",
      relations: {},
    });
    // The editor's read gets the prose only (null here) and the header beside it.
    const full = await caller.page.get({ id: latency.id });
    expect(full.body).toBeNull();
    expect(full.database?.header).toBe("**Status:** Tracked\n**Score:** 7");

    const stored = await db.knowledgePage.findUniqueOrThrow({ where: { id: latency.id } });
    expect(stored.databaseId).toBe(database.id);
    expect(stored.workspaceId).toBe(page.workspaceId);
    // Values are keyed by property id and hold the option id, not its name.
    const tracked = status.options!.find((o) => o.name === "Tracked")!.id;
    expect(stored.properties).toMatchObject({ [status.id]: tracked });
    // The stored body of the holding page holds the marker, never the rows.
    const holder = await db.knowledgePage.findUniqueOrThrow({ where: { id: page.id } });
    expect(holder.body).not.toContain("Alert latency");
  });

  it("filters and sorts through the compiled query against the GIN index", async () => {
    const { owner, page } = await setup(db, "db-query");
    const { caller, database, status, score, latency, coverage } = await seedMetrics(db, owner.id, page.id);

    const tracked = await caller.database.listRows({
      id: database.id,
      view: { filters: [{ propertyId: status.id, op: "eq", value: "Tracked" }], hiddenPropertyIds: [], propertyOrder: [] },
    });
    expect(tracked.rows.map((r) => r.id)).toEqual([latency.id]);

    const high = await caller.database.listRows({
      id: database.id,
      view: { filters: [{ propertyId: score.id, op: "gt", value: 10 }], hiddenPropertyIds: [], propertyOrder: [] },
    });
    expect(high.rows.map((r) => r.id)).toEqual([coverage.id]);

    await caller.database.update({
      id: database.id,
      view: { sort: { propertyId: score.id, direction: "desc" }, filters: [], hiddenPropertyIds: [], propertyOrder: [] },
    });
    const sorted = await caller.database.listRows({ id: database.id, limit: 1 });
    expect(sorted.rows.map((r) => r.id)).toEqual([coverage.id]);
    expect(sorted.nextCursor).toBe("1");
    const nextPage = await caller.database.listRows({ id: database.id, limit: 1, cursor: sorted.nextCursor! });
    expect(nextPage.rows.map((r) => r.id)).toEqual([latency.id]);
    expect(nextPage.nextCursor).toBeNull();

    const anyOf = await caller.database.listRows({
      id: database.id,
      view: { filters: [{ propertyId: status.id, op: "anyOf", value: ["Tracked", "Instrumenting"] }], hiddenPropertyIds: [], propertyOrder: [] },
    });
    expect(anyOf.rows).toHaveLength(2);
  });

  it("named views (V5 tracer): a second view with a filter, a second marker naming it, two tables with different rows", async () => {
    const { owner, page } = await setup(db, "db-views");
    const { caller, database, status, latency, coverage } = await seedMetrics(db, owner.id, page.id);
    expect(database.views).toHaveLength(1);
    expect(database.views[0]!.name).toBe("Table");

    const tracked = status.options!.find((o) => o.name === "Tracked")!.id;
    const added = await caller.database.addView({
      id: database.id,
      name: "Tracked",
      view: { filters: [{ propertyId: status.id, op: "eq", value: tracked }] },
    });
    expect(added.marker).toBe(databaseMarker(database.id, added.view.id));
    expect(added.database.views.map((v) => v.name)).toEqual(["Table", "Tracked"]);

    const first = await caller.database.listRows({ id: database.id });
    expect(first.rows.map((r) => r.id).sort()).toEqual([latency.id, coverage.id].sort());
    const second = await caller.database.listRows({ id: database.id, viewId: added.view.id });
    expect(second.rows.map((r) => r.id)).toEqual([latency.id]);
    // A view that does not exist reads the first view.
    const gone = await caller.database.listRows({ id: database.id, viewId: "nosuchview" });
    expect(gone.rows).toHaveLength(2);

    const { docVersion } = await db.knowledgePage.findUniqueOrThrow({ where: { id: page.id }, select: { docVersion: true } });
    await caller.page.update({
      id: page.id,
      body: `# Data strategy\n\n${database.marker}\n\nOnly tracked:\n\n${added.marker}`,
      baseVersion: docVersion,
    });
    const read = await caller.page.get({ id: page.id, format: "markdown" });
    const [, afterFirst] = read.body!.split(database.marker + "\n");
    const [firstTable, secondPart] = afterFirst!.split(added.marker);
    expect(firstTable).toContain("Coverage");
    expect(firstTable).toContain("Alert latency");
    expect(secondPart).toContain("Alert latency");
    expect(secondPart).not.toContain("Coverage");
    // Both markers survive in the stored body; the database is attached once.
    const holder = await db.knowledgePage.findUniqueOrThrow({ where: { id: page.id } });
    expect(holder.body).toContain(added.marker);
    const stored = await db.pageDatabase.findUniqueOrThrow({ where: { id: database.id } });
    expect(stored.detachedAt).toBeNull();

    // Rename and re-filter only the second view; the first is untouched.
    const renamed = await caller.database.updateView({ id: database.id, viewId: added.view.id, patch: { name: "Measured", sort: { propertyId: status.id, direction: "asc" } } });
    expect(renamed.database.views.map((v) => v.name)).toEqual(["Table", "Measured"]);
    expect(renamed.database.views[0]!.sort).toBeUndefined();

    // Removing the view a block shows: that block falls back to the first view; the marker stays.
    await caller.database.removeView({ id: database.id, viewId: added.view.id });
    const after = await caller.page.get({ id: page.id, format: "markdown" });
    const fallback = after.body!.split(added.marker)[1]!;
    expect(fallback).toContain("Coverage");
    expect(fallback).toContain("Alert latency");
    await expect(caller.database.removeView({ id: database.id, viewId: database.views[0]!.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("the views migration backfills a legacy view as the first view, named Table", async () => {
    const { owner, page } = await setup(db, "db-backfill");
    const caller = createTestCaller(owner.id);
    const database = await caller.database.create({ pageId: page.id, name: "Legacy" });
    const legacy = { sort: { propertyId: database.titlePropertyId, direction: "desc" }, filters: [], hiddenPropertyIds: [], propertyOrder: [database.titlePropertyId] };
    const sql = readFileSync(
      join(process.cwd(), "prisma/migrations/20261129200000_page_database_views/migration.sql"),
      "utf8",
    );
    const backfill = /UPDATE "PageDatabase"[\s\S]*?;/.exec(sql)![0];
    // Recreate the pre-V5 shape for this one database, then run the migration's backfill on it.
    await db.$executeRawUnsafe(`ALTER TABLE "PageDatabase" ADD COLUMN IF NOT EXISTS "view" JSONB`);
    try {
      await db.$executeRawUnsafe(`UPDATE "PageDatabase" SET "view" = $1::jsonb WHERE id = $2`, JSON.stringify(legacy), database.id);
      await db.$executeRawUnsafe(backfill.replace(/;$/, ` WHERE id = '${database.id}';`));
    } finally {
      await db.$executeRawUnsafe(`ALTER TABLE "PageDatabase" DROP COLUMN IF EXISTS "view"`);
    }
    const read = await caller.database.get({ id: database.id });
    expect(read.views).toHaveLength(1);
    expect(read.views[0]).toMatchObject({ name: "Table", layout: "table", ...legacy });
    expect(read.views[0]!.id).toMatch(/^[a-f0-9]{12}$/);
    // The compatibility field is the first view.
    expect(read.view).toEqual(read.views[0]);
  });

  it("formulas (V9): a formula column computes from the row's numbers, shows in the page's table and refuses writes", async () => {
    const { owner, page } = await setup(db, "db-formula");
    const { caller, database, latency, coverage } = await seedMetrics(db, owner.id, page.id);
    const { property: weight } = await caller.database.addProperty({ id: database.id, name: "Weight", type: "number" });
    await caller.database.updateRow({ rowId: latency.id, values: { Weight: 2 } });
    const { property: weighted } = await caller.database.addProperty({
      id: database.id,
      name: "Weighted",
      type: "formula",
      formula: 'prop("Score") * prop("weight")',
    });
    expect(weighted.formula).toMatchObject({ text: 'prop("Score") * prop("Weight")' });

    const rows = await caller.database.listRows({ id: database.id });
    const byId = new Map(rows.rows.map((r) => [r.id, r.values]));
    expect(byId.get(latency.id)![weighted.id]).toBe(14);
    // Coverage has no weight: the formula is empty, not an error.
    expect(byId.get(coverage.id)![weighted.id]).toBeNull();
    // Nothing is stored under the formula's id.
    const stored = await db.knowledgePage.findUniqueOrThrow({ where: { id: latency.id } });
    expect(stored.properties).not.toHaveProperty(weighted.id);
    expect(stored.properties).toHaveProperty(weight.id, 2);

    const read = await caller.page.get({ id: page.id, format: "markdown" });
    expect(read.body).toContain("| Name | Status | Score | Weight | Weighted |");
    expect(read.body).toContain(`| [Alert latency](/w/db-formula/pages/${latency.id}) | Tracked | 7 | 2 | 14 |`);

    await expect(caller.database.updateRow({ rowId: latency.id, values: { Weighted: 3 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("formulas sort and filter in SQL: empties last, division by zero empty, the number ops on the computed value", async () => {
    const { owner, page } = await setup(db, "db-formula-query");
    const { caller, database, latency, coverage } = await seedMetrics(db, owner.id, page.id);
    await caller.database.addProperty({ id: database.id, name: "Weight", type: "number" });
    await caller.database.updateRow({ rowId: latency.id, values: { Weight: 2 } });
    await caller.database.updateRow({ rowId: coverage.id, values: { Weight: 0 } });
    const blank = await caller.database.createRow({ id: database.id, values: { Name: "Blank", Score: 5 } });
    const { property: per } = await caller.database.addProperty({
      id: database.id,
      name: "Per weight",
      type: "formula",
      formula: 'prop("Score") / prop("Weight")',
    });
    const { property: doubled } = await caller.database.addProperty({
      id: database.id,
      name: "Doubled",
      type: "formula",
      formula: 'prop("Score") * 2',
    });

    // Score / Weight: latency 7/2 = 3.5; coverage 42/0 = empty; blank has no weight = empty.
    const sorted = await caller.database.listRows({
      id: database.id,
      view: { sort: { propertyId: per.id, direction: "desc" }, filters: [], hiddenPropertyIds: [], propertyOrder: [] },
    });
    expect(sorted.rows.map((r) => r.id)).toEqual([latency.id, coverage.id, blank.id]);
    expect(sorted.rows.map((r) => r.values[per.id])).toEqual([3.5, null, null]);

    const byDoubled = await caller.database.listRows({
      id: database.id,
      view: { sort: { propertyId: doubled.id, direction: "asc" }, filters: [{ propertyId: doubled.id, op: "gt", value: 12 }], hiddenPropertyIds: [], propertyOrder: [] },
    });
    // Doubled: latency 14, coverage 84, blank 10 (filtered out).
    expect(byDoubled.rows.map((r) => r.id)).toEqual([latency.id, coverage.id]);

    const empty = await caller.database.listRows({
      id: database.id,
      view: { filters: [{ propertyId: per.id, op: "isEmpty" }], hiddenPropertyIds: [], propertyOrder: [] },
    });
    expect(empty.rows.map((r) => r.id).sort()).toEqual([coverage.id, blank.id].sort());
  });

  it("column totals cover every row the view matches, past the loaded page and the 200-row projection", async () => {
    const { owner, page } = await setup(db, "db-totals");
    const caller = createTestCaller(owner.id);
    const database = await caller.database.create({ pageId: page.id, name: "Ledger" });
    const { property: amount } = await caller.database.addProperty({ id: database.id, name: "Amount", type: "number" });
    const { property: doubled } = await caller.database.addProperty({
      id: database.id,
      name: "Doubled",
      type: "formula",
      formula: 'prop("Amount") * 2',
    });
    // 250 rows, amounts 1..250.
    const csv = ["Name,Amount", ...Array.from({ length: 250 }, (_, i) => `Row ${i + 1},${i + 1}`)].join("\n");
    await caller.database.commitCsv({
      id: database.id,
      csv,
      mapping: { Name: { kind: "property", propertyId: database.titlePropertyId }, Amount: { kind: "property", propertyId: amount.id } },
    });
    const viewId = database.views[0]!.id;
    await caller.database.updateView({
      id: database.id,
      viewId,
      patch: {
        filters: [{ propertyId: amount.id, op: "gt", value: 50 }],
        totals: { [database.titlePropertyId]: "count", [amount.id]: "sum", [doubled.id]: "max" },
      },
    });

    // A page of 10 rows, totals over all 200 rows with amount > 50: sum 51..250 = 30100.
    const rows = await caller.database.listRows({ id: database.id, limit: 10 });
    expect(rows.rows).toHaveLength(10);
    expect(rows.totals).toEqual({ [database.titlePropertyId]: 200, [amount.id]: 30100, [doubled.id]: 500 });

    const { docVersion } = await db.knowledgePage.findUniqueOrThrow({ where: { id: page.id }, select: { docVersion: true } });
    await caller.page.update({ id: page.id, body: `# Ledger\n\n${database.marker}`, baseVersion: docVersion });
    const read = await caller.page.get({ id: page.id, format: "markdown" });
    expect(read.body).toContain("| **Total** (count 200) | sum 30100 | max 500 |");
  });

  it("rejects a value of the wrong type naming the property, and writes nothing", async () => {
    const { owner, page } = await setup(db, "db-typed");
    const { caller, database } = await seedMetrics(db, owner.id, page.id);
    await expect(
      caller.database.createRow({ id: database.id, values: { Name: "Bad", Score: "many" } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: 'Property "Score" expects a number, got "many"' });
    expect(await db.knowledgePage.count({ where: { databaseId: database.id } })).toBe(2);
  });

  it("access to rows resolves through the holding page: viewers read, members write, outsiders see nothing", async () => {
    const { owner, member, viewer, outsider, page } = await setup(db, "db-access");
    const { database, status, latency } = await seedMetrics(db, owner.id, page.id);

    const asViewer = createTestCaller(viewer.id);
    expect((await asViewer.database.listRows({ id: database.id })).rows).toHaveLength(2);
    await expect(asViewer.database.createRow({ id: database.id, values: {} })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(asViewer.page.get({ id: latency.id })).resolves.toMatchObject({ canEdit: false });

    const asMember = createTestCaller(member.id);
    const updated = await asMember.database.updateRow({ rowId: latency.id, values: { Status: "Not measured" } });
    const notMeasured = status.options!.find((o) => o.name === "Not measured")!.id;
    expect(updated.values[status.id]).toBe(notMeasured);
    const revisions = await db.knowledgePageRevision.findMany({ where: { pageId: latency.id }, orderBy: { createdAt: "asc" } });
    expect(revisions.map((r) => r.kind)).toEqual(["create", "properties"]);
    expect(revisions[1]!.properties).toEqual(updated.values);

    // Restoring the row's first revision brings the values back with it.
    const first = revisions[0]!;
    await asMember.page.restore({ id: latency.id, revisionId: first.id });
    const restored = await db.knowledgePage.findUniqueOrThrow({ where: { id: latency.id } });
    expect(restored.properties).toEqual(first.properties);
    expect((restored.properties as Record<string, unknown>)[status.id]).not.toBe(notMeasured);

    const asOutsider = createTestCaller(outsider.id);
    await expect(asOutsider.page.get({ id: latency.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(asOutsider.database.listRows({ id: database.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("an invite-only holding page shuts its rows to a workspace member, whatever the row's copied placement", async () => {
    const { owner, member, page } = await setup(db, "db-invite");
    const { database, latency } = await seedMetrics(db, owner.id, page.id);
    await db.knowledgePage.update({ where: { id: page.id }, data: { isInviteOnly: true } });

    const asMember = createTestCaller(member.id);
    await expect(asMember.page.get({ id: latency.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(asMember.database.get({ id: database.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const visible = await db.knowledgePage.findMany({ where: buildKnowledgePageAccessWhere(member.id), select: { id: true } });
    expect(visible.map((p) => p.id)).not.toContain(latency.id);
  });

  it("rows stay out of the Pages list and tree while the access where-clause still admits them", async () => {
    const { owner, member, ws, page } = await setup(db, "db-list");
    const { latency, coverage } = await seedMetrics(db, owner.id, page.id);

    const asMember = createTestCaller(member.id);
    const listed = (await asMember.page.list({ workspaceId: ws.id })).map((p) => p.id);
    expect(listed).toContain(page.id);
    expect(listed).not.toContain(latency.id);
    expect((await asMember.page.tree({ workspaceId: ws.id })).map((p) => p.id)).toEqual([page.id]);

    // What `page.search` scopes by: the member can reach the rows.
    const admitted = await db.knowledgePage.findMany({
      where: { AND: [buildKnowledgePageAccessWhere(member.id), { workspaceId: ws.id }] },
      select: { id: true },
    });
    expect(admitted.map((p) => p.id).sort()).toEqual([page.id, latency.id, coverage.id].sort());
  });

  it("page.* refuses to move, publish or delete a row", async () => {
    const { owner, ws, page } = await setup(db, "db-guard");
    const { caller, latency } = await seedMetrics(db, owner.id, page.id);
    await expect(caller.page.move({ id: latency.id, workspaceId: ws.id, projectId: null })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.page.publish({ id: latency.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.page.delete({ id: latency.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.knowledgePage.count({ where: { id: latency.id } })).toBe(1);
  });

  it("removing the marker detaches, writing it back re-attaches, and the purge deletes after the window", async () => {
    const { owner, page } = await setup(db, "db-detach");
    const { caller, database } = await seedMetrics(db, owner.id, page.id);

    const version = async () =>
      (await db.knowledgePage.findUniqueOrThrow({ where: { id: page.id }, select: { docVersion: true } })).docVersion;

    await caller.page.update({ id: page.id, body: "# Data strategy\n\nNo block any more.", baseVersion: await version() });
    const detached = await db.pageDatabase.findUniqueOrThrow({ where: { id: database.id } });
    expect(detached.detachedAt).toBeInstanceOf(Date);
    expect(await db.knowledgePage.count({ where: { databaseId: database.id } })).toBe(2);
    expect((await caller.database.list({ pageId: page.id }))[0]!.detachedAt).not.toBeNull();

    await caller.page.update({ id: page.id, body: `# Back\n\n${database.marker}`, baseVersion: await version() });
    expect((await db.pageDatabase.findUniqueOrThrow({ where: { id: database.id } })).detachedAt).toBeNull();

    await caller.page.update({ id: page.id, body: "# Gone again", baseVersion: await version() });
    // Still inside the window: nothing happens.
    expect((await purgeDetachedDatabases(db, new Date())).purged).toEqual([]);
    const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000);
    const result = await purgeDetachedDatabases(db, later);
    expect(result.purged).toEqual([{ id: database.id, rowCount: 2 }]);
    expect(await db.pageDatabase.count({ where: { id: database.id } })).toBe(0);
    expect(await db.knowledgePage.count({ where: { databaseId: database.id } })).toBe(0);
  });

  it("relations through the agent shape: a Ticket relation, searchTargets, and a row written with an id list", async () => {
    const { owner, ws, page } = await setup(db, "db-relations-agent");
    const caller = createTestCaller(owner.id);
    const product = await createProduct(db, { workspaceId: ws.id, createdById: owner.id });
    const ticket = await createTicket(db, { productId: product.id, createdById: owner.id, title: "Fix the hinge order" });
    const database = await caller.database.create({ pageId: page.id, name: "Purchases" });

    // add_property as the MCP sends it.
    const { property } = await caller.database.addProperty({
      id: database.id,
      name: "Tickets",
      type: "relation",
      relation: { targetKind: "TICKET", many: true },
    });
    expect(property.relation).toMatchObject({ targetKind: "TICKET", many: true });

    // search_targets finds the ticket by title.
    const targets = await caller.database.searchTargets({ id: database.id, propertyId: "Tickets", query: "hinge" });
    expect(targets.map((t) => [t.kind, t.id])).toEqual([["TICKET", ticket.id]]);

    // add_row with the relation cell as an id list, keyed by name.
    const row = await caller.database.createRow({
      id: database.id,
      values: { Name: "Hinges", Tickets: targets.map((t) => t.id) },
    });
    expect(row.relations[property.id]!.map((t) => [t.kind, t.id, t.title])).toEqual([
      ["TICKET", ticket.id, "Fix the hinge order"],
    ]);

    // An empty list clears the cell.
    const cleared = await caller.database.updateRow({ rowId: row.id, values: { Tickets: [] } });
    expect(cleared.relations[property.id]).toEqual([]);
  });

  it("property writes return only the changed property (D-0104); a reread shows the new schema", async () => {
    const { owner, page } = await setup(db, "db-slim-property");
    const caller = createTestCaller(owner.id);
    const purchases = await caller.database.create({ pageId: page.id, name: "Purchases" });
    const suppliers = await caller.database.create({ pageId: page.id, name: "Suppliers" });

    const added = await caller.database.addProperty({
      id: purchases.id,
      name: "Supplier",
      type: "relation",
      relation: { targetKind: "ROW", targetDatabaseId: suppliers.id },
    });
    expect(Object.keys(added).sort()).toEqual(["property", "reverse"]);
    expect(added.reverse?.databaseId).toBe(suppliers.id);

    const renamed = await caller.database.updateProperty({ id: purchases.id, propertyId: "Supplier", name: "Vendor" });
    expect(renamed).toEqual({ property: expect.objectContaining({ id: added.property.id, name: "Vendor" }) });

    const removed = await caller.database.removeProperty({ id: purchases.id, propertyId: added.property.id });
    expect(removed.property.id).toBe(added.property.id);
    expect(removed.reverse).toEqual({ databaseId: suppliers.id, property: expect.objectContaining({ id: added.reverse!.property.id }) });
    expect(removed).not.toHaveProperty("database");

    // The schema itself is read with database.get.
    const [afterPurchases, afterSuppliers] = await Promise.all([
      caller.database.get({ id: purchases.id }),
      caller.database.get({ id: suppliers.id }),
    ]);
    expect(afterPurchases.properties.map((p) => p.name)).toEqual(["Name"]);
    expect(afterSuppliers.properties.map((p) => p.name)).toEqual(["Name"]);
  });

  it("relations (V3 tracer): a relation to another database writes edges both ways and the reverse column appears on its own", async () => {
    const { owner, page } = await setup(db, "db-relations");
    const { caller, database: metrics, latency, coverage } = await seedMetrics(db, owner.id, page.id);
    const problems = await caller.database.create({ pageId: page.id, name: "Problems" });
    const gaps = await caller.database.createRow({ id: problems.id, values: { Name: "Gaps" } });
    const noise = await caller.database.createRow({ id: problems.id, values: { Name: "Noise" } });

    // Metrics → Problems; Problems grows a "Metrics" column nobody created.
    const added = await caller.database.addProperty({
      id: metrics.id,
      name: "Problems",
      type: "relation",
      relation: { targetKind: "ROW", targetDatabaseId: problems.id },
    });
    expect(added.property.relation).toEqual({ targetKind: "ROW", targetDatabaseId: problems.id, many: true });
    expect(added.reverse?.databaseId).toBe(problems.id);
    const reverse = added.reverse!.property;
    expect(reverse).toMatchObject({
      name: "Metrics",
      type: "relation",
      relation: { targetKind: "ROW", targetDatabaseId: metrics.id, inverseOf: { databaseId: metrics.id, propertyId: added.property.id } },
    });
    const problemsDef = await caller.database.get({ id: problems.id });
    expect(problemsDef.properties.map((p) => p.name)).toEqual(["Name", "Metrics"]);

    // Set one cell by name, CLI-style: a comma-separated list of row ids.
    const written = await caller.database.updateRow({ rowId: latency.id, values: { Problems: `${gaps.id},${noise.id}` } });
    expect(written.relations[added.property.id]!.map((t) => [t.id, t.title, t.href])).toEqual([
      [gaps.id, "Gaps", `/w/db-relations/pages/${gaps.id}`],
      [noise.id, "Noise", `/w/db-relations/pages/${noise.id}`],
    ]);
    // Nothing landed in the values column.
    const stored = await db.knowledgePage.findUniqueOrThrow({ where: { id: latency.id } });
    expect(Object.keys(stored.properties as Record<string, unknown>)).not.toContain(added.property.id);

    // The other side reads the reverse value without anyone writing it.
    const problemRows = await caller.database.listRows({ id: problems.id });
    const byTitle = new Map(problemRows.rows.map((r) => [r.title, r]));
    expect(byTitle.get("Gaps")!.relations[reverse.id]!.map((t) => t.title)).toEqual(["Alert latency"]);
    expect(byTitle.get("Noise")!.relations[reverse.id]!.map((t) => t.title)).toEqual(["Alert latency"]);

    // Rewriting the cell replaces the edges on both sides; a second metric appends on the target.
    await caller.database.updateRow({ rowId: latency.id, values: { Problems: [gaps.id] } });
    await caller.database.updateRow({ rowId: coverage.id, values: { Problems: [gaps.id] } });
    const again = await caller.database.listRows({ id: problems.id });
    const rows = new Map(again.rows.map((r) => [r.title, r]));
    expect(rows.get("Gaps")!.relations[reverse.id]!.map((t) => t.title)).toEqual(["Alert latency", "Coverage"]);
    expect(rows.get("Noise")!.relations[reverse.id]).toEqual([]);

    // Writing from the reverse side keeps the forward side in step too.
    await caller.database.updateRow({ rowId: noise.id, values: { Metrics: [coverage.id] } });
    const metricRows = await caller.database.listRows({ id: metrics.id });
    const coverageRow = metricRows.rows.find((r) => r.id === coverage.id)!;
    expect(coverageRow.relations[added.property.id]!.map((t) => t.title).sort()).toEqual(["Gaps", "Noise"]);

    // The page's Markdown (the Metrics table is the one in the body) and a row header carry the links.
    const read = await caller.page.get({ id: page.id, format: "markdown" });
    expect(read.body).toContain("| Name | Status | Score | Problems |");
    expect(read.body).toContain(
      `| [Alert latency](/w/db-relations/pages/${latency.id}) | Tracked | 7 | [Gaps](/w/db-relations/pages/${gaps.id}) |`,
    );
    const rowRead = await caller.page.get({ id: gaps.id, format: "markdown" });
    expect(rowRead.body).toBe(
      `**Metrics:** [Alert latency](/w/db-relations/pages/${latency.id}), [Coverage](/w/db-relations/pages/${coverage.id})`,
    );

    // A target that is not a row of the related database is refused naming the property.
    await expect(
      caller.database.updateRow({ rowId: latency.id, values: { Problems: [latency.id] } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining('"Problems"') as string });

    // Deleting a row takes its edges on both sides with it.
    await caller.database.deleteRow({ rowId: gaps.id });
    expect(await db.databaseRelation.count({ where: { OR: [{ rowPageId: gaps.id }, { targetRowPageId: gaps.id }] } })).toBe(0);
  });

  it("a relation cannot point outside the workspace, and listInWorkspace offers only readable, attached databases", async () => {
    const { owner, viewer, outsider, page, ws } = await setup(db, "db-relations-ws");
    const { caller, database } = await seedMetrics(db, owner.id, page.id);
    const other = await setup(db, "db-relations-other");
    const foreign = await createTestCaller(other.owner.id).database.create({ pageId: other.page.id, name: "Elsewhere" });
    await expect(
      caller.database.addProperty({ id: database.id, name: "Far", type: "relation", relation: { targetKind: "ROW", targetDatabaseId: foreign.id } }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("same workspace") as string });

    expect((await caller.database.listInWorkspace({ workspaceId: ws.id })).map((d) => d.name)).toEqual(["Metrics"]);
    expect((await createTestCaller(viewer.id).database.listInWorkspace({ workspaceId: ws.id })).map((d) => d.name)).toEqual(["Metrics"]);
    expect(await createTestCaller(outsider.id).database.listInWorkspace({ workspaceId: ws.id })).toEqual([]);
  });

  it("native relations: a Ticket and a Key result show their live title and status, are never written, and a deleted target reads (deleted) until the cell is next written", async () => {
    const { owner, page, ws } = await setup(db, "db-natives");
    const { caller, database, latency } = await seedMetrics(db, owner.id, page.id);
    const product = await createProduct(db, { workspaceId: ws.id, createdById: owner.id, slug: "clear" });
    const ticket = await createTicket(db, { productId: product.id, createdById: owner.id, title: "Fix Okta callback", status: "IN_PROGRESS" });
    const goal = await createGoal(db, { userId: owner.id, workspaceId: ws.id, title: "Faster alerts" });
    const kr = await db.keyResult.create({
      data: { title: "p95 under 2s", targetValue: 2, currentValue: 3.5, period: "Q4-2026", goalId: goal.id, userId: owner.id, workspaceId: ws.id },
    });

    const ticketProp = (await caller.database.addProperty({ id: database.id, name: "Ticket", type: "relation", relation: { targetKind: "TICKET", many: false } })).property;
    const krProp = (await caller.database.addProperty({ id: database.id, name: "Key result", type: "relation", relation: { targetKind: "KEY_RESULT" } })).property;

    const written = await caller.database.updateRow({ rowId: latency.id, values: { Ticket: ticket.id, "Key result": [kr.id] } });
    expect(written.relations[ticketProp.id]).toEqual([
      { kind: "TICKET", id: ticket.id, title: "Fix Okta callback", status: "IN_PROGRESS", href: `/w/db-natives/products/clear/tickets/${ticket.id}` },
    ]);
    expect(written.relations[krProp.id]).toEqual([
      { kind: "KEY_RESULT", id: kr.id, title: "p95 under 2s", status: "on-track", href: `/w/db-natives/goals/${goal.id}` },
    ]);
    // Live: a status change on the ticket shows on the next read without any database write.
    await db.ticket.update({ where: { id: ticket.id }, data: { status: "DONE" } });
    const reread = await caller.database.listRows({ id: database.id });
    expect(reread.rows.find((r) => r.id === latency.id)!.relations[ticketProp.id]![0]!.status).toBe("DONE");
    // The Key result is read, never written (ADR-0050): its value is what it was.
    const krAfter = await db.keyResult.findUniqueOrThrow({ where: { id: kr.id } });
    expect(krAfter.currentValue).toBe(3.5);
    expect(krAfter.updatedAt).toEqual(kr.updatedAt);

    // A ticket of another workspace's product is refused naming the property.
    const other = await setup(db, "db-natives-other");
    const foreignProduct = await createProduct(db, { workspaceId: other.ws.id, createdById: other.owner.id, slug: "far" });
    const foreignTicket = await createTicket(db, { productId: foreignProduct.id, createdById: other.owner.id, title: "Elsewhere" });
    await expect(caller.database.updateRow({ rowId: latency.id, values: { Ticket: foreignTicket.id } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: expect.stringContaining('"Ticket"') as string,
    });

    // The Markdown projection links the entity; a deleted one reads "(deleted)" and the next write drops it.
    const read = await caller.page.get({ id: latency.id, format: "markdown" });
    expect(read.body).toContain(`**Ticket:** [Fix Okta callback](/w/db-natives/products/clear/tickets/${ticket.id})`);
    await db.ticket.delete({ where: { id: ticket.id } });
    const gone = await caller.page.get({ id: latency.id, format: "markdown" });
    expect(gone.body).toContain("**Ticket:** (deleted)");
    expect(await db.databaseRelation.count({ where: { rowPageId: latency.id, propertyId: ticketProp.id } })).toBe(1);
    await caller.database.updateRow({ rowId: latency.id, values: { Ticket: null } });
    expect(await db.databaseRelation.count({ where: { rowPageId: latency.id, propertyId: ticketProp.id } })).toBe(0);
  });

  it("relation filters run over the edges, and removing a relation property (or the database) removes the inverse column and every edge", async () => {
    const { owner, page } = await setup(db, "db-rel-filters");
    const { caller, database: metrics, latency, coverage } = await seedMetrics(db, owner.id, page.id);
    const problems = await caller.database.create({ pageId: page.id, name: "Problems" });
    const gaps = await caller.database.createRow({ id: problems.id, values: { Name: "Gaps" } });
    const added = await caller.database.addProperty({ id: metrics.id, name: "Problems", type: "relation", relation: { targetKind: "ROW", targetDatabaseId: problems.id } });
    const reverse = added.reverse!.property;
    await caller.database.updateRow({ rowId: latency.id, values: { Problems: [gaps.id] } });

    const linked = await caller.database.listRows({ id: metrics.id, view: { filters: [{ propertyId: added.property.id, op: "anyOf", value: [gaps.id] }], hiddenPropertyIds: [], propertyOrder: [] } });
    expect(linked.rows.map((r) => r.id)).toEqual([latency.id]);
    const unlinked = await caller.database.listRows({ id: metrics.id, view: { filters: [{ propertyId: added.property.id, op: "isEmpty" }], hiddenPropertyIds: [], propertyOrder: [] } });
    expect(unlinked.rows.map((r) => r.id)).toEqual([coverage.id]);
    const withMetric = await caller.database.listRows({ id: problems.id, view: { filters: [{ propertyId: reverse.id, op: "isNotEmpty" }], hiddenPropertyIds: [], propertyOrder: [] } });
    expect(withMetric.rows.map((r) => r.id)).toEqual([gaps.id]);

    // Removing the reverse side removes the forward column and every edge, both ways.
    await caller.database.removeProperty({ id: problems.id, propertyId: reverse.id });
    expect((await caller.database.get({ id: metrics.id })).properties.map((p) => p.name)).toEqual(["Name", "Status", "Score"]);
    expect((await caller.database.get({ id: problems.id })).properties.map((p) => p.name)).toEqual(["Name"]);
    expect(await db.databaseRelation.count({ where: { databaseId: { in: [metrics.id, problems.id] } } })).toBe(0);

    // Deleting a database other columns point at takes those columns with it.
    const again = await caller.database.addProperty({ id: metrics.id, name: "Problems", type: "relation", relation: { targetKind: "ROW", targetDatabaseId: problems.id } });
    await caller.database.updateRow({ rowId: latency.id, values: { Problems: [gaps.id] } });
    await caller.database.delete({ id: problems.id });
    const after = await caller.database.get({ id: metrics.id });
    expect(after.properties.find((p) => p.id === again.property.id)).toBeUndefined();
    expect(await db.databaseRelation.count({ where: { databaseId: metrics.id } })).toBe(0);
  });

  it("CSV import (V4 tracer): a three-column file with one bad number cell — the preview flags it, the commit creates the others with create revisions", async () => {
    const { owner, page } = await setup(db, "db-csv");
    const { caller, database, status, score } = await seedMetrics(db, owner.id, page.id);
    const csv = ["Name,Status,Score,Owner", "Uptime,Tracked,99,Ana", "Error budget,Tracked,lots,Ben", "MTTR,Dropped,4,"].join("\n");

    const preview = await caller.database.previewCsv({ id: database.id, csv });
    expect(preview.mapping).toEqual({
      Name: { kind: "property", propertyId: database.titlePropertyId },
      Status: { kind: "property", propertyId: status.id },
      Score: { kind: "property", propertyId: score.id },
      Owner: { kind: "new", name: "Owner", type: "text" },
    });
    // "Dropped" is not a Status option yet: surfaced, not refused.
    expect(preview.newOptions).toEqual({ [status.id]: ["Dropped"] });
    expect(preview.importable).toBe(2);
    expect(preview.rows[1]!.errors[0]).toMatchObject({ header: "Score", propertyName: "Score" });
    expect(await db.knowledgePage.count({ where: { databaseId: database.id } })).toBe(2);

    const result = await caller.database.commitCsv({ id: database.id, csv, mapping: preview.mapping, note: "Q3 sheet" });
    expect(result.created).toHaveLength(2);
    expect(result.skipped).toEqual([{ index: 1, errors: [expect.objectContaining({ header: "Score" })] }]);
    const owner_ = result.properties[0]!;
    const after = await caller.database.get({ id: database.id });
    expect(after.properties.map((p) => p.name)).toEqual(["Name", "Status", "Score", "Owner"]);
    const statusAfter = after.properties.find((p) => p.id === status.id)!;
    const dropped = statusAfter.options!.find((o) => o.name === "Dropped")!;
    expect(dropped.id).toHaveLength(12);
    const rows = await caller.database.listRows({ id: database.id });
    const uptime = rows.rows.find((r) => r.title === "Uptime")!;
    const tracked = status.options!.find((o) => o.name === "Tracked")!.id;
    expect(uptime.values).toEqual({ [status.id]: tracked, [score.id]: 99, [owner_.id]: "Ana" });
    expect(rows.rows.find((r) => r.title === "MTTR")!.values[status.id]).toBe(dropped.id);
    expect(rows.rows.find((r) => r.title === "Error budget")).toBeUndefined();
    for (const id of result.created) {
      const revisions = await db.knowledgePageRevision.findMany({ where: { pageId: id } });
      expect(revisions.map((r) => r.kind)).toEqual(["create"]);
      expect(revisions[0]!.note).toBe("Q3 sheet");
    }
    // The page's table shows the imported rows.
    const read = await caller.page.get({ id: page.id, format: "markdown" });
    expect(read.body).toContain("| [Uptime](");
    expect(read.body).toContain("| [MTTR](");
    expect(read.body).not.toContain("Error budget");
  });

  it("a 200-row CSV imports in one commit, every row with a create revision", async () => {
    const { owner, page } = await setup(db, "db-csv-200");
    const { caller, database } = await seedMetrics(db, owner.id, page.id);
    const csv = ["Name,Score", ...Array.from({ length: 200 }, (_, i) => `Metric ${i + 1},${i}`)].join("\n");
    const preview = await caller.database.previewCsv({ id: database.id, csv });
    expect(preview.importable).toBe(200);
    const result = await caller.database.commitCsv({ id: database.id, csv, mapping: preview.mapping });
    expect(result.created).toHaveLength(200);
    expect(result.skipped).toEqual([]);
    expect(await db.knowledgePage.count({ where: { databaseId: database.id } })).toBe(202);
    expect(await db.knowledgePageRevision.count({ where: { pageId: { in: result.created }, kind: "create" } })).toBe(200);
  });

  it("deleting the database, or the holding page, takes the rows with it", async () => {
    const { owner, page } = await setup(db, "db-cascade");
    const { caller, database, latency } = await seedMetrics(db, owner.id, page.id);

    await expect(caller.database.delete({ id: database.id })).resolves.toEqual({ id: database.id, rowCount: 2 });
    expect(await db.knowledgePage.count({ where: { id: latency.id } })).toBe(0);

    const second = await caller.database.create({ pageId: page.id, name: "Problems" });
    const row = await caller.database.createRow({ id: second.id, values: { Name: "Gaps" } });
    await db.knowledgePage.delete({ where: { id: page.id } });
    expect(await db.pageDatabase.count({ where: { id: second.id } })).toBe(0);
    expect(await db.knowledgePage.count({ where: { id: row.id } })).toBe(0);
  });

  it("a row page cannot hold a database, and the CLI round-trip of an expanded body writes no rows", async () => {
    const { owner, page } = await setup(db, "db-roundtrip");
    const { caller, database, latency } = await seedMetrics(db, owner.id, page.id);
    await expect(caller.database.create({ pageId: latency.id, name: "Nested" })).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Read expanded, write the same text back (what `pages update --body` does).
    const expanded = await caller.page.get({ id: page.id, format: "markdown" });
    await caller.page.update({ id: page.id, body: `${expanded.body}\n\nAppended by the CLI.`, baseVersion: expanded.docVersion });
    const stored = await db.knowledgePage.findUniqueOrThrow({ where: { id: page.id } });
    // The marker survives and the projected table is stripped from what is
    // stored; the database stays attached and its rows untouched.
    expect(stored.body).toContain(databaseMarker(database.id));
    expect(stored.body).not.toContain("| Name | Status | Score |");
    expect((await db.pageDatabase.findUniqueOrThrow({ where: { id: database.id } })).detachedAt).toBeNull();
    expect(await db.knowledgePage.count({ where: { databaseId: database.id } })).toBe(2);
    const reread = await caller.page.get({ id: page.id, format: "markdown" });
    expect(reread.body).toContain("Appended by the CLI.");
    // Exactly one table on re-read, not one per round trip.
    expect(reread.body!.split("| Name | Status | Score |").length - 1).toBe(1);
  });
});
