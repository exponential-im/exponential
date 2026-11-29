"use client";

import { useState } from "react";
import { ActionIcon, Badge, Button, Group, Select, Stack, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconTag, IconTrash, IconWand } from "@tabler/icons-react";
import { api } from "~/trpc/react";
import { PILLAR_CATEGORY } from "~/types/tag";
import { getTagMantineColor } from "~/utils/tagColors";
import { EmptyState, Panel } from "~/app/_components/ui";
import { PillarIcon } from "~/app/_components/pillars/PillarIcon";
import { SettingsField, SettingsSection } from "./SettingsShell";

type RuleKind = "REPO" | "EPIC" | "TYPE" | "PRODUCT";

const KIND_OPTIONS: { value: RuleKind; label: string }[] = [
  { value: "REPO", label: "PR is in repo" },
  { value: "EPIC", label: "Epic is" },
  { value: "TYPE", label: "Type is" },
  { value: "PRODUCT", label: "Product is" },
];

const KIND_LABEL: Record<RuleKind, string> = {
  REPO: "PR is in repo",
  EPIC: "Epic is",
  TYPE: "Type is",
  PRODUCT: "Product is",
};

const TICKET_TYPES = ["BUG", "FEATURE", "CHORE", "IMPROVEMENT", "SPIKE", "RESEARCH"];

function onError(title: string) {
  return (error: { message: string }) =>
    notifications.show({ color: "red", title, message: error.message });
}

/**
 * Workspace settings → Label rules (#1007). Each rule adds a label to every
 * ticket whose PR repo, epic, type or product matches, whoever creates the
 * ticket. Rules only add labels; deleting a rule leaves labels in place.
 * Owners and admins only.
 */
export function WorkspaceLabelRulesSettings({ workspaceId }: { workspaceId: string }) {
  const utils = api.useUtils();
  const { data: rules, isLoading } = api.tag.listTicketLabelRules.useQuery({ workspaceId });
  const { data: tagData } = api.tag.list.useQuery({ workspaceId });
  const { data: epics } = api.epic.list.useQuery({ workspaceId });
  const { data: products } = api.product.product.list.useQuery({ workspaceId });

  const refresh = () => utils.tag.listTicketLabelRules.invalidate({ workspaceId });
  const createRule = api.tag.createTicketLabelRule.useMutation({
    onSuccess: async () => {
      setMatch(null);
      setRepo("");
      setTagId(null);
      await refresh();
    },
    onError: onError("Rule not saved"),
  });
  const deleteRule = api.tag.deleteTicketLabelRule.useMutation({
    onSuccess: refresh,
    onError: onError("Rule not deleted"),
  });

  const [kind, setKind] = useState<RuleKind>("REPO");
  const [match, setMatch] = useState<string | null>(null);
  const [repo, setRepo] = useState("");
  const [tagId, setTagId] = useState<string | null>(null);

  const tagOptions = [
    ...(tagData?.workspaceTags ?? []),
    ...(tagData?.globalTags ?? []),
  ]
    .filter((t) => !t.archivedAt)
    .map((t) => ({
      value: t.id,
      label: t.category === PILLAR_CATEGORY ? `${t.name} (Pillar)` : t.name,
    }));

  const matchOptions =
    kind === "EPIC"
      ? (epics ?? []).map((e) => ({ value: e.id, label: e.name }))
      : kind === "PRODUCT"
        ? (products ?? []).map((p) => ({ value: p.id, label: p.name }))
        : TICKET_TYPES.map((t) => ({ value: t, label: t }));

  const matchValue = kind === "REPO" ? repo.trim() : match;
  const canSave = Boolean(matchValue) && Boolean(tagId);

  return (
    <>
      <SettingsSection
        icon={IconWand}
        title="Label rules"
        count={rules?.length}
        description="Each rule adds a label to a ticket when it is created, and again when its PR, epic, type or product changes. Rules never remove a label."
      >
        <Stack gap="sm">
          {isLoading ? (
            <Text size="sm" c="dimmed">Loading…</Text>
          ) : (rules ?? []).length === 0 ? (
            <EmptyState
              icon={IconTag}
              title="No label rules"
              message="Add a rule below. For example: PR is in repo acme/api → label api."
              compact
            />
          ) : (
            (rules ?? []).map((rule) => (
              <Panel key={rule.id} padding="sm" aria-label={`Label rule ${rule.id}`}>
                <Group justify="space-between" wrap="nowrap">
                  <Group gap="xs" wrap="wrap" className="min-w-0">
                    <Text size="sm" c="dimmed">{KIND_LABEL[rule.kind]}</Text>
                    <Text size="sm" fw={500} className="break-all">
                      {rule.matchLabel ?? `${rule.match} (deleted)`}
                    </Text>
                    <Text size="sm" c="dimmed">→ add</Text>
                    <Badge
                      variant="light"
                      color={getTagMantineColor(rule.tag.color)}
                      leftSection={
                        rule.tag.category === PILLAR_CATEGORY ? <PillarIcon size={11} /> : undefined
                      }
                    >
                      {rule.tag.name}
                    </Badge>
                  </Group>
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    aria-label="Delete rule"
                    loading={deleteRule.isPending && deleteRule.variables?.id === rule.id}
                    onClick={() => deleteRule.mutate({ id: rule.id })}
                  >
                    <IconTrash size={14} />
                  </ActionIcon>
                </Group>
              </Panel>
            ))
          )}
        </Stack>
      </SettingsSection>

      <SettingsSection
        icon={IconWand}
        title="Add a rule"
        description="Deleting a rule later keeps the labels it already added."
      >
        <Stack gap="md">
          <SettingsField label="When">
            <Group gap="xs" wrap="wrap">
              <Select
                aria-label="Rule kind"
                data={KIND_OPTIONS}
                value={kind}
                onChange={(value) => {
                  if (!value) return;
                  setKind(value as RuleKind);
                  setMatch(null);
                }}
                allowDeselect={false}
                className="w-44"
              />
              {kind === "REPO" ? (
                <TextInput
                  aria-label="Repo"
                  placeholder="owner/name or a GitHub URL"
                  value={repo}
                  onChange={(e) => setRepo(e.currentTarget.value)}
                  className="min-w-0 flex-1"
                />
              ) : (
                <Select
                  aria-label="Match"
                  placeholder="Choose"
                  data={matchOptions}
                  value={match}
                  onChange={setMatch}
                  searchable
                  className="min-w-0 flex-1"
                />
              )}
            </Group>
          </SettingsField>
          <SettingsField label="Add label">
            <Group gap="xs" wrap="nowrap">
              <Select
                aria-label="Label to add"
                placeholder="Choose a label"
                data={tagOptions}
                value={tagId}
                onChange={setTagId}
                searchable
                className="min-w-0 flex-1"
              />
              <Button
                disabled={!canSave}
                loading={createRule.isPending}
                onClick={() => {
                  if (!matchValue || !tagId) return;
                  createRule.mutate({ workspaceId, kind, match: matchValue, tagId });
                }}
              >
                Add rule
              </Button>
            </Group>
          </SettingsField>
        </Stack>
      </SettingsSection>
    </>
  );
}
