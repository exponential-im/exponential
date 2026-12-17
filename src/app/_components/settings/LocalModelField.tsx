'use client';

import { useState } from 'react';
import { Select, Stack, TextInput } from '@mantine/core';

/** Matches `assistant.update`'s `localModel` limit. */
const MODEL_MAX = 200;

// Not model names. `default` itself is one that Claude Code knows.
const CLI_DEFAULT = '__cli_default__';
const OTHER = '__other__';

/**
 * Claude Code's own short names. Each one means the newest version that the
 * installed CLI knows, so this list does not age with every release. It is a
 * shortcut, not a check: the CLI vendor decides which models exist, and
 * "Other" takes any name (ADR-0091).
 */
const MODELS = [
  { value: 'haiku', label: 'Haiku' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'opus', label: 'Opus' },
  { value: 'fable', label: 'Fable' },
];

const OPTIONS = [
  { value: CLI_DEFAULT, label: 'CLI default' },
  ...MODELS,
  { value: OTHER, label: 'Other…' },
];

interface LocalModelFieldProps {
  /** The stored model name, or null for the CLI's default. */
  value: string | null;
  isSaving: boolean;
  /** Resolves when the new value is stored and `value` shows it. Rejects when it is not. */
  onSave: (model: string | null) => Promise<unknown>;
}

/**
 * The model that the owner's CLI uses for assigned runs. A choice saves at
 * once. A typed name saves when the owner leaves the box or presses Enter.
 */
export function LocalModelField({ value, isSaving, onSave }: LocalModelFieldProps) {
  /** "Other" is picked and nothing is stored for it yet. */
  const [isPickingOther, setIsPickingOther] = useState(false);
  /** What the owner typed and has not saved. Null shows the stored name. */
  const [draft, setDraft] = useState<string | null>(null);

  const isStoredOther = value !== null && !MODELS.some((model) => model.value === value);
  const showOther = isPickingOther || isStoredOther;

  const save = async (next: string | null) => {
    if (next !== value) {
      try {
        await onSave(next);
      } catch {
        // The page shows the error. Keep what the owner typed.
        return;
      }
    }
    setDraft(null);
    setIsPickingOther(false);
  };

  return (
    <Stack gap="xs">
      <Select
        label="Model"
        description="The model Claude Code uses for assigned runs. A short name such as Sonnet means the newest version your Claude Code has. A change applies to the next run."
        data={OPTIONS}
        value={showOther ? OTHER : (value ?? CLI_DEFAULT)}
        onChange={(picked) => {
          if (picked === OTHER) setIsPickingOther(true);
          else if (picked !== null) void save(picked === CLI_DEFAULT ? null : picked);
        }}
        allowDeselect={false}
        disabled={isSaving}
        data-testid="assistant-local-model"
      />
      {showOther && (
        <TextInput
          aria-label="Model name"
          description="Exponential does not check the name. If Claude Code does not know it, the run fails and tells you."
          placeholder="Full model name"
          value={draft ?? (isStoredOther ? value : '')}
          onChange={(e) => setDraft(e.currentTarget.value.slice(0, MODEL_MAX))}
          onBlur={(e) => {
            const typed = e.currentTarget.value.trim();
            if (typed !== '') void save(typed);
            // Clearing a stored name means the CLI's default. A box that was
            // never filled in goes back to the choice that still applies.
            else void save(isStoredOther ? null : value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
          }}
          autoFocus={isPickingOther}
          disabled={isSaving}
          spellCheck={false}
          autoComplete="off"
          data-testid="assistant-local-model-name"
        />
      )}
    </Stack>
  );
}
