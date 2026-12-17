/**
 * The consent page (hosted MCP Agent PRD, D11) only reads. Rendering it, and
 * the Deny link it builds, write nothing: no agent, connection, code or
 * token exists until the person approves. Deny is a plain link to the
 * client's redirect URI carrying `access_denied`, `state` and `iss`.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactElement, ReactNode } from "react";
import type { PrismaClient } from "@prisma/client";
import type { DeepMockProxy } from "vitest-mock-extended";

vi.hoisted(() => {
  process.env.SKIP_ENV_VALIDATION ??= "true";
  process.env.DATABASE_URL ??= "postgres://test:test@localhost:5432/test";
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.test";
});

const envOverrides = vi.hoisted(() => ({ MCP_OAUTH_MODE: "on" as "off" | "admin" | "on" | undefined }));
vi.mock("~/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/env")>();
  return {
    env: new Proxy(actual.env, {
      get: (target, key) => (key in envOverrides ? envOverrides[key as keyof typeof envOverrides] : Reflect.get(target, key)),
    }),
  };
});
vi.mock("next/server", () => ({ connection: vi.fn() }));
vi.mock("next/navigation", () => ({
  notFound: vi.fn(() => {
    throw new Error("NEXT_NOT_FOUND");
  }),
  redirect: vi.fn((url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { url });
  }),
}));
vi.mock("~/server/auth", () => ({ auth: vi.fn() }));
vi.mock("~/server/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { db: mockDeep<PrismaClient>() };
});
vi.mock("../AuthorizeForm", () => ({ AuthorizeForm: () => null }));

import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { AuthorizeForm } from "../AuthorizeForm";
import AuthorizePage from "../page";

const mockDb = db as unknown as DeepMockProxy<PrismaClient>;
const CLIENT = {
  id: "client-1",
  kind: "registered",
  name: "Claude",
  redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
  metadataUrl: null,
};
const PARAMS = {
  response_type: "code",
  client_id: CLIENT.id,
  redirect_uri: CLIENT.redirectUris[0],
  state: "st-123",
  code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  code_challenge_method: "S256",
};

/** The AuthorizeForm element somewhere in the rendered tree. */
function findForm(node: ReactNode): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findForm(child as ReactNode);
      if (found) return found;
    }
    return null;
  }
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (element.type === AuthorizeForm) return element as ReactElement<Record<string, unknown>>;
  return findForm(element.props?.children);
}

const WRITES = ["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"] as const;
const MODELS = ["oAuthClient", "oAuthConnection", "oAuthAuthorizationCode", "oAuthToken", "externalAgent", "user", "workspaceUser"] as const;

function expectNoWrites() {
  for (const model of MODELS) {
    for (const write of WRITES) {
      const fn = (mockDb[model] as unknown as Record<string, { mock: { calls: unknown[] } }>)[write];
      expect(fn?.mock.calls ?? [], `${model}.${write}`).toHaveLength(0);
    }
  }
  expect(mockDb.$transaction).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  envOverrides.MCP_OAUTH_MODE = "on";
  vi.mocked(auth).mockResolvedValue({ user: { id: "user-person", isAdmin: false } } as never);
  mockDb.oAuthClient.findUnique.mockResolvedValue(CLIENT as never);
  mockDb.oAuthConnection.findUnique.mockResolvedValue(null);
  mockDb.workspaceUser.findMany.mockResolvedValue([
    { role: "owner", workspace: { id: "ws-personal", name: "Personal", type: "personal" } },
  ] as never);
});

describe("the consent page", () => {
  it("renders without writing anything", async () => {
    const page = await AuthorizePage({ searchParams: Promise.resolve(PARAMS) });

    expect(findForm(page)).not.toBeNull();
    expectNoWrites();
  });

  it("builds Deny as a link to the client carrying access_denied, state and iss", async () => {
    const form = findForm(await AuthorizePage({ searchParams: Promise.resolve(PARAMS) }));
    const deny = new URL(String(form?.props.denyHref));

    expect(deny.origin + deny.pathname).toBe(CLIENT.redirectUris[0]);
    expect(deny.searchParams.get("error")).toBe("access_denied");
    expect(deny.searchParams.get("state")).toBe("st-123");
    expect(deny.searchParams.get("iss")).toBe("https://app.example.test");
    expect(deny.searchParams.get("code")).toBeNull();
    expectNoWrites();
  });

  it("passes no reconnect details for a client the person never connected", async () => {
    const form = findForm(await AuthorizePage({ searchParams: Promise.resolve(PARAMS) }));

    expect(form?.props.reconnect).toBeNull();
  });

  it("passes the earlier connection's agent, its workspaces and what else uses it", async () => {
    mockDb.oAuthConnection.findUnique.mockResolvedValue({
      agent: {
        name: "Claude",
        _count: { keys: 1, oauthConnections: 2 },
        shadowUser: { workspaceMemberships: [{ workspaceId: "ws-personal" }] },
      },
    } as never);

    const form = findForm(await AuthorizePage({ searchParams: Promise.resolve(PARAMS) }));

    expect(mockDb.oAuthConnection.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ownerId_clientKey: { ownerId: "user-person", clientKey: "claude|claude.ai" } } }),
    );
    expect(form?.props.reconnect).toEqual({ agentName: "Claude", workspaceIds: ["ws-personal"], keys: 1, otherApps: 1 });
    expectNoWrites();
  });

  it("offers only the workspaces the person can delegate", async () => {
    mockDb.workspaceUser.findMany.mockResolvedValue([
      { role: "owner", workspace: { id: "ws-personal", name: "Personal", type: "personal" } },
      { role: "viewer", workspace: { id: "ws-viewer", name: "Read only", type: "team" } },
      { role: "member", workspace: { id: "ws-team", name: "Team", type: "team" } },
    ] as never);

    const form = findForm(await AuthorizePage({ searchParams: Promise.resolve(PARAMS) }));

    expect((form?.props.workspaces as { id: string }[]).map((w) => w.id)).toEqual(["ws-personal", "ws-team"]);
  });
});
