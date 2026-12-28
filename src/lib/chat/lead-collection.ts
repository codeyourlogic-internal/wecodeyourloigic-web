import { isValidEmail, isValidPhone } from "@/lib/validation";
import type { LeadDraft } from "@/lib/leads/contact-secret";

export { visitorWantsTeamContact } from "@/lib/chat/visitor-intent";

const EMAIL_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const LOOSE_EMAIL_IN_TEXT = /[^\s@]+@[^\s@]*/;
const PHONE_IN_TEXT = /(?:\+?\d[\d\s().-]{8,}\d)/;

export const LEAD_ASK_BOTH =
  "Please share your email address and phone number so our team can contact you.";
export const LEAD_ASK_EMAIL = "Please share your email address.";
export const LEAD_ASK_PHONE = "Please share your phone number.";
export const LEAD_INVALID_EMAIL = "That email address is not valid. Please share a correct email address.";
export const LEAD_INVALID_PHONE = "That phone number is not valid. Please share a correct phone number.";
export const LEAD_PENDING = "Sending your details now.";
export const LEAD_SUCCESS = "Thank you. Our team has your email and phone number and will contact you.";
export const LEAD_DUPLICATE = "We already have your details. Our team will contact you.";
export const LEAD_FAILURE = "We could not send your details just now. Please try again.";
export const LEAD_LIMIT_ASK =
  "This chat has reached its limit. Please share your email address and phone number so our team can contact you.";
export const LEAD_REMIND_EMAIL =
  "I still need your email address so our team can contact you.";
export const LEAD_REMIND_PHONE =
  "I still need your phone number so our team can contact you.";
export const LEAD_REMIND_BOTH =
  "I still need your email address and phone number so our team can contact you.";
export const LEAD_COMPANY_CONTACT_NOTE =
  "Those are our company contact details, not the details we still need from you.";

const VISITOR_EMAIL_ASK =
  /\b(?:share|send|provide|give|need)\b.{0,48}\byour\b.{0,24}\b(?:e-?mail(?:\s+address)?)\b|\byour\b.{0,24}\b(?:e-?mail(?:\s+address)?)\b.{0,32}\b(?:share|send|provide|please)\b/i;
const VISITOR_PHONE_ASK =
  /\b(?:share|send|provide|give|need)\b.{0,48}\byour\b.{0,24}\b(?:phone(?:\s+number)?|mobile(?:\s+number)?)\b|\byour\b.{0,24}\b(?:phone(?:\s+number)?)\b.{0,32}\b(?:share|send|provide|please)\b/i;

export type ExtractedContact = {
  email?: string;
  phone?: string;
  invalidEmail: boolean;
  invalidPhone: boolean;
};

function looksLikePhoneAttempt(message: string): boolean {
  const digits = message.replace(/\D/g, "");
  if (digits.length < 1) return false;
  if (/^[\d\s+().-]+$/.test(message.trim())) return true;
  return digits.length >= 3 && /\b(?:phone|mobile|cell|number|whatsapp|call)\b/i.test(message);
}

/**
 * An attempted email that is not a valid address. Questions about the company
 * email stay ordinary conversation. A bare word such as "hello" is not an attempt.
 */
export function looksLikeEmailAttempt(message: string): boolean {
  const text = message.trim();
  if (!text || text.includes("?")) return false;
  if (/\b(?:your|company|official)\s+(?:e-?mail|mail)\b/i.test(text)) return false;
  if (LOOSE_EMAIL_IN_TEXT.test(text)) return true;

  const candidate = text.replace(/^(?:my\s+)?(?:e-?mail(?:\s+address)?|mail)\s*(?:is|:)?\s*/i, "").trim();
  if (candidate && !/\s/.test(candidate) && /(?:e-?mail|mail)/i.test(candidate) && !isValidEmail(candidate)) {
    return true;
  }
  if (
    candidate &&
    !/\s/.test(candidate) &&
    /[A-Za-z]/.test(candidate) &&
    /[._%+]/.test(candidate) &&
    !isValidEmail(candidate)
  ) {
    return true;
  }
  return Boolean(
    /\b(?:e-?mail|mail)\b/i.test(text) && candidate && candidate !== text && !isValidEmail(candidate),
  );
}

export function extractContactDetails(message: string): ExtractedContact {
  const emailMatch = message.match(EMAIL_IN_TEXT);
  const looseEmail = message.match(LOOSE_EMAIL_IN_TEXT);
  const phoneMatch = message.match(PHONE_IN_TEXT);
  const email = emailMatch?.[0];
  const phone = phoneMatch?.[0]?.trim();
  const validEmail = Boolean(email && isValidEmail(email));
  const validPhone = Boolean(phone && isValidPhone(phone));
  return {
    ...(validEmail && email ? { email: email.trim() } : {}),
    ...(validPhone && phone ? { phone } : {}),
    invalidEmail: Boolean((email && !validEmail) || (!validEmail && looseEmail)),
    invalidPhone: Boolean((phone && !validPhone) || (!validPhone && looksLikePhoneAttempt(message))),
  };
}

export type LeadCollectionResult = {
  reply: string;
  draft: LeadDraft;
  ready: boolean;
};

/** Merge this message into the details already collected. Ask only for what is still missing. */
export function continueLeadCollection(message: string, current: LeadDraft): LeadCollectionResult {
  const found = extractContactDetails(message);
  const attemptedInvalidEmail = !current.email && !found.email && looksLikeEmailAttempt(message);
  if (found.invalidEmail || attemptedInvalidEmail) {
    return { reply: LEAD_INVALID_EMAIL, draft: current, ready: false };
  }
  if (found.invalidPhone) {
    const draft: LeadDraft = {
      ...(current.email || found.email ? { email: found.email ?? current.email } : {}),
      ...(current.phone ? { phone: current.phone } : {}),
    };
    return { reply: LEAD_INVALID_PHONE, draft, ready: false };
  }
  const draft: LeadDraft = {
    ...(current.email || found.email ? { email: found.email ?? current.email } : {}),
    ...(current.phone || found.phone ? { phone: found.phone ?? current.phone } : {}),
  };
  if (draft.email && draft.phone) {
    return { reply: LEAD_SUCCESS, draft, ready: true };
  }
  if (draft.email) return { reply: LEAD_ASK_PHONE, draft, ready: false };
  if (draft.phone) return { reply: LEAD_ASK_EMAIL, draft, ready: false };
  return { reply: LEAD_ASK_BOTH, draft, ready: false };
}

/** Reminder used after an ordinary answer. Standalone collection turns keep the existing ask copy. */
export function missingVisitorDetailReminder(draft: LeadDraft): string | null {
  if (draft.email && draft.phone) return null;
  if (draft.email) return LEAD_REMIND_PHONE;
  if (draft.phone) return LEAD_REMIND_EMAIL;
  return LEAD_REMIND_BOTH;
}

function asksForVisitorEmail(reply: string): boolean {
  return (
    VISITOR_EMAIL_ASK.test(reply) ||
    reply.includes(LEAD_ASK_EMAIL) ||
    reply.includes(LEAD_ASK_BOTH) ||
    reply.includes(LEAD_REMIND_EMAIL) ||
    reply.includes(LEAD_REMIND_BOTH)
  );
}

function asksForVisitorPhone(reply: string): boolean {
  return (
    VISITOR_PHONE_ASK.test(reply) ||
    reply.includes(LEAD_ASK_PHONE) ||
    reply.includes(LEAD_ASK_BOTH) ||
    reply.includes(LEAD_REMIND_PHONE) ||
    reply.includes(LEAD_REMIND_BOTH)
  );
}

/** True when the answer already asks for every visitor detail that is still missing. */
export function replyAlreadyAsksForMissingVisitorDetail(reply: string, draft: LeadDraft): boolean {
  if (!draft.email && !asksForVisitorEmail(reply)) return false;
  if (!draft.phone && !asksForVisitorPhone(reply)) return false;
  return true;
}

/**
 * Keep the answer, then ask only for the visitor detail that is still missing.
 * Company contact answers are labelled so they are not confused with the visitor's own details.
 */
export function appendCollectionReminder(
  answer: string,
  draft: LeadDraft,
  askedCompanyContact: boolean,
): string {
  const reminder = missingVisitorDetailReminder(draft);
  if (!reminder) return answer;
  if (replyAlreadyAsksForMissingVisitorDetail(answer, draft)) return answer;
  const note = askedCompanyContact ? `${LEAD_COMPANY_CONTACT_NOTE} ` : "";
  return `${answer} ${note}${reminder}`.trim();
}
