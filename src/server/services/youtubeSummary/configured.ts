/**
 * Whether YouTube articles can run, from which keys are set: the one rule the
 * summarize cron, the save-time enrichment and the admin Setup card all read.
 *
 * Pure, and imports nothing (not the Anthropic SDK), so the Setup card's
 * resolver can use it without pulling in the article pipeline.
 */

/** `process.env`, or any subset of it. */
export type YouTubeSummaryEnv = Partial<Record<string, string | undefined>>;

export interface YouTubeSummaryKeys {
  /** An Anthropic key is set: the Supadata path needs Claude to write the article. */
  hasAnthropic: boolean;
  supadataApiKey: string | null;
  geminiApiKey: string | null;
}

/** A key from the environment, trimmed, treating an empty or blank value as unset. */
export function readEnvKey(env: YouTubeSummaryEnv, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

export function youTubeSummaryKeysFromEnv(env: YouTubeSummaryEnv): YouTubeSummaryKeys {
  return {
    hasAnthropic: readEnvKey(env, "ANTHROPIC_API_KEY") !== null,
    supadataApiKey: readEnvKey(env, "SUPADATA_API_KEY"),
    geminiApiKey: readEnvKey(env, "GEMINI_API_KEY"),
  };
}

/** Supadata with Claude, or Gemini on its own. When false, saving a video does nothing extra. */
export function isYouTubeSummaryConfiguredByKeys(keys: YouTubeSummaryKeys): boolean {
  const supadata = Boolean(keys.supadataApiKey) && keys.hasAnthropic;
  return supadata || Boolean(keys.geminiApiKey);
}
