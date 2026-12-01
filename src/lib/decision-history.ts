/**
 * A Decision's history: the WorkspaceActivityEvent rows recorded against it,
 * turned into one sentence each for the History section of the decision page.
 * Pure, so the wording is tested without a database.
 */

/** The subset of an activity row the History section reads. */
export interface DecisionHistoryEvent {
  id: string;
  action: string;
  createdAt: Date;
  actor: { id: string; name: string | null; isAgent: boolean } | null;
  metadata: unknown;
}

/** Decision field keys as `updateDecision` records them → the page's words. */
const FIELD_LABELS: Record<string, string> = {
  title: "title",
  statement: "statement",
  body: "context",
  decidedAt: "decided date",
  ownerId: "owner",
  productId: "product",
  projectId: "project",
  goalId: "objective",
  keyResultId: "key result",
  adrDocumentId: "ADR",
};

const STATUS_LABELS: Record<string, string> = {
  OPEN: "Open",
  PROPOSED: "Proposed",
  ACCEPTED: "Accepted",
  SUPERSEDED: "Superseded",
  DEPRECATED: "Deprecated",
  REJECTED: "Rejected",
};

function meta(metadata: unknown): Record<string, unknown> {
  return metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : {};
}

function readString(metadata: unknown, key: string): string | null {
  const value = meta(metadata)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readStrings(metadata: unknown, key: string): string[] {
  const value = meta(metadata)[key];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** "a" / "a and b" / "a, b and c". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
}

export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status.charAt(0) + status.slice(1).toLowerCase();
}

function statusChange(metadata: unknown): string {
  const from = readString(metadata, "from");
  const to = readString(metadata, "to");
  if (from && to && from !== to) return ` (${statusLabel(from)} → ${statusLabel(to)})`;
  return "";
}

/** The verb phrase that follows the actor's name. */
export function describeDecisionEvent(
  event: Pick<DecisionHistoryEvent, "action" | "metadata">,
  actorName?: string | null,
): string {
  const { action, metadata } = event;
  switch (action) {
    case "created":
      return "logged this decision";
    case "confirmed":
      return "confirmed this decision from a draft";
    case "accepted": {
      const draft = readString(metadata, "resolvedFromDraft");
      return `accepted this decision${statusChange(metadata)}${draft ? `, resolving ${draft}` : ""}`;
    }
    case "superseded": {
      const by = readString(metadata, "supersededByLabel");
      return `marked this decision superseded${by ? ` by ${by}` : ""}`;
    }
    case "deprecated":
      return `deprecated this decision${statusChange(metadata)}`;
    case "status_changed":
      return `changed the status${statusChange(metadata)}`;
    case "updated": {
      const fields = readStrings(metadata, "fields").map((key) => FIELD_LABELS[key] ?? key);
      return fields.length > 0 ? `edited the ${joinNames(fields)}` : "edited this decision";
    }
    // Required approvers (ADR-0090). `metadata.approvers` holds the names.
    case "approver_added": {
      const names = readStrings(metadata, "approvers");
      return names.length > 0
        ? `asked ${joinNames(names)} to approve`
        : "named a required approver";
    }
    case "approver_removed": {
      const names = readStrings(metadata, "approvers");
      return names.length > 0
        ? `removed ${joinNames(names)} as ${names.length > 1 ? "approvers" : "an approver"}`
        : "removed a required approver";
    }
    case "approved":
      return `approved${asApprover(metadata, actorName)}`;
    case "declined":
      return `declined${asApprover(metadata, actorName)}`;
    default:
      return action.replace(/_/g, " ");
  }
}

/**
 * When the approval was given for a Position ("Head of Product"), name it;
 * an approver named as a person already reads as the actor.
 */
function asApprover(metadata: unknown, actorName?: string | null): string {
  const names = readStrings(metadata, "approvers").filter((name) => name !== actorName);
  return names.length > 0 ? ` as ${joinNames(names)}` : "";
}

/** Approval answers are the rows a reader scans for, so they get a colour. */
export function decisionEventTone(action: string): "positive" | "negative" | "neutral" {
  if (action === "approved" || action === "accepted") return "positive";
  if (action === "declined" || action === "deprecated") return "negative";
  return "neutral";
}

/** "1 Dec 2026, 14:05": British date wording, in the reader's time zone. */
export function formatEventTime(value: Date | string): string {
  return new Date(value).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
