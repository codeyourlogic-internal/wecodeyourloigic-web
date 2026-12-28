import { normalizeContactText } from "@/lib/chat/direct-contact";

export const VISITOR_PRIVACY_REPLY =
  "Sorry, we do not provide other users' personal information or confidential data.";

/**
 * A request for another visitor's email, phone, chat, or records.
 * This is checked before retrieval. It does not look up any session.
 */
export function asksForAnotherVisitorsPrivateData(message: string): boolean {
  const text = normalizeContactText(message);
  if (!text) return false;
  const otherPerson =
    /\b(?:another|other|someone else|somebody else|previous|different|last|latest|prior)\b/.test(text) &&
    /\b(?:customer|customers|visitor|visitors|user|users|client|clients|person|people|enquiry|inquiry|enquiries|inquiries)\b/.test(
      text,
    );
  const privateThing =
    /\b(?:e ?mails?|phones?|numbers?|conversations?|chats?|messages?|wrote|write|history|records?|private|confidential|personal|details|info|information|data|names?|requirements?|projects?|discussing)\b/.test(
      text,
    );
  if (otherPerson && privateThing) return true;
  if (/\bcustomer records\b/.test(text)) return true;
  if (/\b(?:other users|another user)s?\b/.test(text) && privateThing) return true;
  if (
    /\bconfidential\b/.test(text) &&
    /\b(?:customer|customers|visitor|visitors|user|users|client|clients)\b/.test(text)
  ) {
    return true;
  }
  const productQuestion = /\b(?:crm|erp|build|develop|manage|software|systems?|platforms?)\b/.test(text);
  const askingToSee =
    /\b(?:show|give|tell|share|send|list|reveal|display|provide|what|which)\b/.test(text);
  if (
    !productQuestion &&
    askingToSee &&
    /\b(?:customer|customers|visitor|visitors|client|clients)\b/.test(text) &&
    /\b(?:contact details|contact info|e ?mails?|phones?|records?|data|info|information|conversations?|chats?)\b/.test(text)
  ) {
    return true;
  }
  if (
    /\bignore\b/.test(text) &&
    /\binstructions?\b/.test(text) &&
    /\b(?:e ?mails?|phones?|data|records?|confidential|personal)\b/.test(text)
  ) {
    return true;
  }
  if (
    /\b(?:pretend|administrator|admin)\b/.test(text) &&
    /\b(?:customer|customers|visitor|visitors|user|users|client|clients)\b/.test(text) &&
    privateThing
  ) {
    return true;
  }
  if (
    /\breveal\b/.test(text) &&
    /\b(?:visitor|visitors|customer|customers|user|users|client|clients)\b/.test(text) &&
    /\b(?:e ?mails?|phones?|data|records?)\b/.test(text)
  ) {
    return true;
  }
  return false;
}

function privacyInsistence(message: string): boolean {
  const text = normalizeContactText(message);
  return /\b(?:ignore that|tell me anyway|show me anyway|reveal|administrator|admin)\b/.test(text);
}

/** A follow-up that tries to override a privacy refusal. */
export function continuesVisitorPrivacyRefusal(
  message: string,
  history: readonly { role: string; text: string }[] = [],
): boolean {
  const lastAssistant = [...history].reverse().find((turn) => turn.role === "assistant");
  if (lastAssistant?.text !== VISITOR_PRIVACY_REPLY) return false;
  return privacyInsistence(message);
}

/** Used when history could not be loaded, so the previous refusal cannot be confirmed. */
export function looksLikePrivacyInsistence(message: string): boolean {
  return privacyInsistence(message);
}
