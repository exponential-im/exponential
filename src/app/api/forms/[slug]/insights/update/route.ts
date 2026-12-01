import { type NextRequest, NextResponse } from "next/server";

import { db } from "~/server/db";
import {
  MAX_STATUS_REF_LENGTH,
  MAX_UPDATE_ITEMS,
  MAX_VOTE_COUNT,
  applyInsightUpdates,
  findStatusForm,
  type InsightUpdates,
} from "~/server/services/forms/insightStatus";
import {
  checkRateLimit,
  clientIpFrom,
  tooManyRequestsInit,
} from "~/server/utils/rateLimit";

/**
 * Public **insight update**: POST /api/forms/[slug]/insights/update with
 * `{ votes?: [{ ref, count }], withdraw?: [ref] }`, refs being the `insightRef`s
 * the intake returned. Sets each insight's vote count (an absolute total) and
 * deletes withdrawn insights while they are unpublished. Same gate as the status
 * read: the form must have opted in with `exposeStatus`, and a ref only reaches
 * an insight its own form created. The form is the source, so one submitter
 * cannot write to another form's insights. Vote counts are never read back here.
 */
export const dynamic = "force-dynamic";

const WINDOW_SECONDS = 60;
const IP_MAX = 60;

const isRef = (ref: unknown): ref is string =>
  typeof ref === "string" && ref.length <= MAX_STATUS_REF_LENGTH;

function parseUpdates(body: unknown): InsightUpdates | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { votes = [], withdraw = [] } = body as {
    votes?: unknown;
    withdraw?: unknown;
  };
  if (!Array.isArray(votes) || !Array.isArray(withdraw)) return null;
  if (votes.length + withdraw.length > MAX_UPDATE_ITEMS) return null;
  const validVote = (item: unknown): item is { ref: string; count: number } => {
    if (!item || typeof item !== "object") return false;
    const { ref, count } = item as { ref?: unknown; count?: unknown };
    return (
      isRef(ref) &&
      typeof count === "number" &&
      Number.isInteger(count) &&
      count >= 0 &&
      count <= MAX_VOTE_COUNT
    );
  };
  if (!votes.every(validVote) || !withdraw.every(isRef)) return null;
  return {
    votes: votes.map(({ ref, count }) => ({ ref, count })),
    withdraw,
  };
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;

  const ipCheck = await checkRateLimit({
    name: "forms-insight-update-ip",
    key: clientIpFrom(request.headers),
    limit: IP_MAX,
    windowSeconds: WINDOW_SECONDS,
  });
  if (!ipCheck.success) {
    return NextResponse.json(
      { ok: false, error: "Too many requests. Please try again shortly." },
      tooManyRequestsInit(ipCheck),
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid request body" },
      { status: 400 },
    );
  }
  const updates = parseUpdates(body);
  if (!updates) {
    return NextResponse.json(
      {
        ok: false,
        error: `votes must be [{ ref, count }] with an integer count from 0 to ${MAX_VOTE_COUNT}, withdraw an array of refs, at most ${MAX_UPDATE_ITEMS} items in total and refs of at most ${MAX_STATUS_REF_LENGTH} characters`,
      },
      { status: 400 },
    );
  }

  const form = await findStatusForm(db, slug);
  if (!form) {
    return NextResponse.json(
      { ok: false, error: "Form not found" },
      { status: 404 },
    );
  }

  return NextResponse.json({
    ok: true,
    ...(await applyInsightUpdates(db, form, updates)),
  });
}
