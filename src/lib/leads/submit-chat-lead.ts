import { randomUUID } from "node:crypto";
import { submitChatLead } from "@/lib/contact";
import { readLeadContactSecret } from "@/lib/leads/contact-secret";
import { activeLeadStore, LeadStoreError, type LeadStore } from "@/lib/leads/store";
import { validateLeadInput } from "@/lib/leads/validate";

export type ChatLeadSubmitResult =
  | { ok: true; duplicate: boolean; leadId: string }
  | { ok: false; reason: "invalid" | "unavailable" | "delivery_failed" };

type Delivery = (input: { email: string; phone: string }) => Promise<{ ok: true } | { ok: false }>;

let deliveryOverride: Delivery | null = null;

export function setChatLeadDeliveryForTests(delivery: Delivery | null): void {
  deliveryOverride = delivery;
}

/** Tests inject delivery. Live chat must send Web3Forms from the browser. */
export function chatLeadDeliveryOverridden(): boolean {
  return deliveryOverride !== null;
}

async function deliver(input: { email: string; phone: string }): Promise<boolean> {
  const send = deliveryOverride ?? ((details) => submitChatLead(details));
  try {
    const result = await send(input);
    return result.ok;
  } catch {
    return false;
  }
}

/**
 * Validate, send the original details to Web3Forms, then store only redacted values.
 * A Web3Forms failure is not reported as success and does not create a lead.
 */
export async function submitValidatedChatLead(input: {
  email: string;
  phone: string;
  sessionId: string;
  generation: string | null;
  idempotencyKey?: string;
  store?: LeadStore;
}): Promise<ChatLeadSubmitResult> {
  const secret = readLeadContactSecret();
  if (!secret) return { ok: false, reason: "unavailable" };

  const validated = validateLeadInput({
    name: "Chat visitor",
    email: input.email,
    phone: input.phone,
    requirement: "Chatbot contact request",
    idempotencyKey: input.idempotencyKey ?? randomUUID(),
  });
  if (!validated.ok) return { ok: false, reason: "invalid" };

  const store = input.store ?? activeLeadStore();
  try {
    const existing = await store.findDuplicate(validated.value, input.sessionId);
    if (existing && existing.sessionId === input.sessionId) {
      return { ok: true, duplicate: true, leadId: existing._id };
    }
    const delivered = await deliver({ email: validated.value.email, phone: validated.value.phone });
    if (!delivered) return { ok: false, reason: "delivery_failed" };
    const saved = await store.save(validated.value, input.sessionId, input.generation);
    return { ok: true, duplicate: saved.duplicate, leadId: saved.lead._id };
  } catch (error) {
    if (error instanceof LeadStoreError) return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "unavailable" };
  }
}

/** Validate and detect duplicates without calling Web3Forms. */
export async function prepareChatLead(input: {
  email: string;
  phone: string;
  sessionId: string;
  store?: LeadStore;
}): Promise<ChatLeadSubmitResult> {
  const secret = readLeadContactSecret();
  if (!secret) return { ok: false, reason: "unavailable" };

  const validated = validateLeadInput({
    name: "Chat visitor",
    email: input.email,
    phone: input.phone,
    requirement: "Chatbot contact request",
    idempotencyKey: randomUUID(),
  });
  if (!validated.ok) return { ok: false, reason: "invalid" };

  const store = input.store ?? activeLeadStore();
  try {
    const existing = await store.findDuplicate(validated.value, input.sessionId);
    if (existing && existing.sessionId === input.sessionId) {
      return { ok: true, duplicate: true, leadId: existing._id };
    }
    return { ok: true, duplicate: false, leadId: "" };
  } catch (error) {
    if (error instanceof LeadStoreError) return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "unavailable" };
  }
}

/** Save a lead after the browser has delivered the original details to Web3Forms. */
export async function saveDeliveredChatLead(input: {
  email: string;
  phone: string;
  sessionId: string;
  generation: string | null;
  store?: LeadStore;
}): Promise<ChatLeadSubmitResult> {
  const secret = readLeadContactSecret();
  if (!secret) return { ok: false, reason: "unavailable" };

  const validated = validateLeadInput({
    name: "Chat visitor",
    email: input.email,
    phone: input.phone,
    requirement: "Chatbot contact request",
    idempotencyKey: randomUUID(),
  });
  if (!validated.ok) return { ok: false, reason: "invalid" };

  const store = input.store ?? activeLeadStore();
  try {
    const saved = await store.save(validated.value, input.sessionId, input.generation);
    return { ok: true, duplicate: saved.duplicate, leadId: saved.lead._id };
  } catch (error) {
    if (error instanceof LeadStoreError) return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "unavailable" };
  }
}
