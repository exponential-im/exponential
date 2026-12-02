import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { getTestDb } from "~/test/test-db";
import { createTestCaller } from "~/test/trpc-helpers";
import {
  addProjectMember,
  addWorkspaceMember,
  createProject,
  createUser,
  createWorkspace,
} from "~/test/factories";

// Side effects outside the database: Blob storage, the reply email, and the
// page embedding the page.create call schedules.
const storeFile = vi.fn(async (path: string) => ({
  url: `https://store.public.blob.vercel-storage.com/${path}`,
}));
const deleteFile = vi.fn(async (_url: string) => undefined);
vi.mock("~/lib/blob", () => ({
  uploadBufferToBlob: (_bytes: Buffer, path: string) => storeFile(path),
  deleteFromBlob: (url: string) => deleteFile(url),
  findBlobByPathname: async () => null,
}));
const sendReply = vi.fn(async () => undefined);
vi.mock("~/server/services/EmailService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/services/EmailService")>()),
  sendEmailInReceiptEmail: (params: unknown) => sendReply(params),
}));
vi.mock("~/server/services/embedding/EmbeddingTriggerService", () => ({
  getEmbeddingTriggerService: () => ({
    triggerPageEmbedding: () => undefined,
    clearPageChunks: async () => undefined,
  }),
}));

const { POST } = await import("../email/route");

const USER = "postmark";
const PASSWORD = "s3cret";
const DOMAIN = "in.example.test";

function basicAuth(user = USER, password = PASSWORD) {
  return `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
}

const PASSING_HEADERS = [
  { Name: "Received-SPF", Value: "Pass (sender SPF authorized)" },
  { Name: "X-Spam-Tests", Value: "DKIM_SIGNED,DKIM_VALID,DKIM_VALID_AU,SPF_PASS" },
  { Name: "Message-ID", Value: "<original@mail.example.com>" },
];

function inboundPayload(opts: {
  to: string;
  from: string;
  messageId?: string;
  headers?: { Name: string; Value: string }[];
  attachments?: { Name: string; Content: string; ContentType: string }[];
}) {
  return {
    MessageID: opts.messageId ?? `msg-${Math.random().toString(36).slice(2)}`,
    FromFull: { Email: opts.from, Name: "Sender" },
    ToFull: [{ Email: opts.to }],
    CcFull: [],
    Subject: "Fwd: Situation report",
    Date: "Tue, 2 Dec 2026 10:00:00 +0000",
    TextBody: "---------- Forwarded message ---------\nThe numbers are in.",
    Headers: opts.headers ?? PASSING_HEADERS,
    Attachments: opts.attachments ?? [],
  };
}

function post(body: unknown, authorization: string | null = basicAuth()) {
  return POST(
    new NextRequest("https://app.test/api/webhooks/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("POST /api/webhooks/email (Email-in)", () => {
  let db: ReturnType<typeof getTestDb>;

  beforeEach(() => {
    db = getTestDb();
    vi.stubEnv("EMAIL_INBOUND_WEBHOOK_USER", USER);
    vi.stubEnv("EMAIL_INBOUND_WEBHOOK_PASSWORD", PASSWORD);
    vi.stubEnv("EMAIL_INBOUND_DOMAIN", DOMAIN);
    storeFile.mockClear();
    deleteFile.mockClear();
    sendReply.mockClear();
  });

  async function workspaceWithAddress(opts: { project?: { isRestricted: boolean } } = {}) {
    const owner = await createUser(db);
    const workspace = await createWorkspace(db, { ownerId: owner.id });
    const project = opts.project
      ? await createProject(db, {
          createdById: owner.id,
          workspaceId: workspace.id,
          isRestricted: opts.project.isRestricted,
        })
      : null;
    const view = await createTestCaller(owner.id).emailIn.create({
      workspaceId: workspace.id,
      projectId: project?.id ?? null,
    });
    return { owner, workspace, project, address: view.address!.email };
  }

  it("refuses a request without the webhook credentials", async () => {
    const { owner, address } = await workspaceWithAddress();
    const body = inboundPayload({ to: address, from: owner.email! });
    expect((await post(body, null)).status).toBe(401);
    expect((await post(body, basicAuth(USER, "wrong"))).status).toBe(401);
    expect(await db.knowledgePage.count({ where: { createdById: owner.id } })).toBe(0);
  });

  it("drops mail to an unknown address without replying", async () => {
    const { owner } = await workspaceWithAddress();
    const response = await post(
      inboundPayload({ to: `abcdefghjkmnpqrstuvwxyz23@${DOMAIN}`, from: owner.email! }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "rejected" });
    expect(await db.inboundEmail.count()).toBe(0);
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("drops mail from someone who is not a member of the workspace", async () => {
    const { address, workspace } = await workspaceWithAddress();
    const stranger = await createUser(db);
    const response = await post(inboundPayload({ to: address, from: stranger.email! }));
    expect(await response.json()).toEqual({ status: "rejected" });
    expect(await db.knowledgePage.count({ where: { workspaceId: workspace.id } })).toBe(0);
    expect(storeFile).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("drops a member's mail when DKIM does not pass", async () => {
    const { owner, address, workspace } = await workspaceWithAddress();
    const response = await post(
      inboundPayload({
        to: address,
        from: owner.email!,
        headers: [{ Name: "Received-SPF", Value: "Pass" }],
      }),
    );
    expect(await response.json()).toEqual({ status: "rejected" });
    expect(await db.knowledgePage.count({ where: { workspaceId: workspace.id } })).toBe(0);
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("drops mail to a rotated address", async () => {
    const { owner, address, workspace } = await workspaceWithAddress();
    await createTestCaller(owner.id).emailIn.rotate({ workspaceId: workspace.id });
    const response = await post(inboundPayload({ to: address, from: owner.email! }));
    expect(await response.json()).toEqual({ status: "rejected" });
  });

  it("files mail from a member's verified extra address as them, and drops an unverified one", async () => {
    const { address, workspace } = await workspaceWithAddress();
    const sender = await createUser(db);
    await addWorkspaceMember(db, workspace.id, sender.id, "member");
    await db.userEmail.create({
      data: { userId: sender.id, email: "sender@work.example.com", verifiedAt: new Date() },
    });
    await db.userEmail.create({ data: { userId: sender.id, email: "pending@work.example.com" } });

    const unverified = await post(inboundPayload({ to: address, from: "pending@work.example.com" }));
    expect(await unverified.json()).toEqual({ status: "rejected" });
    expect(sendReply).not.toHaveBeenCalled();

    const response = await post(inboundPayload({ to: address, from: "Sender@Work.example.com" }));
    expect(await response.json()).toEqual({ status: "filed" });
    const page = await db.knowledgePage.findFirstOrThrow({ where: { workspaceId: workspace.id } });
    expect(page.createdById).toBe(sender.id);
    expect(page.body).toContain("sender@work.example.com");
    // The reply goes back to the address the email came from.
    expect(sendReply).toHaveBeenCalledWith(expect.objectContaining({ to: "sender@work.example.com" }));
  });

  it("files a member's email and its PDF in the project, replies once, and ignores a retry", async () => {
    const { owner, address, workspace, project } = await workspaceWithAddress({
      project: { isRestricted: true },
    });
    const sender = await createUser(db);
    await addWorkspaceMember(db, workspace.id, sender.id, "member");
    await addProjectMember(db, project!.id, sender.id, "editor");
    const outsider = await createUser(db);
    await addWorkspaceMember(db, workspace.id, outsider.id, "member");

    const body = inboundPayload({
      to: `"CLEAR" <${address.toUpperCase()}>`,
      from: sender.email!.toUpperCase(),
      messageId: "postmark-message-1",
      attachments: [
        {
          Name: "report.pdf",
          Content: Buffer.from("%PDF-1.4 fake").toString("base64"),
          ContentType: "application/pdf",
        },
      ],
    });
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "filed" });

    const page = await db.knowledgePage.findFirstOrThrow({ where: { workspaceId: workspace.id } });
    expect(page).toMatchObject({
      projectId: project!.id,
      createdById: sender.id,
      title: "Fwd: Situation report",
    });
    expect(page.body).toContain("The numbers are in.");
    expect(page.body).toContain("[report.pdf](https://store.public.blob.vercel-storage.com/");

    const document = await db.document.findFirstOrThrow({ where: { knowledgePageId: page.id } });
    expect(document).toMatchObject({
      workspaceId: workspace.id,
      uploadedById: sender.id,
      sourceType: "email_attachment",
      mimeType: "application/pdf",
      ingestionStatus: "pending",
    });

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: "postmark-message-1" } });
    expect(inbound).toMatchObject({ status: "filed", knowledgePageId: page.id, attachmentCount: 1 });

    expect(sendReply).toHaveBeenCalledTimes(1);
    expect(sendReply).toHaveBeenCalledWith(
      expect.objectContaining({
        to: sender.email,
        pageUrl: expect.stringContaining(`/pages/${page.id}`),
        attachmentNames: ["report.pdf"],
        originalMessageId: "<original@mail.example.com>",
      }),
    );

    // Postmark retries the same message: nothing new is filed or sent.
    expect(await (await post(body)).json()).toEqual({ status: "duplicate" });
    expect(await db.knowledgePage.count({ where: { workspaceId: workspace.id } })).toBe(1);
    expect(sendReply).toHaveBeenCalledTimes(1);

    // The attachment follows the restricted project's Page: the sender sees it,
    // a workspace member outside the project does not.
    const senderDocs = await createTestCaller(sender.id).document.list({ workspaceId: workspace.id });
    expect(senderDocs.documents.map((d) => d.id)).toContain(document.id);
    // A member who can view the project's Page but not edit it cannot delete
    // its attachment.
    const viewer = await createUser(db);
    await addWorkspaceMember(db, workspace.id, viewer.id, "member");
    await addProjectMember(db, project!.id, viewer.id, "viewer");
    await expect(
      createTestCaller(viewer.id).document.delete({ workspaceId: workspace.id, id: document.id }),
    ).rejects.toThrow();
    expect(await db.document.count({ where: { id: document.id } })).toBe(1);

    // Nor delete its file through a decoy Document that names the same URL.
    const decoy = await createTestCaller(viewer.id).document.create({
      workspaceId: workspace.id,
      title: "decoy",
      sourceType: "email_attachment",
      sourceUri: document.sourceUri!,
    });
    deleteFile.mockClear();
    await createTestCaller(viewer.id).document.delete({ workspaceId: workspace.id, id: decoy.document.id });
    expect(deleteFile).not.toHaveBeenCalled();

    const download = await createTestCaller(sender.id).document.getDownloadUrl({
      workspaceId: workspace.id,
      id: document.id,
    });
    expect(download.url).toBe(document.sourceUri);
    const outsiderDocs = await createTestCaller(outsider.id).document.list({ workspaceId: workspace.id });
    expect(outsiderDocs.documents.map((d) => d.id)).not.toContain(document.id);
    await expect(
      createTestCaller(outsider.id).document.getById({ workspaceId: workspace.id, id: document.id }),
    ).rejects.toThrow();
    expect(owner.id).toBeTruthy();
  });

  it("takes over a claim whose request died, reusing the Page it had created", async () => {
    const { owner, address, workspace } = await workspaceWithAddress();
    const body = inboundPayload({
      to: address,
      from: owner.email!,
      messageId: "postmark-message-2",
      attachments: [
        { Name: "a.pdf", Content: Buffer.from("%PDF-1.4").toString("base64"), ContentType: "application/pdf" },
      ],
    });
    expect(await (await post(body)).json()).toEqual({ status: "filed" });
    const page = await db.knowledgePage.findFirstOrThrow({ where: { workspaceId: workspace.id } });

    // As if the first request died after creating the Page: the claim is stuck
    // in processing with no Documents.
    await db.document.deleteMany({ where: { knowledgePageId: page.id } });
    await db.$executeRaw`UPDATE "InboundEmail" SET status = 'processing', "updatedAt" = now() - interval '1 minute' WHERE "messageId" = 'postmark-message-2'`;

    // Inside the lease: not acknowledged, so Postmark retries later.
    const inFlight = await post(body);
    expect(inFlight.status).toBe(503);
    expect(await inFlight.json()).toEqual({ status: "in_flight" });

    await db.$executeRaw`UPDATE "InboundEmail" SET "updatedAt" = now() - interval '10 minutes' WHERE "messageId" = 'postmark-message-2'`;
    expect(await (await post(body)).json()).toEqual({ status: "filed" });

    expect(await db.knowledgePage.count({ where: { workspaceId: workspace.id } })).toBe(1);
    expect(await db.document.count({ where: { knowledgePageId: page.id } })).toBe(1);
    const paths = storeFile.mock.calls.map(([path]) => path);
    expect(new Set(paths).size).toBe(1);
  });

  it("files at the sender's own workspace when another workspace's address is listed first", async () => {
    const { owner, address, workspace } = await workspaceWithAddress();
    const other = await workspaceWithAddress();
    const response = await post({
      ...inboundPayload({ to: other.address, from: owner.email! }),
      CcFull: [{ Email: address }],
    });
    expect(await response.json()).toEqual({ status: "filed" });
    expect(await db.knowledgePage.count({ where: { workspaceId: workspace.id } })).toBe(1);
    expect(await db.knowledgePage.count({ where: { workspaceId: other.workspace.id } })).toBe(0);
  });

  it("deletes an attachment's file and chunks with its Document or its Page", async () => {
    const { owner, address, workspace } = await workspaceWithAddress();
    const pdf = { Content: Buffer.from("%PDF-1.4").toString("base64"), ContentType: "application/pdf" };
    expect(
      await (
        await post(
          inboundPayload({
            to: address,
            from: owner.email!,
            attachments: [
              { Name: "a.pdf", ...pdf },
              { Name: "b.pdf", ...pdf },
            ],
          }),
        )
      ).json(),
    ).toEqual({ status: "filed" });
    const page = await db.knowledgePage.findFirstOrThrow({ where: { workspaceId: workspace.id } });
    const [first, second] = await db.document.findMany({
      where: { knowledgePageId: page.id },
      orderBy: { title: "asc" },
    });
    for (const doc of [first!, second!]) {
      await db.knowledgeChunk.create({
        data: {
          sourceType: "document",
          sourceId: doc.id,
          workspaceId: workspace.id,
          userId: owner.id,
          chunkIndex: 0,
          content: "x",
        },
      });
    }
    const caller = createTestCaller(owner.id);

    await caller.document.delete({ workspaceId: workspace.id, id: first!.id });
    expect(deleteFile).toHaveBeenCalledWith(first!.sourceUri);
    expect(await db.knowledgeChunk.count({ where: { sourceId: first!.id } })).toBe(0);

    await caller.page.delete({ id: page.id });
    expect(deleteFile).toHaveBeenCalledWith(second!.sourceUri);
    expect(await db.document.count({ where: { id: second!.id } })).toBe(0);
    expect(await db.knowledgeChunk.count({ where: { sourceId: second!.id } })).toBe(0);
  });

  it("deletes the files already stored when a later upload fails", async () => {
    const { owner, address, workspace } = await workspaceWithAddress();
    storeFile
      .mockImplementationOnce(async (path: string) => ({ url: `https://store.public.blob.vercel-storage.com/${path}` }))
      .mockImplementationOnce(async () => {
        throw new Error("Blob is down");
      });
    const pdf = { Content: Buffer.from("%PDF-1.4").toString("base64"), ContentType: "application/pdf" };
    const response = await post(
      inboundPayload({
        to: address,
        from: owner.email!,
        attachments: [
          { Name: "a.pdf", ...pdf },
          { Name: "b.pdf", ...pdf },
        ],
      }),
    );
    expect(response.status).toBe(500);
    expect(deleteFile).toHaveBeenCalledTimes(1);
    expect(await db.knowledgePage.count({ where: { workspaceId: workspace.id } })).toBe(0);
  });

  it("drops a viewer's email and deletes the files it had stored", async () => {
    const { address, workspace } = await workspaceWithAddress();
    const viewer = await createUser(db);
    await addWorkspaceMember(db, workspace.id, viewer.id, "viewer");
    const response = await post(
      inboundPayload({
        to: address,
        from: viewer.email!,
        attachments: [
          { Name: "a.pdf", Content: Buffer.from("%PDF-1.4").toString("base64"), ContentType: "application/pdf" },
        ],
      }),
    );
    expect(await response.json()).toEqual({ status: "rejected" });
    expect(await db.knowledgePage.count({ where: { workspaceId: workspace.id } })).toBe(0);
    expect(storeFile).toHaveBeenCalledTimes(1);
    expect(deleteFile).toHaveBeenCalledTimes(1);
    expect(sendReply).not.toHaveBeenCalled();
  });

  it("gives a scope one address even when two creates race", async () => {
    const owner = await createUser(db);
    const workspace = await createWorkspace(db, { ownerId: owner.id });
    const caller = createTestCaller(owner.id);
    const [a, b] = await Promise.all([
      caller.emailIn.create({ workspaceId: workspace.id }),
      caller.emailIn.create({ workspaceId: workspace.id }),
    ]);
    expect(a.address!.email).toBe(b.address!.email);
    expect(await db.channelLink.count({ where: { workspaceId: workspace.id, provider: "email" } })).toBe(1);
  });

  it("keeps the project's address from members outside a restricted project", async () => {
    const { workspace, project } = await workspaceWithAddress({ project: { isRestricted: true } });
    const outsider = await createUser(db);
    await addWorkspaceMember(db, workspace.id, outsider.id, "member");
    await expect(
      createTestCaller(outsider.id).emailIn.get({ workspaceId: workspace.id, projectId: project!.id }),
    ).rejects.toThrow();
    const links = await createTestCaller(outsider.id).channelLink.list({ workspaceId: workspace.id });
    expect(links).toHaveLength(0);
  });
});
