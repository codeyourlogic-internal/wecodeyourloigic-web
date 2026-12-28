import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync } from "node:crypto";

export const LEAD_CONTACT_SECRET = "LEAD_CONTACT_SECRET";

const MIN_SECRET_LENGTH = 16;

/** Server-only secret for lead lookup hashes and the in-progress contact draft. */
export function readLeadContactSecret(env: Record<string, string | undefined> = process.env): string | null {
  const secret = env[LEAD_CONTACT_SECRET]?.trim() ?? "";
  if (secret.length < MIN_SECRET_LENGTH) return null;
  return secret;
}

/** Keyed hash of the normalized email. The raw address is not stored. */
export function emailLookupHash(normalizedEmail: string, secret: string): string {
  return createHmac("sha256", secret).update(normalizedEmail).digest("hex");
}

function draftKey(secret: string): Buffer {
  return scryptSync(secret, "cyl-chat-lead-draft", 32);
}

export type LeadDraft = {
  email?: string;
  phone?: string;
};

/** Encrypt the details collected so far. The ciphertext is what MongoDB stores. */
export function sealLeadDraft(draft: LeadDraft, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", draftKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(draft), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function openLeadDraft(sealed: string, secret: string): LeadDraft {
  const raw = Buffer.from(sealed, "base64");
  if (raw.length < 29) return {};
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const encrypted = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", draftKey(secret), iv);
  decipher.setAuthTag(tag);
  const text = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object") return {};
  const record = parsed as Record<string, unknown>;
  return {
    ...(typeof record.email === "string" ? { email: record.email } : {}),
    ...(typeof record.phone === "string" ? { phone: record.phone } : {}),
  };
}
