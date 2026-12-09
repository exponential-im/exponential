"use client";

import { TextInput } from "@mantine/core";
import { DECISION_TITLE_MAX_WORDS, countTitleWords } from "~/lib/decision-groups";

/**
 * A decision's short title: the outcome, the row text in every decision list
 * (ticket 1004). Optional; a decision without one reads by its statement.
 * The six-word maximum is advice, so a longer title warns but still saves.
 */
export function DecisionTitleInput({
  value,
  onChange,
  onSubmitShortcut,
  autoFocus = false,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Cmd/Ctrl+Enter, for forms that submit from any field. */
  onSubmitShortcut?: () => void;
  autoFocus?: boolean;
}) {
  const words = countTitleWords(value);
  const tooLong = words > DECISION_TITLE_MAX_WORDS;
  return (
    <TextInput
      label="Title"
      description={`State the outcome, not the topic, in ${DECISION_TITLE_MAX_WORDS} words or fewer.`}
      placeholder="Text place beats Dataminr location"
      value={value}
      onChange={(e) => onChange(e.currentTarget.value)}
      maxLength={120}
      data-autofocus={autoFocus || undefined}
      error={
        tooLong
          ? `${words} words. Try ${DECISION_TITLE_MAX_WORDS} or fewer so the list stays easy to scan.`
          : undefined
      }
      onKeyDown={(e) => {
        if (onSubmitShortcut && e.key === "Enter" && (e.metaKey || e.ctrlKey)) onSubmitShortcut();
      }}
    />
  );
}
