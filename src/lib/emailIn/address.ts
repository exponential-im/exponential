/**
 * Email-in addresses (D-0111): `<token>@<domain>`, where the token is the
 * `externalId` of an inbound `ChannelLink` with provider `"email"`. The token
 * is random and rotatable; the domain is the install's inbound domain.
 *
 * Pure helpers, shared by the settings UI (to show the address), the address
 * service (to mint tokens) and the inbound webhook (to read the token back out
 * of a recipient).
 */

/** `ChannelLink.provider` for Email-in addresses. */
export const EMAIL_IN_PROVIDER = "email";

/** The inbound domain when `EMAIL_INBOUND_DOMAIN` is unset. */
export const DEFAULT_EMAIL_INBOUND_DOMAIN = "in.exponential.im";

/** Lowercase letters and digits without look-alikes (no 0/o, 1/l/i). */
const TOKEN_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** 24 characters of a 31-letter alphabet: about 119 bits. */
export const EMAIL_IN_TOKEN_LENGTH = 24;

const TOKEN_PATTERN = new RegExp(`^[${TOKEN_ALPHABET}]{${EMAIL_IN_TOKEN_LENGTH}}$`);

/** The inbound domain this install receives mail on. */
export function emailInboundDomain(env: Record<string, string | undefined> = process.env): string {
  const configured = env.EMAIL_INBOUND_DOMAIN?.trim().toLowerCase();
  return configured && configured.length > 0 ? configured : DEFAULT_EMAIL_INBOUND_DOMAIN;
}

/**
 * Mint a fresh address token from `randomBytes`. Rejection sampling keeps
 * every letter equally likely (256 is not a multiple of 31).
 */
export function generateEmailInToken(randomBytes: (size: number) => Uint8Array): string {
  const limit = 256 - (256 % TOKEN_ALPHABET.length);
  let token = "";
  while (token.length < EMAIL_IN_TOKEN_LENGTH) {
    for (const byte of randomBytes(EMAIL_IN_TOKEN_LENGTH * 2)) {
      if (byte >= limit) continue;
      token += TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length];
      if (token.length === EMAIL_IN_TOKEN_LENGTH) break;
    }
  }
  return token;
}

/** Whether `value` has the shape of an address token. */
export function isEmailInToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

/** The full address for a token. */
export function formatEmailInAddress(token: string, domain: string): string {
  return `${token}@${domain}`;
}

/**
 * The token in a recipient address, or null when the address is not on the
 * inbound domain or its local part is not a token. Tolerates a display name
 * (`Name <x@y>`), case, and a `+tag` suffix (dropped).
 */
export function parseEmailInToken(recipient: string, domain: string): string | null {
  const bracketed = /<([^>]+)>/.exec(recipient);
  const address = (bracketed?.[1] ?? recipient).trim().toLowerCase();
  const at = address.lastIndexOf("@");
  if (at <= 0) return null;
  if (address.slice(at + 1) !== domain.toLowerCase()) return null;
  const local = address.slice(0, at).split("+")[0] ?? "";
  return isEmailInToken(local) ? local : null;
}
