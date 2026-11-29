import { describe, it, expect, vi, beforeEach } from "vitest";

const auth = vi.hoisted(() => vi.fn());
const resolveGoPageWorkspaceSlug = vi.hoisted(() => vi.fn());
const resolveGoWorkspaceSlug = vi.hoisted(() => vi.fn());

vi.mock("~/server/auth", () => ({ auth }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/services/goLinks", async (importOriginal) => {
  const real = await importOriginal<typeof import("~/server/services/goLinks")>();
  return { ...real, resolveGoPageWorkspaceSlug, resolveGoWorkspaceSlug };
});

import { GET } from "../route";

function call(path: string) {
  return GET(new Request(`https://app.test/go/${path}`), {
    params: Promise.resolve({ route: path.split("/") }),
  });
}

describe("GET /go/<route>", () => {
  beforeEach(() => {
    auth.mockResolvedValue({ user: { id: "u1" } });
    resolveGoWorkspaceSlug.mockResolvedValue("my-default");
    resolveGoPageWorkspaceSlug.mockResolvedValue(null);
  });

  it("opens /go/pages/<id> in the page's own workspace", async () => {
    resolveGoPageWorkspaceSlug.mockResolvedValue("page-home");
    const res = await call("pages/pg1");
    expect(res.headers.get("location")).toBe("https://app.test/w/page-home/pages/pg1");
    expect(resolveGoPageWorkspaceSlug).toHaveBeenCalledWith({}, "u1", "pages/pg1");
  });

  it("falls back to the reader's default workspace when the page doesn't resolve", async () => {
    const res = await call("pages/pg1");
    expect(res.headers.get("location")).toBe("https://app.test/w/my-default/pages/pg1");
  });

  it("other routes use the default workspace", async () => {
    const res = await call("goals");
    expect(res.headers.get("location")).toBe("https://app.test/w/my-default/goals");
  });
});
