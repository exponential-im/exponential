import { createHmac } from "node:crypto";

import { type Prisma, type PrismaClient } from "@prisma/client";

import { safeSignatureEquals } from "~/server/utils/webhookSignature";

import { formInsightSource } from "./destinations/CreateInsightDestination";
import { parseFormDestinations } from "./formSchema";
import { type DestinationOutcome } from "./runDestinations";

/**
 * **Insight status reference** — the keyless link between a `create_insight`
 * Form destination and whatever submitted to it (an in-app feedback board, say).
 *
 * A form whose `create_insight` destination sets `exposeStatus: true` answers a
 * submission with an `insightRef`, and `POST /api/forms/[slug]/insights/status`
 * trades refs for the current triage state of those insights. Title and body
 * are readable only once a person published the insight itself (that text was
 * released for the board); never the author or comments.
 *
 * The same ref lets the submitter report the insight's vote count and withdraw
 * it while it is unpublished (`POST /api/forms/[slug]/insights/update`).
 *
 * The ref is `<insightId>.<HMAC>`, so it is a capability rather than a guessable
 * id: only a caller the intake handed a ref to can read that insight's state,
 * and only through the form that created it. It is stateless (no column, no
 * table), signed with a key derived from `AUTH_SECRET`.
 */

const SIGNING_CONTEXT = "form-insight-status:v1";

/** Most refs one status request may carry. */
export const MAX_STATUS_REFS = 50;
/** A ref is a cuid, a dot and a 43-character signature; anything longer is junk. */
export const MAX_STATUS_REF_LENGTH = 128;
/** Most vote and withdraw items one update request may carry, together. */
export const MAX_UPDATE_ITEMS = 50;
/** Largest vote count accepted for one insight. */
export const MAX_VOTE_COUNT = 10_000_000;

function signingSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    throw new Error("AUTH_SECRET is required to sign insight status references");
  }
  return secret;
}

// An insight id is a cuid and never contains ":", so the slug cannot bleed into it.
function signatureFor(slug: string, insightId: string, secret: string): string {
  return createHmac("sha256", secret)
    .update(`${SIGNING_CONTEXT}:${insightId}:${slug}`)
    .digest("base64url");
}

export function insightStatusRefFor(
  slug: string,
  insightId: string,
  secret: string = signingSecret(),
): string {
  return `${insightId}.${signatureFor(slug, insightId, secret)}`;
}

/** The insight id a ref names, or null when the ref was not issued for this form. */
export function insightIdFromStatusRef(
  slug: string,
  ref: string,
  secret: string = signingSecret(),
): string | null {
  const dot = ref.indexOf(".");
  if (dot <= 0) return null;
  const insightId = ref.slice(0, dot);
  const signature = ref.slice(dot + 1);
  return safeSignatureEquals(signature, signatureFor(slug, insightId, secret))
    ? insightId
    : null;
}

/** Verified insight ids for this form's refs, each mapped back to its ref. */
function verifiedInsightIds(slug: string, refs: string[]): Map<string, string> {
  const refById = new Map<string, string>();
  for (const ref of refs) {
    const insightId = insightIdFromStatusRef(slug, ref);
    if (insightId) refById.set(insightId, ref);
  }
  return refById;
}

/** Insights this form created, in its own workspace: the only ones a ref can reach. */
function createdThroughForm(form: { slug: string; workspaceId: string }) {
  return {
    source: formInsightSource(form.slug),
    product: { workspaceId: form.workspaceId },
  };
}

/** Whether a form's stored destinations opt its insights into status reads. */
export function exposesInsightStatus(destinationsJson: unknown): boolean {
  return parseFormDestinations(destinationsJson).some(
    (dest) => dest.type === "create_insight" && dest.config.exposeStatus === true,
  );
}

/** The ref to hand back from intake, when the form opted in and an insight was created. */
export function insightStatusRefFromOutcomes(
  slug: string,
  destinationsJson: unknown,
  outcomes: DestinationOutcome[],
): string | null {
  if (!exposesInsightStatus(destinationsJson)) return null;
  const created = outcomes.find(
    (outcome) => outcome.type === "create_insight" && outcome.ok,
  );
  const insightId = created?.detail?.insightId;
  return typeof insightId === "string"
    ? insightStatusRefFor(slug, insightId)
    : null;
}

export interface PublicInsightStatus {
  ref: string;
  /** Triage state: INBOX, TRIAGED, LINKED or DISMISSED. */
  status: string;
  /** Explicitly published to the feedback board by a person. */
  published: boolean;
  /** This insight itself is published (for a duplicate, `published` is the canonical's). */
  selfPublished: boolean;
  /** The insight's own title and body, present only when `selfPublished`. */
  title?: string;
  body?: string | null;
  parked: boolean;
  /** Marked a duplicate; the other fields then describe the insight it defers to. */
  duplicate: boolean;
  /** Status of each linked feature (IDEA, DEFINED, IN_PROGRESS, SHIPPED, ...). */
  featureStatuses: string[];
}

const statusSelect = {
  status: true,
  publishedAt: true,
  parkedAt: true,
  features: { select: { feature: { select: { status: true } } } },
} as const;

/**
 * Current state of the insights the given refs name. Refs that do not verify,
 * or whose insight is gone or was not created through this form, are simply
 * absent from the result, so a caller cannot tell those cases apart.
 */
export async function readInsightStatuses(
  db: PrismaClient,
  form: { slug: string; workspaceId: string },
  refs: string[],
): Promise<PublicInsightStatus[]> {
  const refById = verifiedInsightIds(form.slug, refs);
  if (refById.size === 0) return [];

  const insights = await db.insight.findMany({
    where: { id: { in: [...refById.keys()] }, ...createdThroughForm(form) },
    select: {
      id: true,
      title: true,
      body: true,
      ...statusSelect,
      duplicateOf: {
        select: { ...statusSelect, product: { select: { workspaceId: true } } },
      },
    },
  });

  return insights.map((insight) => {
    // A duplicate defers to its canonical insight (chains are flattened at write
    // time). `markDuplicate` keeps both in one product, but never report a
    // canonical from another workspace, whatever wrote the link.
    const canonical =
      insight.duplicateOf?.product.workspaceId === form.workspaceId
        ? insight.duplicateOf
        : null;
    const state = canonical ?? insight;
    const selfPublished = insight.publishedAt !== null;
    return {
      ref: refById.get(insight.id)!,
      status: state.status,
      published: state.publishedAt !== null,
      selfPublished,
      parked: state.parkedAt !== null,
      duplicate: canonical !== null,
      featureStatuses: state.features.map((link) => link.feature.status),
      // A person released this text for the board (possibly rewritten first).
      ...(selfPublished ? { title: insight.title, body: insight.body } : {}),
    };
  });
}

export interface InsightUpdates {
  votes: { ref: string; count: number }[];
  withdraw: string[];
}

/**
 * Applies what a submitter may change through its refs: the vote count of an
 * insight (an absolute total, last write wins) and withdrawing an insight while
 * it is unpublished. Refs that do not verify, or whose insight this form did not
 * create, are skipped without a trace, as in `readInsightStatuses`.
 */
export async function applyInsightUpdates(
  db: PrismaClient,
  form: { id: string; slug: string; workspaceId: string },
  updates: InsightUpdates,
): Promise<{ updated: number; withdrawn: number }> {
  const countById = new Map<string, number>();
  for (const { ref, count } of updates.votes) {
    const insightId = insightIdFromStatusRef(form.slug, ref);
    if (insightId) countById.set(insightId, count);
  }
  let updated = 0;
  if (countById.size > 0) {
    const owned = await db.insight.findMany({
      where: { id: { in: [...countById.keys()] }, ...createdThroughForm(form) },
      select: { id: true },
    });
    for (const { id } of owned) {
      // Raw so `updatedAt` stays put: a vote count changing is not an edit.
      updated += await db.$executeRaw`UPDATE "Insight" SET "votes" = ${countById.get(id)} WHERE "id" = ${id}`;
    }
  }

  const withdrawIds = [...verifiedInsightIds(form.slug, updates.withdraw).keys()];
  if (withdrawIds.length === 0) return { updated, withdrawn: 0 };
  // Published insights hold text a person reviewed and released; they stay.
  const removable = await db.insight.findMany({
    where: { id: { in: withdrawIds }, publishedAt: null, ...createdThroughForm(form) },
    select: { id: true },
  });
  const ids = removable.map((insight) => insight.id);
  if (ids.length === 0) return { updated, withdrawn: 0 };
  const results = await db.$transaction([
    // Submissions from before forms stopped keeping a copy still hold the text.
    ...ids.map((insightId) =>
      db.formSubmission.updateMany({
        where: {
          formId: form.id,
          result: { array_contains: [{ detail: { insightId } }] as Prisma.InputJsonValue },
        },
        data: { data: {} },
      }),
    ),
    // Re-check publication in the delete itself: an insight published since the
    // read above stays.
    db.insight.deleteMany({ where: { id: { in: ids }, publishedAt: null } }),
  ]);
  const deleted = results[results.length - 1] as { count: number };
  return { updated, withdrawn: deleted.count };
}

/** The active, opted-in form a status read or update goes through, or null. */
export async function findStatusForm(db: PrismaClient, slug: string) {
  const form = await db.form.findFirst({
    where: { slug, isActive: true },
    select: { id: true, slug: true, workspaceId: true, destinations: true },
  });
  // A form that has not opted in looks exactly like one that does not exist.
  return form && exposesInsightStatus(form.destinations) ? form : null;
}
