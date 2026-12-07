"use client";

import { Anchor, Container, Group, Skeleton, Text } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect } from "react";
import { DecisionDetail } from "~/app/_components/decisions/DecisionDetail";
import { decisionPath } from "~/lib/decision-label";
import { useWorkspace } from "~/providers/WorkspaceProvider";
import { api } from "~/trpc/react";

/**
 * Decision detail page (ADR-0060). The content lives in DecisionDetail,
 * shared with the Decision Log's peek drawer. Sits beside the read-only ADR
 * page at `/decisions/[adrId]`.
 *
 * The page's address is the label (`/decisions/d/D-0344`). An older link
 * carrying the row id still loads, then the address is replaced with the
 * label so what gets copied is the form people can read. A draft or a
 * rejected draft stays on its id: a rejected draft never resolves by label.
 */
export default function DecisionPage() {
  const { workspace, isLoading } = useWorkspace();
  const params = useParams<{ decisionId: string; workspaceSlug: string }>();
  const decisionId = params?.decisionId ?? "";
  const router = useRouter();
  const utils = api.useUtils();
  const workspaceId = workspace?.id;
  const workspaceSlug = workspace?.slug;
  // The same query DecisionDetail runs, so this costs no second request.
  const { data: decision } = api.decision.get.useQuery(
    { workspaceId: workspaceId ?? "", decisionId },
    { enabled: !!workspaceId && !!decisionId },
  );

  useEffect(() => {
    if (!decision || !workspaceId || !workspaceSlug) return;
    if (decision.reviewState !== "CONFIRMED" || decisionId === decision.label) return;
    // Seed the label's cache entry so the page does not blank while it refetches.
    utils.decision.get.setData({ workspaceId, decisionId: decision.label }, decision);
    router.replace(
      `${decisionPath(workspaceSlug, decision.label)}${window.location.search}${window.location.hash}`,
    );
  }, [decision, decisionId, workspaceId, workspaceSlug, router, utils]);

  if (isLoading) {
    return (
      <Container size="md" className="py-8">
        <Skeleton height={40} width={280} mb="lg" />
        <Skeleton height={400} />
      </Container>
    );
  }

  if (!workspace) {
    return (
      <Container size="md" className="py-8">
        <Text className="text-text-secondary">Workspace not found</Text>
      </Container>
    );
  }

  return (
    <Container size="md" className="py-8">
      <Anchor
        component={Link}
        href={`/w/${workspace.slug}/decisions`}
        size="sm"
        className="text-text-secondary"
      >
        <Group gap={4} wrap="nowrap">
          <IconArrowLeft size={14} />
          All decisions
        </Group>
      </Anchor>
      <DecisionDetail
        workspaceId={workspace.id}
        workspaceSlug={workspace.slug}
        decisionId={decisionId}
        namesTab
      />
    </Container>
  );
}
