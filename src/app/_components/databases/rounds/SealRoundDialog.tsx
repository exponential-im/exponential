"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Alert,
  Button,
  Checkbox,
  Group,
  Modal,
  MultiSelect,
  SegmentedControl,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertCircle } from "@tabler/icons-react";
import { api } from "~/trpc/react";
import type { PropertyDef } from "~/lib/databases/schema";
import { isSealableType } from "~/lib/databases/rounds";
import type { PickerUser } from "~/app/_components/shared/PersonPicker";

type Scope = "ROW" | "ROUND";
type After = "LOCK" | "CHANGE";
/** "each", or the id of the person column whose person answers. */
type Answerer = string;

interface Template {
  label: string;
  name: string;
  scope: Scope;
  after: After;
  anonymous: boolean;
  /** Answered by the person a column names (when the table has person columns). */
  byPerson: boolean;
}

const TEMPLATES: Record<string, Template> = {
  poker: { label: "Planning poker", name: "Planning poker", scope: "ROW", after: "LOCK", anonymous: false, byPerson: false },
  retro: { label: "Retro votes", name: "Retro votes", scope: "ROUND", after: "LOCK", anonymous: true, byPerson: false },
  scorecard: { label: "Hiring scorecard", name: "Scorecards", scope: "ROW", after: "CHANGE", anonymous: false, byPerson: false },
  meant: { label: "Meant vs landed", name: "Meant vs landed", scope: "ROUND", after: "CHANGE", anonymous: false, byPerson: true },
};

interface SealRoundDialogProps {
  opened: boolean;
  onClose: () => void;
  databaseId: string;
  properties: PropertyDef[];
  people: ReadonlyMap<string, PickerUser>;
  onCreated: () => void;
}

/**
 * Start a round (ADR-0092): pick the columns to seal, who answers each, the
 * people, and how the answers reveal. A template fills in the options; a
 * plain-words summary says what will happen.
 */
export function SealRoundDialog({ opened, onClose, databaseId, properties, people, onCreated }: SealRoundDialogProps) {
  const sealable = useMemo(() => properties.filter((p) => isSealableType(p.type)), [properties]);
  const personColumns = useMemo(() => properties.filter((p) => p.type === "person"), [properties]);
  const everyone = useMemo(() => [...people.values()], [people]);

  const [template, setTemplate] = useState("poker");
  const [name, setName] = useState(TEMPLATES.poker!.name);
  const [sealed, setSealed] = useState<Record<string, Answerer>>({});
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [scope, setScope] = useState<Scope>("ROW");
  const [after, setAfter] = useState<After>("LOCK");
  const [anonymous, setAnonymous] = useState(false);
  const [deadline, setDeadline] = useState("");

  useEffect(() => {
    if (!opened) return;
    setMemberIds(everyone.map((p) => p.id));
    setSealed(sealable[0] ? { [sealable[0].id]: "each" } : {});
    applyTemplate("poker");
    // Reset on open only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  const applyTemplate = (key: string) => {
    const t = TEMPLATES[key];
    if (!t) return;
    setTemplate(key);
    setName(t.name);
    setScope(t.scope);
    setAfter(t.after);
    setAnonymous(t.anonymous);
    if (t.byPerson && personColumns.length > 0) {
      // Meant vs landed: the first two sealable columns, answered by the first two person columns.
      const next: Record<string, Answerer> = {};
      sealable.slice(0, 2).forEach((p, i) => {
        next[p.id] = personColumns[Math.min(i, personColumns.length - 1)]!.id;
      });
      setSealed(next);
    } else {
      setSealed((current) => Object.fromEntries(Object.keys(current).map((id) => [id, "each"])));
    }
  };

  const createRound = api.database.createRound.useMutation();
  const sealedIds = Object.keys(sealed);
  const error =
    sealable.length === 0
      ? "This table has no number or select column to seal. Add one first."
      : sealedIds.length === 0
        ? "Choose at least one column to seal."
        : memberIds.length === 0
          ? "Add at least one person."
          : scope === "ROUND" && false
            ? null
            : null;

  const columnName = (id: string) => properties.find((p) => p.id === id)?.name ?? id;
  const summary = [
    `${sealedIds.map(columnName).join(", ") || "No column"} will be sealed.`,
    ...sealedIds.map((id) =>
      sealed[id] === "each"
        ? `Each of the ${memberIds.length} people answers ${columnName(id)} on every row.`
        : `${columnName(id)} is answered by the person in ${columnName(sealed[id]!)}.`,
    ),
    scope === "ROW"
      ? "A row shows its answers once everyone due on it has answered."
      : "All answers show together once everyone has pressed Submit.",
    after === "LOCK" ? "After the reveal, answers are locked." : "After the reveal, people can change their answer; the first one stays visible.",
    anonymous ? "Answers show without names, even after the reveal." : "Answers show with names.",
    deadline ? `At ${new Date(deadline).toLocaleString()} everything that is in is revealed.` : "",
    "Nobody, including admins, sees an answer before the reveal.",
  ].filter(Boolean);

  const submit = async () => {
    try {
      await createRound.mutateAsync({
        id: databaseId,
        name: name.trim() || "Round",
        sealed: sealedIds.map((propertyId) => ({
          propertyId,
          answeredBy: sealed[propertyId] === "each" ? { kind: "each" as const } : { kind: "person" as const, propertyId: sealed[propertyId]! },
        })),
        memberIds,
        revealScope: scope,
        afterReveal: after,
        anonymous,
        closesAt: deadline ? new Date(deadline) : null,
      });
      onCreated();
      onClose();
    } catch (e) {
      notifications.show({ color: "red", title: "Could not start the round", message: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Seal answers" size="lg">
      <Stack gap="sm">
        <SegmentedControl
          fullWidth
          size="xs"
          value={template}
          onChange={applyTemplate}
          data={Object.entries(TEMPLATES).map(([value, t]) => ({ value, label: t.label }))}
        />
        <TextInput label="Name" size="xs" value={name} onChange={(e) => setName(e.currentTarget.value)} />
        <div>
          <Text size="xs" fw={500} mb={4}>
            Columns to seal
          </Text>
          <Stack gap={6}>
            {sealable.map((p) => {
              const on = p.id in sealed;
              return (
                <Group key={p.id} gap="sm" wrap="nowrap">
                  <Checkbox
                    size="xs"
                    label={p.name}
                    checked={on}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setSealed((current) => {
                        const next = { ...current };
                        if (checked) next[p.id] = "each";
                        else delete next[p.id];
                        return next;
                      });
                    }}
                    className="min-w-[140px]"
                  />
                  {on ? (
                    <Select
                      size="xs"
                      aria-label={`Who answers ${p.name}`}
                      value={sealed[p.id]}
                      onChange={(v) => v && setSealed((current) => ({ ...current, [p.id]: v }))}
                      data={[
                        { value: "each", label: "Each person answers" },
                        ...personColumns.map((c) => ({ value: c.id, label: `The person in ${c.name}` })),
                      ]}
                      allowDeselect={false}
                    />
                  ) : null}
                </Group>
              );
            })}
          </Stack>
        </div>
        <MultiSelect
          label="People"
          size="xs"
          searchable
          value={memberIds}
          onChange={setMemberIds}
          data={everyone.map((p) => ({ value: p.id, label: p.name ?? p.email ?? p.id }))}
        />
        <Group grow>
          <Select
            label="Reveal"
            size="xs"
            value={scope}
            onChange={(v) => v && setScope(v as Scope)}
            allowDeselect={false}
            data={[
              { value: "ROW", label: "Row by row, when everyone due has answered" },
              { value: "ROUND", label: "All at once, when everyone has submitted" },
            ]}
          />
          <Select
            label="After the reveal"
            size="xs"
            value={after}
            onChange={(v) => v && setAfter(v as After)}
            allowDeselect={false}
            data={[
              { value: "LOCK", label: "Locked (Vote again to redo a row)" },
              { value: "CHANGE", label: "Can change; the first answer is kept" },
            ]}
          />
        </Group>
        <Group grow align="flex-end">
          <TextInput
            label="Deadline (optional)"
            size="xs"
            type="datetime-local"
            value={deadline}
            onChange={(e) => setDeadline(e.currentTarget.value)}
          />
          <Switch label="Anonymous" size="xs" checked={anonymous} onChange={(e) => setAnonymous(e.currentTarget.checked)} />
        </Group>
        <Alert variant="light" color="gray" p="xs">
          <Stack gap={2}>
            {summary.map((line) => (
              <Text key={line} size="xs">
                {line}
              </Text>
            ))}
          </Stack>
        </Alert>
        {error ? (
          <Alert variant="light" color="yellow" p="xs" icon={<IconAlertCircle size={16} />}>
            <Text size="xs">{error}</Text>
          </Alert>
        ) : null}
        <Group justify="flex-end">
          <Button variant="default" size="xs" onClick={onClose}>
            Cancel
          </Button>
          <Button size="xs" color="brand" disabled={!!error} loading={createRound.isPending} onClick={() => void submit()}>
            Start round
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
