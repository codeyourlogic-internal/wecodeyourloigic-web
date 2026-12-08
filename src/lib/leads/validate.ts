import { isValidEmail, isValidPhone } from "@/lib/validation";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const LEAD_NAME_MAX = 120;
export const LEAD_REQUIREMENT_MAX = 2_000;
export const LEAD_PHONE_MAX = 22;

export type LeadField = "name" | "email" | "phone" | "requirement" | "idempotencyKey";

export type LeadFieldErrors = Partial<Record<LeadField, string>>;

export type ValidLeadInput = {
  name: string;
  email: string;
  emailNormalized: string;
  phone?: string;
  requirement: string;
  requirementNormalized: string;
  idempotencyKey: string;
};

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function normalizeRequirement(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** Server-side lead checks. Messages are fixed and do not echo the submitted values. */
export function validateLeadInput(input: {
  name: unknown;
  email: unknown;
  phone: unknown;
  requirement: unknown;
  idempotencyKey: unknown;
}): { ok: true; value: ValidLeadInput } | { ok: false; fields: LeadFieldErrors } {
  const fields: LeadFieldErrors = {};

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) fields.name = "Name is required.";
  else if (name.length > LEAD_NAME_MAX) fields.name = "Name is too long.";

  const email = typeof input.email === "string" ? input.email.trim() : "";
  if (!email) fields.email = "Email is required.";
  else if (!isValidEmail(email)) fields.email = "Email is invalid.";

  let phone: string | undefined;
  if (typeof input.phone === "string" && input.phone.trim()) {
    const trimmed = input.phone.trim();
    if (trimmed.length > LEAD_PHONE_MAX || !isValidPhone(trimmed)) fields.phone = "Phone is invalid.";
    else phone = trimmed;
  } else if (input.phone !== undefined && input.phone !== null && input.phone !== "") {
    fields.phone = "Phone is invalid.";
  }

  const requirement = typeof input.requirement === "string" ? input.requirement.trim() : "";
  if (!requirement) fields.requirement = "Requirement is required.";
  else if (requirement.length > LEAD_REQUIREMENT_MAX) fields.requirement = "Requirement is too long.";

  const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
  if (!isUuid(idempotencyKey)) fields.idempotencyKey = "Idempotency key is invalid.";

  if (Object.keys(fields).length > 0) return { ok: false, fields };

  return {
    ok: true,
    value: {
      name,
      email,
      emailNormalized: normalizeEmail(email),
      ...(phone ? { phone } : {}),
      requirement,
      requirementNormalized: normalizeRequirement(requirement),
      idempotencyKey,
    },
  };
}
