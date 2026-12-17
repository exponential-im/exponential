import type { PrismaClient, TicketLabelRuleKind, TicketType } from "@prisma/client";
import { PILLAR_CATEGORY } from "~/types/tag";

/**
 * Workspace label rules for tickets (#1007).
 *
 * A rule says "a ticket whose <kind> matches <match> gets tag <tagId>". Rules
 * run on every ticket create (inside `createTicketWithNumber`, which every
 * create path calls) and on updates that change `prUrl`, `epicId`, `type` or
 * `productId`. So a ticket gets the same labels whoever creates it: the UI,
 * tRPC, MCP, CLI, SDK, an agent or a webhook.
 *
 * Rules only add tags. They never replace the set and never remove a tag, so
 * a label a person removed by hand stays removed until the matched field
 * changes again, and a label a person added is never touched.
 */

export type LabelRuleTicket = {
  productId: string;
  type: TicketType;
  epicId: string | null;
  prUrl: string | null;
};

export type LabelRuleField = keyof LabelRuleTicket;

/** The ticket field each rule kind reads. */
export const RULE_KIND_FIELD: Record<TicketLabelRuleKind, LabelRuleField> = {
  REPO: "prUrl",
  EPIC: "epicId",
  TYPE: "type",
  PRODUCT: "productId",
};

export const LABEL_RULE_FIELDS: readonly LabelRuleField[] = ["prUrl", "epicId", "type", "productId"];

const REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * `owner/name`, lowercased, from a GitHub URL: a web URL
 * (`https://github.com/o/n/pull/1`, `.../tree/branch`), an API URL
 * (`https://api.github.com/repos/o/n/pulls/1`) or an SSH clone address
 * (`git@github.com:o/n.git`). The host is checked, so `github.com` elsewhere
 * in the text never matches. Null when the text is not a GitHub repo URL.
 */
export function repoFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let segments: string[];
  const ssh = /^git@github\.com:(.+)$/i.exec(url.trim());
  if (ssh) {
    segments = ssh[1]!.split("/");
  } else {
    let parsed: URL;
    const text = url.trim();
    try {
      // Accept a stored value without a scheme, e.g. `github.com/o/n/pull/1`.
      parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    segments = parsed.pathname.split("/").filter((s) => s.length > 0);
    if (host === "api.github.com") {
      if (segments[0] !== "repos") return null;
      segments = segments.slice(1);
    } else if (host !== "github.com" && host !== "www.github.com") {
      return null;
    }
  }
  const owner = segments[0];
  const name = segments[1]?.replace(/\.git$/i, "");
  if (!owner || !name || !REPO_SEGMENT.test(owner) || !REPO_SEGMENT.test(name)) return null;
  return `${owner}/${name}`.toLowerCase();
}

/**
 * Normalise a rule's `match` for storage and comparison. A repo match accepts
 * `owner/name` or any GitHub URL and is stored as lowercase `owner/name`.
 * Returns null when the value cannot be a match for that kind.
 */
export function normaliseRuleMatch(kind: TicketLabelRuleKind, raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0) return null;
  if (kind === "REPO") {
    const fromUrl = repoFromUrl(value);
    if (fromUrl) return fromUrl;
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) ? value.toLowerCase() : null;
  }
  if (kind === "TYPE") return value.toUpperCase();
  return value;
}

/** The value a rule of `kind` is compared with, for this ticket. */
function ticketValue(kind: TicketLabelRuleKind, ticket: LabelRuleTicket): string | null {
  switch (kind) {
    case "REPO":
      return repoFromUrl(ticket.prUrl);
    case "EPIC":
      return ticket.epicId;
    case "TYPE":
      return ticket.type;
    case "PRODUCT":
      return ticket.productId;
  }
}

/**
 * The tag ids the rules give `ticket`. Pure: the caller loads the rules.
 * `kinds` limits the run to rules whose field changed (an update); omit it to
 * run every rule (a create).
 */
export function matchLabelRules(
  rules: readonly { kind: TicketLabelRuleKind; match: string; tagId: string }[],
  ticket: LabelRuleTicket,
  kinds?: ReadonlySet<TicketLabelRuleKind>,
): string[] {
  const tagIds = new Set<string>();
  for (const rule of rules) {
    if (kinds && !kinds.has(rule.kind)) continue;
    const value = ticketValue(rule.kind, ticket);
    if (value !== null && value === rule.match) tagIds.add(rule.tagId);
  }
  return [...tagIds];
}

/** Rule kinds whose field differs between `before` and `after`. */
export function changedRuleKinds(
  before: LabelRuleTicket,
  after: Partial<LabelRuleTicket>,
): Set<TicketLabelRuleKind> {
  const kinds = new Set<TicketLabelRuleKind>();
  for (const [kind, field] of Object.entries(RULE_KIND_FIELD) as [TicketLabelRuleKind, LabelRuleField][]) {
    const next = after[field];
    if (next !== undefined && next !== before[field]) kinds.add(kind);
  }
  return kinds;
}

export interface LabelRuleResult {
  /** Tag ids the rules added that the ticket did not already carry. */
  addedTagIds: string[];
}

/**
 * Run the workspace's rules for one ticket and add the matching tags. Never
 * throws: a broken rule must not fail a ticket save, so errors are logged and
 * the result is empty. Archived tags (inactive Pillars) are skipped, and a
 * tag outside the workspace is never written even if a stale rule names it.
 */
export async function applyTicketLabelRules(
  db: PrismaClient,
  params: {
    ticketId: string;
    workspaceId: string;
    ticket: LabelRuleTicket;
    /** Rule kinds to run. Omit on create to run every rule. */
    kinds?: ReadonlySet<TicketLabelRuleKind>;
  },
): Promise<LabelRuleResult> {
  const { ticketId, workspaceId, ticket, kinds } = params;
  if (kinds?.size === 0) return { addedTagIds: [] };
  try {
    const rules = await db.ticketLabelRule.findMany({
      where: {
        workspaceId,
        ...(kinds ? { kind: { in: [...kinds] } } : {}),
        tag: { archivedAt: null, OR: [{ workspaceId }, { workspaceId: null }] },
      },
      select: { kind: true, match: true, tagId: true },
    });
    const tagIds = matchLabelRules(rules, ticket, kinds);
    if (tagIds.length === 0) return { addedTagIds: [] };

    const existing = await db.ticketTag.findMany({
      where: { ticketId, tagId: { in: tagIds } },
      select: { tagId: true },
    });
    const have = new Set(existing.map((row) => row.tagId));
    const addedTagIds = tagIds.filter((id) => !have.has(id));
    if (addedTagIds.length === 0) return { addedTagIds };

    // Add only. skipDuplicates covers a person or agent adding the same tag
    // between the read above and this write.
    await db.ticketTag.createMany({
      data: addedTagIds.map((tagId) => ({ ticketId, tagId })),
      skipDuplicates: true,
    });
    return { addedTagIds };
  } catch (error) {
    console.error("[ticketLabelRules] applying rules failed (non-fatal):", error);
    return { addedTagIds: [] };
  }
}

/**
 * Warnings for a saved ticket, for the MCP/CLI create response and the UI.
 * Today one: the ticket has no Pillar while the workspace has active Pillars.
 * A Pillar the ticket takes from its epic or feature counts (ADR-0086).
 * A workspace without Pillars gets no warning. Never blocks the save.
 */
export async function ticketLabelWarnings(
  db: PrismaClient,
  params: { ticketId: string; workspaceId: string },
): Promise<string[]> {
  try {
    const pillars = await db.tag.findMany({
      where: { workspaceId: params.workspaceId, category: PILLAR_CATEGORY, archivedAt: null },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
    if (pillars.length === 0) return [];
    const pillar = { some: { tag: { category: PILLAR_CATEGORY } } };
    const underAPillar = await db.ticket.count({
      where: {
        id: params.ticketId,
        OR: [{ tags: pillar }, { epic: { tags: pillar } }, { feature: { tags: pillar } }],
      },
    });
    if (underAPillar > 0) return [];
    return [noPillarWarning(pillars.map((p) => p.name))];
  } catch (error) {
    console.error("[ticketLabelRules] computing warnings failed (non-fatal):", error);
    return [];
  }
}

export function noPillarWarning(pillarNames: readonly string[]): string {
  return `This ticket has no Pillar. Add one of: ${pillarNames.join(", ")}. Add it as a label; do not replace the ticket's other labels.`;
}
