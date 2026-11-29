import { TicketType, type PrismaClient, type TicketLabelRuleKind } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { assertWorkspaceMembership, assertWorkspaceRole } from "~/server/services/access";
import { normaliseRuleMatch } from "./ticketLabelRules";

/**
 * Manage a workspace's ticket label rules (#1007). Any member may read the
 * rules; only owners and admins change them, from workspace settings.
 */

export const LABEL_RULE_ADMIN_ROLES = ["owner", "admin"] as const;

const RULE_SELECT = {
  id: true,
  kind: true,
  match: true,
  createdAt: true,
  tag: { select: { id: true, name: true, slug: true, color: true, category: true, workspaceId: true } },
} as const;

/** The rules, with what each `match` names (epic or product name) for display. */
export async function listTicketLabelRules({
  db,
  userId,
  workspaceId,
}: {
  db: PrismaClient;
  userId: string;
  workspaceId: string;
}) {
  await assertWorkspaceMembership(db, userId, workspaceId);
  const rules = await db.ticketLabelRule.findMany({
    where: { workspaceId },
    select: RULE_SELECT,
    orderBy: [{ kind: "asc" }, { match: "asc" }, { createdAt: "asc" }],
  });

  const epicIds = rules.filter((r) => r.kind === "EPIC").map((r) => r.match);
  const productIds = rules.filter((r) => r.kind === "PRODUCT").map((r) => r.match);
  const [epics, products] = await Promise.all([
    epicIds.length > 0
      ? db.epic.findMany({ where: { id: { in: epicIds }, workspaceId }, select: { id: true, name: true } })
      : [],
    productIds.length > 0
      ? db.product.findMany({ where: { id: { in: productIds }, workspaceId }, select: { id: true, name: true } })
      : [],
  ]);
  const names = new Map<string, string>([
    ...epics.map((e) => [e.id, e.name] as const),
    ...products.map((p) => [p.id, p.name] as const),
  ]);

  return rules.map((rule) => ({
    ...rule,
    matchLabel: rule.kind === "EPIC" || rule.kind === "PRODUCT" ? (names.get(rule.match) ?? null) : rule.match,
  }));
}

/**
 * Add a rule. The tag must belong to the workspace or be global. An epic or
 * product match must name one in this workspace; a type match must be a
 * ticket type; a repo match is stored as lowercase `owner/name`. Adding a rule
 * that already exists returns the existing one.
 */
export async function createTicketLabelRule({
  db,
  userId,
  workspaceId,
  kind,
  match,
  tagId,
}: {
  db: PrismaClient;
  userId: string;
  workspaceId: string;
  kind: TicketLabelRuleKind;
  match: string;
  tagId: string;
}) {
  await assertWorkspaceRole(db, userId, workspaceId, LABEL_RULE_ADMIN_ROLES);

  const normalised = normaliseRuleMatch(kind, match);
  if (!normalised) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        kind === "REPO"
          ? "Give the repo as owner/name, or paste a GitHub URL"
          : "The rule needs a value to match",
    });
  }

  const tag = await db.tag.findUnique({ where: { id: tagId }, select: { workspaceId: true } });
  if (!tag || (tag.workspaceId !== null && tag.workspaceId !== workspaceId)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "The label must belong to this workspace" });
  }

  if (kind === "TYPE" && !Object.values(TicketType).includes(normalised as TicketType)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `Unknown ticket type: ${normalised}` });
  }
  if (kind === "EPIC") {
    const epic = await db.epic.findFirst({ where: { id: normalised, workspaceId }, select: { id: true } });
    if (!epic) throw new TRPCError({ code: "BAD_REQUEST", message: "Epic not found in this workspace" });
  }
  if (kind === "PRODUCT") {
    const product = await db.product.findFirst({
      where: { id: normalised, workspaceId },
      select: { id: true },
    });
    if (!product) throw new TRPCError({ code: "BAD_REQUEST", message: "Product not found in this workspace" });
  }

  return db.ticketLabelRule.upsert({
    where: { workspaceId_kind_match_tagId: { workspaceId, kind, match: normalised, tagId } },
    create: { workspaceId, kind, match: normalised, tagId },
    update: {},
    select: RULE_SELECT,
  });
}

/** Delete a rule. Tickets keep every label the rule already added. */
export async function deleteTicketLabelRule({
  db,
  userId,
  ruleId,
}: {
  db: PrismaClient;
  userId: string;
  ruleId: string;
}) {
  const rule = await db.ticketLabelRule.findUnique({
    where: { id: ruleId },
    select: { workspaceId: true },
  });
  if (!rule) throw new TRPCError({ code: "NOT_FOUND", message: "Rule not found" });
  await assertWorkspaceRole(db, userId, rule.workspaceId, LABEL_RULE_ADMIN_ROLES);
  await db.ticketLabelRule.delete({ where: { id: ruleId } });
  return { id: ruleId };
}
