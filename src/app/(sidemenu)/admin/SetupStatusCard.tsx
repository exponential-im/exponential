import { Fragment } from "react";
import { Text, Title } from "@mantine/core";
import { Panel, Pill, type PillTone } from "~/app/_components/ui";
import type { SetupItem, SetupItemState, SetupStatus } from "~/server/services/setup/setupStatus";

const STATE_PILL: Record<SetupItemState, { tone: PillTone; label: string }> = {
  on: { tone: "brand", label: "On" },
  off: { tone: "neutral", label: "Off" },
  attention: { tone: "warning", label: "Needs attention" },
};

function VariableName({ name }: { name: string }) {
  return <code className="font-mono text-xs text-text-primary">{name}</code>;
}

/** "Set A and B, or C." — each alternative a set of variables set together. */
function HowToTurnOn({ variableSets }: { variableSets: string[][] }) {
  return (
    <Text size="sm" className="text-text-secondary">
      Set{" "}
      {variableSets.map((set, setIndex) => (
        <Fragment key={set.join(",")}>
          {setIndex > 0 && ", or "}
          {set.map((name, nameIndex) => (
            <Fragment key={name}>
              {nameIndex > 0 && (nameIndex === set.length - 1 ? " and " : ", ")}
              <VariableName name={name} />
            </Fragment>
          ))}
        </Fragment>
      ))}
      .
    </Text>
  );
}

function SetupRow({ item }: { item: SetupItem }) {
  const pill = STATE_PILL[item.state];
  return (
    <li className="space-y-1 py-3">
      <div className="flex items-center justify-between gap-3">
        <Text fw={500} className="text-text-primary">
          {item.label}
        </Text>
        <Pill tone={pill.tone}>{pill.label}</Pill>
      </div>
      <Text size="sm" className="text-text-muted">
        {item.summary}
      </Text>
      {item.state !== "on" && (
        <>
          <Text size="sm" className="text-text-secondary">
            Turns on {item.turnsOn}.
          </Text>
          {item.variableSets.length > 0 && <HowToTurnOn variableSets={item.variableSets} />}
        </>
      )}
    </li>
  );
}

/**
 * The install's **Setup status**: which optional integrations are on, and
 * the variables that turn the rest on. Rendered from `resolveSetupStatus`
 * on the server; it carries variable names only, never values.
 */
export function SetupStatusCard({ status }: { status: SetupStatus }) {
  return (
    <Panel>
      <Title order={4} className="text-text-primary">
        Setup
      </Title>
      <Text size="sm" className="text-text-muted">
        {status.openCount === 0
          ? "Everything optional is turned on."
          : "What this install has turned on. Everything here is optional: the app works as a project and task tool without it."}
      </Text>
      {status.openCount > 0 && (
        <Text size="sm" className="mt-1 text-text-secondary">
          {status.whereToSet}
        </Text>
      )}
      <ul className="mt-2 divide-y divide-border-primary">
        {status.items.map((item) => (
          <SetupRow key={item.id} item={item} />
        ))}
      </ul>
    </Panel>
  );
}
