# Email-in

Forward or CC an email to a workspace's or project's address and Exponential
files it as a Page, attachments included, then replies with a link. V1 of the
Email-in feature (ticket `plum.owl`); acting on the email is V2 (`sunny.ivy`).

Decisions: D-0110 (Postmark inbound webhook), D-0111 (token addresses),
D-0112 (body becomes a Page, attachments are Documents tied to it).

## How a message flows

1. **Address.** `emailIn.create` (workspace settings → Integrations, or the
   project settings drawer) makes an inbound `ChannelLink` with
   `provider: "email"` and a 24-character random `externalId`. The address is
   `<token>@$EMAIL_INBOUND_DOMAIN`. Rotate replaces the token; delete removes
   the link. Workspace address: owners and admins manage it, members see it.
   Project address: project editors manage it, project insiders see it. The
   generic `channelLink.*` procedures refuse and hide `email` links.
2. **Webhook.** Postmark POSTs the parsed email to `POST /api/webhooks/email`
   (`src/app/api/webhooks/email/route.ts`). Postmark does not sign inbound
   webhooks, so the URL carries HTTP basic auth, checked against
   `EMAIL_INBOUND_WEBHOOK_USER` / `_PASSWORD`. An email sent to several Email-in
   addresses is filed once, at the first address whose workspace the sender
   belongs to (the address Postmark delivered it for comes first).
3. **Checks** (`src/server/services/emailIn/inboundService.ts`), all required:
   a recipient is a live address; the From address belongs to a member of
   that workspace (their account email, or an extra address they verified on
   Settings → Profile, see below); `Received-SPF: Pass` (or `SPF_PASS`) and `DKIM_VALID_AU`
   in Postmark's `X-Spam-Tests`. Only the first copy of each header is read,
   because Postmark prepends its own. A failure is dropped with **no reply**
   and reported (`area: emailIn.rejected`, no ticket filed).
4. **Filing.** `InboundEmail` (unique on Postmark's `MessageID`) makes a
   retry of a filed email a no-op. Attachments go to Vercel Blob at a fixed
   path per email, then the Page is created through `page.create` as the
   sender (its placement checks apply) and its id is recorded on the row, then
   one `Document` per attachment (`knowledgePageId` set, `ingestionStatus:
   pending`) is written in the same transaction that marks the row filed. A
   retry while another request is still filing the email gets a 503, so
   Postmark keeps retrying. A retry after a failure, or after a claim stuck in
   `processing` for over two minutes (the request died), reuses that Page and overwrites the same files,
   so it never files the email twice.
5. **Reply.** `sendEmailInReceiptEmail` answers the From address on the original subject,
   threaded with `In-Reply-To`, listing what was filed and linking the Page.
6. **Search.** The Page is embedded like any Page. Attachments are extracted
   and embedded by the `ingest-email-attachments` cron (every 5 minutes).
   `KnowledgeService.search` and the `document` router show a page-tied
   Document only to people who can view its Page.

Email content is data. V1 never runs or follows anything written in an email.

## Sending from other addresses

People often forward from a work address that isn't the one they sign in
with. On **Settings → Profile → Other email addresses** a user adds such an
address and opens the link emailed to it (ticket `loud.shore`,
`services/userEmails/userEmailService.ts`, `UserEmail` table).

- Self-service only. The address decides who a Page is filed as, so only the
  person who reads that mailbox can attach it. Adding and verifying are
  human-only procedures; an agent acting for someone cannot.
- The link works for 24 hours and only while signed in to the account that
  added the address. Five verification emails per user per hour.
- One owner per address: verifying fails if another account has it as its
  account email or a verified extra address (checked under an advisory lock).
  Adding never checks this, so the form can't reveal who has an account.
- Unverified addresses never count. Removing one stops it counting at once.
- The account email wins when both match, and the Page header and the reply
  use the address the email actually came from.

## Setup (once per install)

1. DNS: an MX record for the inbound domain (`in.exponential.im`) pointing to
   `inbound.postmarkapp.com`, priority 10.
2. Postmark: on the server whose token is `AUTH_POSTMARK_KEY`, open the
   Default Inbound Stream → Settings. Set the inbound domain, and the webhook
   URL `https://<user>:<password>@www.exponential.im/api/webhooks/email`.
   **Turn on spam filtering. This is required for security, not optional.**
   Postmark only prepends `X-Spam-Tests` when spam filtering is on. With it
   off, the first `X-Spam-Tests` is whatever the sender wrote, so a forged
   `DKIM_VALID_AU` would pass and anyone who knows a member's email address
   and the Email-in address could file mail as that member. The code cannot
   tell Postmark's header from a forged one; this setting is the control.
3. Vercel (Production): set `EMAIL_INBOUND_WEBHOOK_USER` and
   `EMAIL_INBOUND_WEBHOOK_PASSWORD` to the same pair. `EMAIL_INBOUND_DOMAIN`
   is optional (default `in.exponential.im`).

## Limits

- Vercel caps a request body at 4.5 MB, so an email with more than about
  3 MB of attachments never reaches the webhook. Postmark retries, then gives
  up; the sender gets no reply.
- Up to 20 attachments of up to 25 MB each are filed per email; inline
  images (signature logos) are skipped. Text is extracted from PDF, DOCX,
  plain text, Markdown, CSV and HTML; other types are stored but not
  searchable.
- Attachment files are public Blob URLs under an HMAC-derived folder name
  (keyed on `AUTH_SECRET`), so they cannot be guessed. Anyone holding the link can download the file.
- The sender check proves the email came from the From address's
  **domain**, not that mailbox: SPF and DKIM are per domain. Someone at the
  same domain, or a service that domain's SPF authorizes, who knows the
  Email-in address could file a Page as a colleague who is a member. V1
  accepts this. Rotate the address if it leaks.
- Deleting an attachment's Document deletes its file, so the link in the
  Page's Attachments list stops working. This is on purpose: deleting is how
  an attachment is withdrawn.
- If a request dies in the moment between creating the Page and recording
  its id on the `InboundEmail` row, a retry files a second Page. A retry at
  any other point reuses the first Page.
