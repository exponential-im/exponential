import { describe, expect, it } from "vitest";
import { resolveSetupStatus, type SetupItemId } from "../setupStatus";

function item(env: Record<string, string>, id: SetupItemId) {
  const found = resolveSetupStatus({ NODE_ENV: "production", ...env }).items.find((entry) => entry.id === id);
  if (!found) throw new Error(`no ${id} item`);
  return found;
}

describe("resolveSetupStatus", () => {
  it("describes a fresh Railway install: codes in the log need attention, everything else off", () => {
    const status = resolveSetupStatus({
      NODE_ENV: "production",
      AUTH_LOG_SIGN_IN_CODES: "true",
      RAILWAY_PROJECT_ID: "p",
    });

    expect(status.items.map((entry) => [entry.id, entry.state])).toEqual([
      ["email", "attention"],
      ["oauth", "off"],
      ["openai", "off"],
      ["anthropic", "off"],
      ["assistant", "off"],
      ["youtube", "off"],
    ]);
    expect(status.openCount).toBe(6);
    expect(status.whereToSet).toMatch(/app service in Railway/);
    expect(item({ RAILWAY_PROJECT_ID: "p" }, "assistant").summary).toMatch(/Railway template doesn't include it/);
  });

  it("marks email on once SMTP or Postmark is configured, and offers nothing to set", () => {
    const smtp = item({ SMTP_HOST: "smtp.test", EMAIL_FROM: "a@b.test", AUTH_LOG_SIGN_IN_CODES: "true" }, "email");
    expect(smtp).toMatchObject({ state: "on", variableSets: [] });
    expect(smtp.summary).toMatch(/SMTP/);
    expect(item({ AUTH_POSTMARK_KEY: "k" }, "email").summary).toMatch(/Postmark/);
  });

  it("tells an admin with OAuth but logged codes they can switch the logging off", () => {
    const email = item(
      { AUTH_LOG_SIGN_IN_CODES: "true", GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" },
      "email",
    );
    expect(email.state).toBe("attention");
    expect(email.summary).toMatch(/AUTH_LOG_SIGN_IN_CODES=false/);
    expect(item({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" }, "oauth").summary).toBe(
      "People can sign in with Google.",
    );
  });

  it("follows the app's own AI resolver, including Mastra being off in production without a URL", () => {
    expect(item({ OPENAI_API_KEY: "sk" }, "openai").state).toBe("on");
    expect(item({}, "assistant")).toMatchObject({ state: "off", variableSets: [["MASTRA_API_URL"]] });
    expect(item({ MASTRA_API_URL: "http://mastra:4111" }, "assistant").state).toBe("on");
  });

  it("points Docker Compose installs at the assistant profile", () => {
    const env = { SELFHOST_MASTRA_HOST: "mastra" };
    expect(item(env, "assistant").summary).toMatch(/--profile assistant/);
    expect(resolveSetupStatus({ NODE_ENV: "production", ...env }).whereToSet).toMatch(/docker compose up -d/);
  });

  it("needs Anthropic with Supadata, or Gemini, for YouTube articles", () => {
    expect(item({ ANTHROPIC_API_KEY: "a" }, "youtube").state).toBe("off");
    expect(item({ ANTHROPIC_API_KEY: "a", SUPADATA_API_KEY: "s" }, "youtube").state).toBe("on");
    expect(item({ GEMINI_API_KEY: "g" }, "youtube").state).toBe("on");
  });

  it("never carries a variable's value, only its name", () => {
    const secret = "sk-very-secret-value";
    const status = resolveSetupStatus({ NODE_ENV: "production", OPENAI_API_KEY: secret, SMTP_PASSWORD: secret });
    expect(JSON.stringify(status)).not.toContain(secret);
  });
});
