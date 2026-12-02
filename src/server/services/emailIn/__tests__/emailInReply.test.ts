import { describe, expect, it, vi } from "vitest";

vi.mock("~/server/db", () => ({ db: {} }));

const { buildEmailInReceiptEmail } = await import("~/server/services/EmailService");
const { isOwnBlobUrl } = await import("../attachmentIngest");

describe("Email-in reply", () => {
  const base = {
    to: "james@example.com",
    originalSubject: "Fwd: Situation report",
    pageTitle: "Fwd: Situation report",
    pageUrl: "https://www.exponential.im/w/clear/pages/p1",
    placeName: "CLEAR",
    attachmentNames: ["report.pdf"],
    workspaceId: "ws1",
  };

  it("replies on the original subject with the page link and the files", () => {
    const email = buildEmailInReceiptEmail(base);
    expect(email.subject).toBe("Re: Fwd: Situation report");
    expect(email.textBody).toContain("https://www.exponential.im/w/clear/pages/p1");
    expect(email.textBody).toContain("- report.pdf");
    expect(email.htmlBody).toContain('href="https://www.exponential.im/w/clear/pages/p1"');
  });

  it("escapes sender-written names in the HTML", () => {
    const email = buildEmailInReceiptEmail({
      ...base,
      pageTitle: "<script>x</script>",
      attachmentNames: ['<img src=x onerror="y">.pdf'],
    });
    expect(email.htmlBody).not.toContain("<script>");
    expect(email.htmlBody).not.toContain("<img");
  });

  it("does not stack Re: prefixes", () => {
    expect(buildEmailInReceiptEmail({ ...base, originalSubject: "RE: hi" }).subject).toBe("RE: hi");
  });
});

describe("attachment ingest URL guard", () => {
  it("only fetches files on this app's Vercel Blob store", () => {
    expect(isOwnBlobUrl("https://abc.public.blob.vercel-storage.com/email-in/x.pdf")).toBe(true);
    expect(isOwnBlobUrl("http://abc.public.blob.vercel-storage.com/x.pdf")).toBe(false);
    expect(isOwnBlobUrl("https://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isOwnBlobUrl("https://public.blob.vercel-storage.com.evil.test/x")).toBe(false);
    expect(isOwnBlobUrl(null)).toBe(false);
  });
});
