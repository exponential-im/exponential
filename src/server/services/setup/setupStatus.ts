/**
 * What this install has turned on, for the instance admin's Setup card on
 * `/admin`: each optional integration, whether it is on, what it turns on,
 * and which variables would turn it on.
 *
 * Derived from the same resolvers the app itself uses (`resolveSignInMethods`,
 * `resolveAiCapabilities`), so the card can never disagree with what the app
 * does. Reads variable *names* only — no value ever leaves this function, only
 * booleans and names, so the result is safe to hand to a client component.
 *
 * Pure, and imports only pure modules, so it is unit-tested without mocks.
 */

import { AI_SETUP_OPTIONS, resolveAiCapabilities, type AiEnv } from "~/server/services/ai/capabilities";
import { resolveSignInMethods } from "~/server/auth/signInMethods";

/** `on`: configured. `off`: optional and not configured. `attention`: configured in a way the admin should fix. */
export type SetupItemState = "on" | "off" | "attention";

export type SetupItemId = "email" | "oauth" | "openai" | "anthropic" | "assistant" | "youtube";

export interface SetupItem {
  id: SetupItemId;
  label: string;
  state: SetupItemState;
  /** One or two sentences on where this item stands now. */
  summary: string;
  /** What configuring it turns on. */
  turnsOn: string;
  /**
   * Ways to turn it on: each inner list is one alternative, a set of variables
   * set together. Empty when there is nothing to set.
   */
  variableSets: string[][];
}

export interface SetupStatus {
  items: SetupItem[];
  /** Where this install's variables are set, in the platform's own words. */
  whereToSet: string;
  /** How many items are `off` or `attention`. */
  openCount: number;
}

function isSet(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0;
}

const EMAIL_VARIABLE_SETS = [["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD", "EMAIL_FROM"], ["AUTH_POSTMARK_KEY"]];
const OAUTH_VARIABLE_SETS = [
  ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
  ["AUTH_DISCORD_ID", "AUTH_DISCORD_SECRET"],
];

function emailItem(env: AiEnv, hasOAuth: boolean): SetupItem {
  const { emailDelivery } = resolveSignInMethods(env);
  const base = {
    id: "email" as const,
    label: "Email",
    turnsOn: "email sign-in codes for everyone you invite, invitation emails and notification emails",
  };

  if (emailDelivery === "smtp" || emailDelivery === "postmark") {
    const via = emailDelivery === "smtp" ? "SMTP" : "Postmark";
    return { ...base, state: "on", summary: `Sign-in codes and notifications are emailed over ${via}.`, variableSets: [] };
  }
  if (emailDelivery === "log") {
    const oauthHint = hasOAuth
      ? " You can already sign in with OAuth, so you can also set AUTH_LOG_SIGN_IN_CODES=false to stop the logging."
      : "";
    return {
      ...base,
      state: "attention",
      summary:
        "Your sign-in codes are written to the server log, so anyone who can read the log can sign in as you, and nobody else can sign in by email. Set up email before you invite anyone." +
        oauthHint,
      variableSets: EMAIL_VARIABLE_SETS,
    };
  }
  return {
    ...base,
    state: "off",
    summary: "Nobody can sign in by email, and invitations and notifications aren't emailed.",
    variableSets: EMAIL_VARIABLE_SETS,
  };
}

function oauthItem(env: AiEnv): SetupItem {
  const methods = resolveSignInMethods(env);
  const providers = [methods.google && "Google", methods.discord && "Discord", methods.microsoft && "Microsoft"].filter(
    (name): name is string => typeof name === "string",
  );
  const base = { id: "oauth" as const, label: "Sign in with Google or Discord", turnsOn: "one-click sign-in with an OAuth app you create" };
  if (providers.length > 0) {
    return { ...base, state: "on", summary: `People can sign in with ${providers.join(" and ")}.`, variableSets: [] };
  }
  return { ...base, state: "off", summary: "Not set up. Optional when email is set up.", variableSets: OAUTH_VARIABLE_SETS };
}

function aiItems(env: AiEnv): SetupItem[] {
  const capabilities = resolveAiCapabilities(env);
  const isOn: Record<string, boolean> = {
    OPENAI_API_KEY: capabilities.openai,
    ANTHROPIC_API_KEY: capabilities.anthropic,
    MASTRA_API_URL: capabilities.assistant,
  };
  const ids: Record<string, SetupItemId> = {
    OPENAI_API_KEY: "openai",
    ANTHROPIC_API_KEY: "anthropic",
    MASTRA_API_URL: "assistant",
  };

  return AI_SETUP_OPTIONS.map((option) => {
    const on = isOn[option.variable] ?? false;
    const id = ids[option.variable] ?? "openai";
    // The card's pill already says On/Off, so the summary doesn't repeat it.
    let summary = on ? "Configured." : "The app works without it.";
    if (id === "assistant" && !on) {
      if (isSet(env.SELFHOST_MASTRA_HOST)) {
        summary = "Start Docker Compose with --profile assistant (it needs ANTHROPIC_API_KEY) to run the bundled Assistant.";
      } else {
        summary = "The Assistant runs as a separate Mastra service: point MASTRA_API_URL at one you run.";
        if (isOnRailway(env)) summary += " The Railway template doesn't include it yet.";
      }
    }
    return {
      id,
      label: option.label,
      state: on ? "on" : "off",
      summary,
      turnsOn: option.turnsOn,
      variableSets: on ? [] : [[option.variable]],
    } satisfies SetupItem;
  });
}

/** Mirrors `isYouTubeSummaryConfigured` (src/server/services/youtubeSummary/youtubeSummary.ts), read from env. */
function youtubeItem(env: AiEnv): SetupItem {
  const on = (isSet(env.ANTHROPIC_API_KEY) && isSet(env.SUPADATA_API_KEY)) || isSet(env.GEMINI_API_KEY);
  return {
    id: "youtube",
    label: "YouTube articles",
    state: on ? "on" : "off",
    summary: on ? "On." : "Off. Saved YouTube videos keep their link and title only.",
    turnsOn: "a written article for each YouTube video you save",
    variableSets: on ? [] : [["ANTHROPIC_API_KEY", "SUPADATA_API_KEY"], ["GEMINI_API_KEY"]],
  };
}

/** Railway injects these into every service. */
function isOnRailway(env: AiEnv): boolean {
  return isSet(env.RAILWAY_PROJECT_ID) || isSet(env.RAILWAY_ENVIRONMENT);
}

function whereToSet(env: AiEnv): string {
  if (isOnRailway(env)) {
    return "Add variables on the app service in Railway (Variables tab), then deploy the change: Railway restarts the app with them.";
  }
  if (isSet(env.SELFHOST_MASTRA_HOST)) {
    return "Add variables to your .env file and run docker compose up -d again.";
  }
  return "Set variables in the app's environment, then restart it.";
}

export function resolveSetupStatus(env: AiEnv): SetupStatus {
  const oauth = oauthItem(env);
  const items = [emailItem(env, oauth.state === "on"), oauth, ...aiItems(env), youtubeItem(env)];
  return {
    items,
    whereToSet: whereToSet(env),
    openCount: items.filter((item) => item.state !== "on").length,
  };
}
