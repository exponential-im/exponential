import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";

import {
  DEFAULT_EMAIL_INBOUND_DOMAIN,
  EMAIL_IN_TOKEN_LENGTH,
  emailInboundDomain,
  formatEmailInAddress,
  generateEmailInToken,
  isEmailInToken,
  parseEmailInToken,
} from "../address";
import {
  checkSenderAuthentication,
  fileableAttachments,
  inboundBodyText,
  inboundRecipients,
  postmarkInboundSchema,
} from "../postmarkInbound";

const DOMAIN = "in.example.test";

function payload(overrides: Record<string, unknown> = {}) {
  return postmarkInboundSchema.parse({
    MessageID: "m-1",
    FromFull: { Email: "james@example.com", Name: "James" },
    ToFull: [{ Email: "someone@else.test" }],
    Subject: "Hello",
    Headers: [
      { Name: "Received-SPF", Value: "Pass (sender SPF authorized) identity=mailfrom" },
      { Name: "X-Spam-Tests", Value: "DKIM_SIGNED,DKIM_VALID,DKIM_VALID_AU,SPF_PASS" },
    ],
    ...overrides,
  });
}

describe("Email-in addresses", () => {
  it("mints tokens of the fixed length that parse back", () => {
    for (let i = 0; i < 50; i += 1) {
      const token = generateEmailInToken((n) => randomBytes(n));
      expect(token).toHaveLength(EMAIL_IN_TOKEN_LENGTH);
      expect(isEmailInToken(token)).toBe(true);
      expect(parseEmailInToken(formatEmailInAddress(token, DOMAIN), DOMAIN)).toBe(token);
    }
  });

  it("reads the token from a display-name address, any case, ignoring +tags", () => {
    const token = generateEmailInToken((n) => randomBytes(n));
    expect(parseEmailInToken(`CLEAR <${token.toUpperCase()}+x@IN.EXAMPLE.TEST>`, DOMAIN)).toBe(token);
  });

  it("refuses other domains and non-token local parts", () => {
    const token = generateEmailInToken((n) => randomBytes(n));
    expect(parseEmailInToken(`${token}@evil.test`, DOMAIN)).toBeNull();
    expect(parseEmailInToken(`workspace@${DOMAIN}`, DOMAIN)).toBeNull();
    expect(parseEmailInToken("not an address", DOMAIN)).toBeNull();
  });

  it("defaults the inbound domain", () => {
    expect(emailInboundDomain({})).toBe(DEFAULT_EMAIL_INBOUND_DOMAIN);
    expect(emailInboundDomain({ EMAIL_INBOUND_DOMAIN: " In.Other.Test " })).toBe("in.other.test");
  });
});

describe("Postmark inbound checks", () => {
  it("collects every recipient, original recipient first, without duplicates", () => {
    const p = payload({
      OriginalRecipient: "a@x.test",
      ToFull: [{ Email: "a@x.test" }, { Email: "b@x.test" }],
      CcFull: [{ Email: "c@x.test" }],
    });
    expect(inboundRecipients(p)).toEqual(["a@x.test", "b@x.test", "c@x.test"]);
  });

  it("passes SPF and author-aligned DKIM", () => {
    expect(checkSenderAuthentication(payload())).toMatchObject({ spf: true, dkim: true });
  });

  it("fails DKIM without DKIM_VALID_AU, and SPF on a softfail", () => {
    const result = checkSenderAuthentication(
      payload({
        Headers: [
          { Name: "Received-SPF", Value: "Softfail (domain does not designate)" },
          { Name: "X-Spam-Tests", Value: "DKIM_SIGNED,DKIM_VALID" },
        ],
      }),
    );
    expect(result.spf).toBe(false);
    expect(result.dkim).toBe(false);
    expect(result.reasons).toHaveLength(2);
  });

  it("trusts only the first copy of a header and never Authentication-Results", () => {
    const result = checkSenderAuthentication(
      payload({
        Headers: [
          { Name: "Received-SPF", Value: "Fail" },
          { Name: "X-Spam-Tests", Value: "SPF_FAIL" },
          // Written by the sender, below Postmark's own.
          { Name: "Received-SPF", Value: "Pass" },
          { Name: "X-Spam-Tests", Value: "DKIM_VALID_AU,SPF_PASS" },
          { Name: "Authentication-Results", Value: "mx; dkim=pass header.d=example.com; spf=pass" },
        ],
      }),
    );
    expect(result).toMatchObject({ spf: false, dkim: false });
  });

  it("files the text part, else the HTML converted", () => {
    expect(inboundBodyText(payload({ TextBody: " plain ", HtmlBody: "<b>x</b>" }), () => "html")).toBe("plain");
    expect(inboundBodyText(payload({ TextBody: "", HtmlBody: "<b>x</b>" }), () => " html ")).toBe("html");
  });

  it("skips inline images but keeps real attachments", () => {
    const p = payload({
      Attachments: [
        { Name: "logo.png", Content: "", ContentType: "image/png", ContentID: "logo@x" },
        { Name: "photo.png", Content: "", ContentType: "image/png" },
        { Name: "deck.pdf", Content: "", ContentType: "application/pdf" },
      ],
    });
    expect(fileableAttachments(p).map((a) => a.Name)).toEqual(["photo.png", "deck.pdf"]);
  });
});
