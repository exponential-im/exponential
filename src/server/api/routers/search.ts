import { z } from "zod";
import type { Prisma, PrismaClient } from "@prisma/client";
import { assertHumanPrincipal, createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
  buildActionAccessWhere,
  buildDecisionAccessWhereAcrossWorkspaces,
  buildKnowledgePageAccessWhere,
  buildProjectAccessWhere,
  buildTranscriptionAccessWhere,
  buildWorkspaceAccessWhere,
  buildWorkspaceDirectMemberWhere,
  buildWorkspaceVisibilityWhere,
  buildWorkspaceWriteWhere,
  getWorkspaceMembership,
  isWorkspaceGuest,
} from "~/server/services/access";
import { stripHtml } from "~/lib/utils";
import { PILLAR_CATEGORY } from "~/types/tag";
import { pillarPath } from "~/lib/pillars/pillarPath";
import { decisionPath, formatDecisionLabel, parseDecisionLabel } from "~/lib/decision-label";
import { CRM_CONTACT_TYPE_TRIGGER } from "~/server/services/crm/automation/triggerResolver";
import { resolveResourceScope, visibleResourceRows } from "~/server/api/routers/resource";
import { ticketUrlId } from "~/lib/fun-ids";
import { searchTicketsIdFirst } from "~/plugins/product/server/services/ticketTextSearch";
import { getKnowledgeService } from "~/server/services/KnowledgeService";
import { resolvePrincipal } from "~/server/services/access/principal";
import { isAiConfigured } from "~/server/services/ai/requireAi";

/**
 * Global search — the server-side equivalent of the Cmd+K palette
 * (CommandPalette.tsx), exposed so the CLI, MCP server, and other API
 * consumers get the same results the app shows. Each entity block mirrors
 * the access scoping of that entity's canonical list procedure; when adding
 * a block, copy the where-clause semantics from the router named in its
 * comment rather than inventing new scoping.
 */

export interface SearchResult {
  type:
    | "workspace"
    | "project"
    | "action"
    | "goal"
    | "keyResult"
    | "ticket"
    | "feature"
    | "epic"
    | "cycle"
    | "page"
    | "meeting"
    | "ceremony"
    | "contact"
    | "organization"
    | "product"
    | "decision"
    | "adr"
    | "pillar"
    | "insight"
    | "research"
    | "retrospective"
    | "scope"
    | "resource"
    | "deal"
    | "crmList"
    | "automation"
    | "form"
    | "team"
    | "person";
  id: string;
  title: string;
  subtitle: string | null;
  workspace: { id: string; slug: string; name: string } | null;
  url: string | null;
}

const searchInput = z.object({
  query: z.string().trim().min(1).max(200),
  workspaceId: z.string().optional(),
  /** Max results per entity type. */
  limit: z.number().int().min(1).max(25).default(10),
});

type SearchArgs = {
  db: PrismaClient;
  userId: string;
  q: string;
  workspaceId?: string;
  limit: number;
  /** A person signed in as themselves, not an agent (the humanOnlyProcedure gate). */
  isPerson: boolean;
  /** The Resource rows the caller may read (resource.list's rule). */
  resourceRows: () => Promise<Prisma.ResourceWhereInput>;
};

const insensitive = (q: string) => ({ contains: q, mode: "insensitive" as const });

// Mirrors workspace.list (buildWorkspaceVisibilityWhere).
async function searchWorkspaces({ db, userId, q, limit }: SearchArgs): Promise<SearchResult[]> {
  const workspaces = await db.workspace.findMany({
    where: { AND: [buildWorkspaceVisibilityWhere(userId), { name: insensitive(q) }] },
    select: { id: true, name: true, slug: true },
    take: limit,
  });
  return workspaces.map((w) => ({
    type: "workspace",
    id: w.id,
    title: w.name,
    subtitle: null,
    workspace: { id: w.id, slug: w.slug, name: w.name },
    url: `/w/${w.slug}/home`,
  }));
}

// Mirrors project.getAll (buildProjectAccessWhere, guest scope when
// workspace-scoped).
async function searchProjects({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const isGuest = workspaceId ? await isWorkspaceGuest(db, userId, workspaceId) : false;
  const accessWhere = isGuest
    ? { projectMembers: { some: { userId } } }
    : buildProjectAccessWhere(userId);

  const projects = await db.project.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      ...accessWhere,
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    take: limit,
  });
  return projects.map((p) => ({
    type: "project",
    id: p.id,
    title: p.name,
    subtitle: p.status,
    workspace: p.workspace,
    url: p.workspace ? `/w/${p.workspace.slug}/projects/${p.slug}` : null,
  }));
}

// Mirrors action.searchByTitle: the canonical bulk resolver
// (buildActionAccessWhere) rather than getAll's deliberately personal scope —
// per the access-control rule that bulk permission scoping goes through the
// centralized resolver. Matches on the raw name (names can contain HTML; the
// stored markup is stripped from the returned title, so a query can in rare
// cases match markup that is not visible in the title).
async function searchActions({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const actions = await db.action.findMany({
    where: {
      ...buildActionAccessWhere(userId),
      ...(workspaceId
        ? { AND: [{ OR: [{ workspaceId }, { project: { workspaceId } }] }] }
        : {}),
      status: { notIn: ["DELETED", "DRAFT"] },
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      kanbanStatus: true,
      workspace: { select: { id: true, slug: true, name: true } },
      project: {
        select: {
          name: true,
          workspace: { select: { id: true, slug: true, name: true } },
        },
      },
    },
    take: limit,
  });
  return actions.map((a) => {
    const workspace = a.workspace ?? a.project?.workspace ?? null;
    return {
      type: "action" as const,
      id: a.id,
      title: stripHtml(a.name),
      subtitle: a.project?.name ?? a.kanbanStatus,
      workspace,
      url: workspace ? `/w/${workspace.slug}/actions/${a.id}` : null,
    };
  });
}

// Mirrors goal.getAllMyGoals: all goals of workspaces the caller belongs to,
// plus personally-owned goals when searching across workspaces.
async function searchGoals({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  if (workspaceId) {
    const membership = await getWorkspaceMembership(db, userId, workspaceId);
    if (!membership) return [];
  }
  const goals = await db.goal.findMany({
    where: {
      ...(workspaceId
        ? { workspaceId }
        : {
            // Strict membership (direct or team), matching the
            // getWorkspaceMembership gate — guests don't see workspace goals.
            OR: [
              { userId },
              { workspace: { is: buildWorkspaceAccessWhere(userId) } },
            ],
          }),
      title: insensitive(q),
    },
    select: {
      id: true,
      title: true,
      status: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    take: limit,
  });
  return goals.map((g) => ({
    type: "goal",
    id: String(g.id),
    title: g.title,
    subtitle: g.status,
    workspace: g.workspace,
    url: g.workspace ? `/w/${g.workspace.slug}/goals/${g.id}` : null,
  }));
}

// Mirrors okr.getByObjective's workspace mode: all workspace OKRs are visible
// to members; otherwise personally-owned key results.
async function searchKeyResults({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  if (workspaceId) {
    const membership = await getWorkspaceMembership(db, userId, workspaceId);
    if (!membership) return [];
  }
  const keyResults = await db.keyResult.findMany({
    where: {
      ...(workspaceId
        ? { workspaceId }
        : {
            OR: [
              { userId },
              { workspace: { is: buildWorkspaceAccessWhere(userId) } },
            ],
          }),
      title: insensitive(q),
    },
    select: {
      id: true,
      title: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    take: limit,
  });
  return keyResults.map((kr) => ({
    type: "keyResult",
    id: kr.id,
    title: kr.title,
    subtitle: null,
    workspace: kr.workspace,
    // Deep link into the OKR drawer, as FavouritesNav does.
    url: kr.workspace ? `/w/${kr.workspace.slug}/goals?tab=okrs&drawer=keyResult:${kr.id}` : null,
  }));
}

// Mirrors ticket.list's assertWorkspaceAccess gate (direct or team-based
// workspace membership via the ticket's product; guests denied). A query that
// names a ticket (`snappy.thunder`, `42`, `#42`, `EXP-42`) puts that ticket
// first; see searchTicketsIdFirst.
async function searchTickets({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const accessWhere: Prisma.TicketWhereInput = {
    product: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: { is: buildWorkspaceAccessWhere(userId) },
    },
  };
  const tickets = await searchTicketsIdFirst({
    query: q,
    limit,
    find: (match, take, skip = 0) =>
      db.ticket.findMany({
        where: { AND: [accessWhere, match] },
        select: {
          id: true,
          title: true,
          number: true,
          shortId: true,
          status: true,
          product: {
            select: {
              slug: true,
              name: true,
              workspace: { select: { id: true, slug: true, name: true } },
            },
          },
        },
        orderBy: { updatedAt: "desc" },
        take,
        ...(skip > 0 ? { skip } : {}),
      }),
    productName: (t) => t.product.name,
  });
  return tickets.map((t) => ({
    type: "ticket",
    id: t.id,
    title: t.title,
    subtitle: `${t.shortId ?? (t.number > 0 ? `#${t.number}` : "")} ${t.status}`.trim(),
    workspace: t.product.workspace,
    url: `/w/${t.product.workspace.slug}/products/${t.product.slug}/tickets/${t.shortId ?? ticketUrlId(t)}`,
  }));
}

// Same workspace-membership-via-product gate as tickets.
async function searchFeatures({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const features = await db.feature.findMany({
    where: {
      product: {
        ...(workspaceId ? { workspaceId } : {}),
        workspace: { is: buildWorkspaceAccessWhere(userId) },
      },
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      status: true,
      product: {
        select: { slug: true, workspace: { select: { id: true, slug: true, name: true } } },
      },
    },
    take: limit,
  });
  return features.map((f) => ({
    type: "feature",
    id: f.id,
    title: f.name,
    subtitle: f.status,
    workspace: f.product.workspace,
    url: `/w/${f.product.workspace.slug}/products/${f.product.slug}/features/${f.id}`,
  }));
}

// Mirrors the epic router's gate: direct or team-based workspace membership
// (getWorkspaceMembership; guests denied).
async function searchEpics({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const epics = await db.epic.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: { is: buildWorkspaceAccessWhere(userId) },
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      status: true,
      workspace: { select: { id: true, slug: true, name: true } },
      product: { select: { slug: true } },
    },
    take: limit,
  });
  return epics.map((e) => ({
    type: "epic",
    id: e.id,
    title: e.name,
    subtitle: e.status,
    workspace: e.workspace,
    // The detail route is product-nested. An epic still awaiting its product
    // (pre-backfill) has nowhere to point, so it stays unlinked.
    url: e.product
      ? `/w/${e.workspace.slug}/products/${e.product.slug}/epics/${e.id}`
      : null,
  }));
}

// A cycle is a `List` row with listType SPRINT. Mirrors the cycle router's
// gate: direct or team-based workspace membership (assertWorkspaceAccess
// "view", guests denied).
//
// The current cycle is the one you most often look for, so active cycles are
// fetched first and the rest fill what is left of the limit. Ranking has to
// happen in the query, not after it: the Cycles tab auto-generates upcoming
// cycles, and with a plain newest-first `take` those future cycles fill the
// limit and push the active one out of the results.
async function searchCycles({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const where: Prisma.ListWhereInput = {
    listType: "SPRINT",
    ...(workspaceId ? { workspaceId } : {}),
    workspace: { is: buildWorkspaceAccessWhere(userId) },
    name: insensitive(q),
  };
  const select = {
    id: true,
    name: true,
    status: true,
    startDate: true,
    endDate: true,
    workspace: { select: { id: true, slug: true, name: true } },
    product: { select: { slug: true, name: true } },
  } satisfies Prisma.ListSelect;
  // Undated legacy cycles go last; Postgres would otherwise put nulls first.
  const orderBy: Prisma.ListOrderByWithRelationInput[] = [
    { startDate: { sort: "desc", nulls: "last" } },
    { createdAt: "desc" },
  ];

  const active = await db.list.findMany({
    where: { AND: [where, { status: "ACTIVE" }] },
    select,
    orderBy,
    take: limit,
  });
  const rest =
    active.length < limit
      ? await db.list.findMany({
          where: { AND: [where, { status: { not: "ACTIVE" } }] },
          select,
          orderBy,
          take: limit - active.length,
        })
      : [];

  return [...active, ...rest].map((c) => ({
    type: "cycle" as const,
    id: c.id,
    title: c.name,
    // Cycle names repeat across products and restarts ("Cycle 3" more than
    // once), so the subtitle carries what tells two of them apart.
    subtitle: [c.product?.name, c.status, cycleDates(c.startDate, c.endDate)]
      .filter(Boolean)
      .join(" · "),
    workspace: c.workspace,
    // The detail route is product-nested. A legacy workspace-shared cycle
    // (productId null) has no product to sit under, so it stays unlinked.
    url: c.product
      ? `/w/${c.workspace.slug}/products/${c.product.slug}/cycles/${c.id}`
      : null,
  }));
}

/** "2026-11-13 → 2026-11-25", or null when the cycle is undated. */
function cycleDates(start: Date | null, end: Date | null): string | null {
  const day = (d: Date) => d.toISOString().slice(0, 10);
  if (start && end) return `${day(start)} → ${day(end)}`;
  if (start) return `from ${day(start)}`;
  return null;
}

// Mirrors page.list (buildKnowledgePageAccessWhere, ADR-0033).
async function searchPages({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const pages = await db.knowledgePage.findMany({
    where: {
      AND: [
        buildKnowledgePageAccessWhere(userId),
        ...(workspaceId ? [{ workspaceId }] : []),
        { title: insensitive(q) },
      ],
    },
    select: {
      id: true,
      title: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    take: limit,
  });
  return pages.map((p) => ({
    type: "page",
    id: p.id,
    title: p.title,
    subtitle: null,
    workspace: p.workspace,
    url: `/w/${p.workspace.slug}/pages/${p.id}`,
  }));
}

// Mirrors transcription list (buildTranscriptionAccessWhere), unarchived only.
async function searchMeetings({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const sessions = await db.transcriptionSession.findMany({
    where: {
      AND: [
        buildTranscriptionAccessWhere(userId),
        { archivedAt: null },
        ...(workspaceId ? [{ OR: [{ workspaceId }, { project: { workspaceId } }] }] : []),
        { title: insensitive(q) },
      ],
    },
    select: {
      id: true,
      title: true,
      workspace: { select: { id: true, slug: true, name: true } },
      project: { select: { workspace: { select: { id: true, slug: true, name: true } } } },
    },
    take: limit,
  });
  return sessions.map((s) => ({
    type: "meeting",
    id: s.id,
    title: s.title ?? "Untitled meeting",
    subtitle: null,
    workspace: s.workspace ?? s.project?.workspace ?? null,
    url: `/recording/${s.id}`,
  }));
}

// Mirrors ceremony.list: workspace view access (direct or team-based, the
// requireWorkspaceMembership("view") gate), active recurring ceremonies only.
// One-offs are project meetings, never listed as ceremonies (ADR-0059).
async function searchCeremonies({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const ceremonies = await db.ceremony.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: { is: buildWorkspaceAccessWhere(userId) },
      isOneOff: false,
      isActive: true,
      OR: [{ name: insensitive(q) }, { aliases: { has: q } }],
    },
    select: {
      id: true,
      name: true,
      product: { select: { name: true } },
      workspace: { select: { id: true, slug: true, name: true } },
    },
    orderBy: { name: "asc" },
    take: limit,
  });
  return ceremonies.map((c) => ({
    type: "ceremony",
    id: c.id,
    title: c.name,
    subtitle: c.product?.name ?? null,
    workspace: c.workspace,
    url: `/w/${c.workspace.slug}/ceremonies/${c.id}`,
  }));
}

// Mirrors the CRM routers' gate: DIRECT workspace membership only.
async function searchContacts({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const contacts = await db.crmContact.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: buildWorkspaceDirectMemberWhere(userId),
      OR: [{ firstName: insensitive(q) }, { lastName: insensitive(q) }],
    },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    take: limit,
  });
  return contacts.map((c) => ({
    type: "contact",
    id: c.id,
    title: [c.firstName, c.lastName].filter(Boolean).join(" ") || "Unnamed contact",
    subtitle: null,
    workspace: c.workspace,
    url: `/w/${c.workspace.slug}/crm/contacts/${c.id}`,
  }));
}

// Same direct-membership gate as contacts.
async function searchOrganizations({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const organizations = await db.crmOrganization.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: buildWorkspaceDirectMemberWhere(userId),
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      industry: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    take: limit,
  });
  return organizations.map((o) => ({
    type: "organization",
    id: o.id,
    title: o.name,
    subtitle: o.industry,
    workspace: o.workspace,
    url: `/w/${o.workspace.slug}/crm/organizations/${o.id}`,
  }));
}

// Mirrors product.list's assertWorkspaceAccess gate (direct or team-based).
async function searchProducts({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const products = await db.product.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: { is: buildWorkspaceAccessWhere(userId) },
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    take: limit,
  });
  return products.map((p) => ({
    type: "product",
    id: p.id,
    title: p.name,
    subtitle: null,
    workspace: p.workspace,
    url: `/w/${p.workspace.slug}/products/${p.slug}`,
  }));
}

/** The first line of a long text, cut to a length a result row can show. */
function oneLine(text: string, max = 120): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// Mirrors decision.list (buildDecisionAccessWhere): confirmed Decisions only
// (the builder itself carries `reviewState: CONFIRMED`; the list adds no
// default filter of its own), visible through the meeting, the project or
// the workspace. Matches the
// title, the statement (older rows have no title) and a `D-0042` label.
async function searchDecisions({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const number = parseDecisionLabel(q);
  const decisions = await db.decision.findMany({
    where: {
      AND: [
        buildDecisionAccessWhereAcrossWorkspaces(userId),
        ...(workspaceId ? [{ workspaceId }] : []),
        {
          OR: [
            { title: insensitive(q) },
            { statement: insensitive(q) },
            ...(number !== null ? [{ number }] : []),
          ],
        },
      ],
    },
    select: {
      id: true,
      number: true,
      title: true,
      statement: true,
      status: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  return decisions.map((d) => ({
    type: "decision",
    id: d.id,
    title: d.title ?? oneLine(d.statement),
    subtitle: `${formatDecisionLabel(d.number)} ${d.status}`,
    workspace: d.workspace,
    url: decisionPath(d.workspace.slug, d.number),
  }));
}

// Mirrors adr.list: a person only (never an agent), with edit rights in the
// workspace, and only ADRs of repositories enrolled in ADR sync.
async function searchAdrs({ db, userId, q, workspaceId, limit, isPerson }: SearchArgs): Promise<SearchResult[]> {
  if (!isPerson) return [];
  const adrs = await db.adrDocument.findMany({
    where: {
      deletedAt: null,
      title: insensitive(q),
      repository: {
        ...(workspaceId ? { workspaceId } : {}),
        workspace: buildWorkspaceWriteWhere(userId),
        adrSyncConfigs: { some: {} },
      },
    },
    select: {
      id: true,
      title: true,
      number: true,
      status: true,
      repository: { select: { workspace: { select: { id: true, slug: true, name: true } } } },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  return adrs.map((a) => ({
    type: "adr",
    id: a.id,
    title: a.title,
    subtitle: `${a.number !== null ? `ADR-${String(a.number).padStart(4, "0")} ` : ""}${a.status}`,
    workspace: a.repository.workspace,
    url: `/w/${a.repository.workspace.slug}/decisions/${a.id}`,
  }));
}

// Mirrors pillar.list: workspace membership (direct or team-based), active
// Pillars only.
async function searchPillars({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const pillars = await db.tag.findMany({
    where: {
      category: PILLAR_CATEGORY,
      archivedAt: null,
      ...(workspaceId ? { workspaceId } : {}),
      workspace: { is: buildWorkspaceAccessWhere(userId) },
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    orderBy: { name: "asc" },
    take: limit,
  });
  return pillars.map((p) => ({
    type: "pillar",
    id: p.id,
    title: p.name,
    subtitle: null,
    workspace: p.workspace,
    url: p.workspace ? pillarPath(p.workspace.slug, p) : null,
  }));
}

// Same workspace-membership-via-product gate as tickets (insight.list's
// loadProductWithAccess). Duplicates defer to their canonical insight, as in
// the list.
async function searchInsights({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const insights = await db.insight.findMany({
    where: {
      product: {
        ...(workspaceId ? { workspaceId } : {}),
        workspace: { is: buildWorkspaceAccessWhere(userId) },
      },
      duplicateOfId: null,
      title: insensitive(q),
    },
    select: {
      id: true,
      title: true,
      type: true,
      status: true,
      product: {
        select: { slug: true, workspace: { select: { id: true, slug: true, name: true } } },
      },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  return insights.map((i) => ({
    type: "insight",
    id: i.id,
    title: i.title,
    subtitle: `${i.type} ${i.status}`,
    workspace: i.product.workspace,
    url: `/w/${i.product.workspace.slug}/products/${i.product.slug}/insights/${i.id}`,
  }));
}

// Same gate as insights (research.list's loadProductWithAccess).
async function searchResearch({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const research = await db.research.findMany({
    where: {
      product: {
        ...(workspaceId ? { workspaceId } : {}),
        workspace: { is: buildWorkspaceAccessWhere(userId) },
      },
      title: insensitive(q),
    },
    select: {
      id: true,
      title: true,
      type: true,
      product: {
        select: { slug: true, workspace: { select: { id: true, slug: true, name: true } } },
      },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  return research.map((r) => ({
    type: "research",
    id: r.id,
    title: r.title,
    subtitle: r.type,
    workspace: r.product.workspace,
    url: `/w/${r.product.workspace.slug}/products/${r.product.slug}/research/${r.id}`,
  }));
}

// Mirrors retrospective.list's assertWorkspaceAccess gate (direct or
// team-based workspace membership).
async function searchRetrospectives({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const retros = await db.retrospective.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: { is: buildWorkspaceAccessWhere(userId) },
      title: insensitive(q),
    },
    select: {
      id: true,
      title: true,
      workspace: { select: { id: true, slug: true, name: true } },
      product: { select: { slug: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  return retros.map((r) => ({
    type: "retrospective",
    id: r.id,
    title: r.title,
    subtitle: null,
    workspace: r.workspace,
    // The detail route is product-nested, so a retrospective with no product
    // stays unlinked, like an epic or a cycle with none.
    url: r.product
      ? `/w/${r.workspace.slug}/products/${r.product.slug}/retrospectives/${r.id}`
      : null,
  }));
}

// Same gate as features: a scope is read through its feature's product. A
// scope has no name, so the match is on its description and the row names
// the feature and version it belongs to.
async function searchScopes({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const scopes = await db.featureScope.findMany({
    where: {
      feature: {
        product: {
          ...(workspaceId ? { workspaceId } : {}),
          workspace: { is: buildWorkspaceAccessWhere(userId) },
        },
      },
      description: insensitive(q),
    },
    select: {
      id: true,
      version: true,
      description: true,
      feature: {
        select: {
          id: true,
          name: true,
          product: {
            select: { slug: true, workspace: { select: { id: true, slug: true, name: true } } },
          },
        },
      },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  return scopes.map((s) => ({
    type: "scope",
    id: s.id,
    title: oneLine(s.description),
    subtitle: `${s.feature.name} ${s.version}`,
    workspace: s.feature.product.workspace,
    url: `/w/${s.feature.product.workspace.slug}/products/${s.feature.product.slug}/features/${s.feature.id}/scopes/${s.id}`,
  }));
}

// Mirrors resource.list: the caller's own Resources, and for a person the
// ones filed under Projects they are in (ADR-0082); an agent reaches only its
// owner's rows in its delegated workspaces (ADR-0079). Unarchived only. As in
// the list, a workspace-scoped search keeps the caller's workspace-less rows.
async function searchResources({ db, q, workspaceId, limit, resourceRows }: SearchArgs): Promise<SearchResult[]> {
  const resources = await db.resource.findMany({
    where: {
      AND: [
        await resourceRows(),
        ...(workspaceId ? [{ OR: [{ workspaceId }, { workspaceId: null }] }] : []),
        { archivedAt: null, title: insensitive(q) },
      ],
    },
    select: {
      id: true,
      title: true,
      contentType: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  return resources.map((r) => ({
    type: "resource",
    id: r.id,
    title: r.title,
    subtitle: r.contentType,
    workspace: r.workspace,
    url: r.workspace ? `/w/${r.workspace.slug}/knowledge-base/${r.id}` : `/knowledge-base/${r.id}`,
  }));
}

// Mirrors pipeline.getDeals (requireProjectAccess "view"): a deal is read
// through its pipeline project.
async function searchDeals({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const deals = await db.deal.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      project: buildProjectAccessWhere(userId),
      title: insensitive(q),
    },
    select: {
      id: true,
      title: true,
      projectId: true,
      stage: { select: { name: true } },
      workspace: { select: { id: true, slug: true, name: true } },
    },
    orderBy: { updatedAt: "desc" },
    take: limit,
  });
  return deals.map((d) => ({
    type: "deal",
    id: d.id,
    title: d.title,
    subtitle: d.stage.name,
    workspace: d.workspace,
    url: `/w/${d.workspace.slug}/crm/pipeline?pipeline=${d.projectId}&deal=${d.id}`,
  }));
}

// Mirrors collection.list (requireWorkspaceMembership "view": direct or
// team-based workspace membership).
async function searchCrmLists({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const lists = await db.collection.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: { is: buildWorkspaceAccessWhere(userId) },
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    orderBy: { name: "asc" },
    take: limit,
  });
  return lists.map((l) => ({
    type: "crmList",
    id: l.id,
    title: l.name,
    subtitle: null,
    workspace: l.workspace,
    url: `/w/${l.workspace.slug}/crm/lists/${l.id}`,
  }));
}

// Mirrors crmAutomation.list: DIRECT workspace membership only, CRM
// automations only (other workflow definitions have no page here).
async function searchAutomations({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const automations = await db.workflowDefinition.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: buildWorkspaceDirectMemberWhere(userId),
      triggerType: CRM_CONTACT_TYPE_TRIGGER,
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    orderBy: { name: "asc" },
    take: limit,
  });
  return automations.map((a) => ({
    type: "automation",
    id: a.id,
    title: a.name,
    subtitle: null,
    workspace: a.workspace,
    url: `/w/${a.workspace.slug}/crm/automations/${a.id}`,
  }));
}

// Mirrors form.list: DIRECT workspace membership only.
async function searchForms({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const forms = await db.form.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      workspace: buildWorkspaceDirectMemberWhere(userId),
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      isActive: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    orderBy: { name: "asc" },
    take: limit,
  });
  return forms.map((f) => ({
    type: "form",
    id: f.id,
    title: f.name,
    subtitle: f.isActive ? "Active" : "Inactive",
    workspace: f.workspace,
    url: `/w/${f.workspace.slug}/crm/forms/${f.id}`,
  }));
}

// Mirrors team.list: only the teams the caller is a member of.
async function searchTeams({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const teams = await db.team.findMany({
    where: {
      members: { some: { userId } },
      ...(workspaceId ? { workspaceId } : {}),
      name: insensitive(q),
    },
    select: {
      id: true,
      name: true,
      slug: true,
      workspace: { select: { id: true, slug: true, name: true } },
    },
    orderBy: { name: "asc" },
    take: limit,
  });
  return teams.map((t) => ({
    type: "team",
    id: t.id,
    title: t.name,
    subtitle: null,
    workspace: t.workspace,
    url: `/teams/${t.slug}`,
  }));
}

// Mirrors the Person page's first rule (resolvePersonScope): someone who
// belongs, directly or through a team, to a workspace the caller belongs to.
// Narrower than the page on purpose: a departed teammate the page still
// shows through their old activity is not listed here. Matches the name only,
// never the email.
async function searchPeople({ db, userId, q, workspaceId, limit }: SearchArgs): Promise<SearchResult[]> {
  const shared: Prisma.WorkspaceWhereInput = {
    AND: [buildWorkspaceAccessWhere(userId), ...(workspaceId ? [{ id: workspaceId }] : [])],
  };
  const people = await db.user.findMany({
    where: {
      name: insensitive(q),
      OR: [
        { workspaceMemberships: { some: { workspace: shared } } },
        { teams: { some: { team: { workspace: { is: shared } } } } },
      ],
    },
    select: { id: true, name: true, handle: true, isAgent: true },
    orderBy: { name: "asc" },
    take: limit,
  });
  return people.map((p) => ({
    type: "person",
    id: p.id,
    title: p.name ?? "Unnamed person",
    subtitle: p.isAgent ? "Agent" : null,
    workspace: null,
    url: `/people/${p.handle ?? p.id}`,
  }));
}

/** One Knowledge Base hit: the best-matching chunk of one indexed source. */
export interface KnowledgeSearchResult {
  sourceType: "transcription" | "resource" | "document" | "page";
  sourceId: string;
  title: string;
  /** The matching chunk, whitespace-collapsed and cut to a one-line preview. */
  snippet: string;
  similarity: number;
  /** In-app route, or the source's own URL when `external`. */
  url: string;
  external: boolean;
}

const knowledgeSearchInput = z.object({
  // Semantic matching on one or two letters returns noise, and every call
  // pays for an embedding — so the bar is higher than the title search's.
  query: z.string().trim().min(3).max(200),
  workspaceId: z.string(),
  /** Max sources returned (each source contributes its best chunk). */
  limit: z.number().int().min(1).max(20).default(5),
  /** Restrict to these source kinds; default is every kind the caller can see. */
  sourceTypes: z
    .array(z.enum(["transcription", "resource", "document", "page"]))
    .min(1)
    .optional(),
});

// Nearest-neighbour search always returns *something*; below this cosine
// similarity a chunk is unrelated to the query. Same cut-off the agent's
// semantic search defaults to (knowledgeChunk.semanticSearch).
const KNOWLEDGE_MIN_SIMILARITY = 0.3;

/** Source kinds that can produce a result (a document has no URL yet). */
const SEARCHABLE_KNOWLEDGE_SOURCES: ("transcription" | "resource" | "page")[] = [
  "transcription",
  "resource",
  "page",
];

// Several chunks of one long transcript often outrank everything else, so
// fetch extra and keep each source's best chunk.
const KNOWLEDGE_CHUNKS_PER_RESULT = 4;

const SNIPPET_LENGTH = 140;

function snippetOf(content: string): string {
  const flat = content.replace(/\s+/g, " ").trim();
  return flat.length > SNIPPET_LENGTH ? `${flat.slice(0, SNIPPET_LENGTH - 1)}…` : flat;
}

export const searchRouter = createTRPCRouter({
  global: protectedProcedure.input(searchInput).query(async ({ ctx, input }) => {
    const args: SearchArgs = {
      db: ctx.db,
      userId: ctx.session.user.id,
      q: input.query,
      workspaceId: input.workspaceId,
      limit: input.limit,
      isPerson: await assertHumanPrincipal(ctx).then(
        () => true,
        () => false,
      ),
      resourceRows: async () => visibleResourceRows(ctx.db, await resolveResourceScope(ctx)),
    };

    const groups = await Promise.all([
      searchWorkspaces(args),
      searchProjects(args),
      searchActions(args),
      searchGoals(args),
      searchKeyResults(args),
      searchTickets(args),
      searchFeatures(args),
      searchEpics(args),
      searchCycles(args),
      searchPages(args),
      searchMeetings(args),
      searchCeremonies(args),
      searchContacts(args),
      searchOrganizations(args),
      searchProducts(args),
      searchDecisions(args),
      searchAdrs(args),
      searchPillars(args),
      searchInsights(args),
      searchResearch(args),
      searchRetrospectives(args),
      searchScopes(args),
      searchResources(args),
      searchDeals(args),
      searchCrmLists(args),
      searchAutomations(args),
      searchForms(args),
      searchTeams(args),
      searchPeople(args),
    ]);

    return {
      query: input.query,
      // Echoed back for the same reason as `query`: a caller holding results
      // while the next search is in flight needs to know which scope the ones
      // on screen were fetched at. The query string alone can't tell a
      // workspace-scoped result set from a global one.
      workspaceId: input.workspaceId ?? null,
      results: groups.flat(),
    };
  }),

  /**
   * Semantic search over the workspace's Knowledge Base — the same index and
   * the same scoping as the Knowledge Base page's Search tab
   * (mastra.queryMeetingContext): every indexed meeting, resource, document
   * and page in the workspace the caller may view, with meeting, page and
   * resource access checked per source. Kept apart from `global` because it costs an embedding call
   * and is slower; the palette runs it alongside the title search.
   *
   * Never throws for an embedding/vector failure — the palette treats this as
   * an optional extra section, so a failure degrades to no results.
   */
  knowledge: protectedProcedure.input(knowledgeSearchInput).query(async ({ ctx, input }) => {
    const userId = ctx.session.user.id;
    const empty = { query: input.query, workspaceId: input.workspaceId, results: [] as KnowledgeSearchResult[] };

    const membership = await getWorkspaceMembership(ctx.db, userId, input.workspaceId);
    if (!membership) return empty;
    const workspace = await ctx.db.workspace.findUnique({
      where: { id: input.workspaceId },
      select: { slug: true },
    });
    if (!workspace) return empty;
    // Semantic search needs an embeddings provider; without one it's switched off.
    if (!isAiConfigured("openai")) return empty;

    let chunks;
    try {
      // Access is the per-source viewer rules below. The service's `userId`
      // option would narrow to chunks the caller *authored*, which hid every
      // teammate's meeting, page and resource from this search.
      chunks = await getKnowledgeService(ctx.db).search(input.query, {
        workspaceId: input.workspaceId,
        pageViewerId: userId,
        transcriptionViewerId: userId,
        resourceViewerId: userId,
        // A person also finds the Resources filed under Projects they are
        // in (ADR-0082). An agent's shadow user is a workspace member too,
        // and must not: its reach is its owner's own Resources (ADR-0079).
        resourceSharedWithViewer: (await resolvePrincipal(ctx)).kind !== "agent",
        // Uploaded documents have no page to link to yet, so their chunks are
        // always dropped below; searching them would only spend the over-fetch.
        sourceTypes: input.sourceTypes ?? SEARCHABLE_KNOWLEDGE_SOURCES,
        limit: input.limit * KNOWLEDGE_CHUNKS_PER_RESULT,
      });
    } catch (error) {
      console.error("[search.knowledge] Knowledge search failed:", error);
      return empty;
    }

    const seen = new Set<string>();
    const results: KnowledgeSearchResult[] = [];
    // Chunks arrive nearest-first, so the first chunk of each source is its best.
    for (const chunk of chunks) {
      if (chunk.similarity < KNOWLEDGE_MIN_SIMILARITY) break;
      const key = `${chunk.sourceType}:${chunk.sourceId}`;
      if (seen.has(key)) continue;
      seen.add(key);

      let url: string | null = null;
      let external = false;
      if (chunk.sourceType === "transcription") url = `/recording/${chunk.sourceId}`;
      else if (chunk.sourceType === "page") url = `/w/${workspace.slug}/pages/${chunk.sourceId}`;
      // Resource URLs are user-supplied; only ever hand back web links, never
      // a `javascript:` or other scheme the palette would open.
      else if (chunk.sourceMeta?.url && /^https?:\/\//i.test(chunk.sourceMeta.url)) {
        url = chunk.sourceMeta.url;
        external = true;
      }
      // Notes and uploaded documents have no page of their own yet.
      if (!url) continue;

      results.push({
        sourceType: chunk.sourceType,
        sourceId: chunk.sourceId,
        title: chunk.sourceTitle ?? "Untitled",
        snippet: snippetOf(chunk.content),
        similarity: chunk.similarity,
        url,
        external,
      });
      if (results.length >= input.limit) break;
    }

    return { ...empty, results };
  }),
});
