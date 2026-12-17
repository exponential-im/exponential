/**
 * Claude Code's own short names for its models. Each one means the newest
 * version that the installed CLI knows, so this list does not age with every
 * release. It is a shortcut, not a check: the CLI vendor decides which models
 * exist, and the owner can type any other name (ADR-0091).
 */
export const LOCAL_MODELS = [
  { value: 'haiku', label: 'Haiku' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'opus', label: 'Opus' },
  { value: 'fable', label: 'Fable' },
];

/** What a stored model name is called on screen. */
export function localModelLabel(model: string): string {
  return LOCAL_MODELS.find(({ value }) => value === model)?.label ?? model;
}
