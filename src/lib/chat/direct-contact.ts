import { companyInfo } from "@/data/site";
import { contactFollowUp } from "@/lib/chat/output";

export type DirectContactKind = "phone" | "email" | "both";

/**
 * Fold casing, punctuation, and separators so "PHONE NUMBER /" and
 * "phone-number..." ask for the same thing. The original message is not stored here.
 */
export function normalizeContactText(message: string): string {
  return message
    .replace(/['’]/g, "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[\\/|_.…]+/g, " ")
    .replace(/-+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const PEOPLE = /\b(?:team|company|someone|somebody|sales|office|you|codeyourlogic)\b/;

const TECHNICAL_SYSTEM =
  /\b(?:apis?|databases?|servers?|payments?|gateways?|react|next(?:\.?js)?|node(?:\.?js)?|backends?|frontends?|flutter|aws|azure|apps?|applications?|websites?|services?|systems?)\b/;

/**
 * "Connect React to an API" is integration work.
 * "Connect with your team" is a contact request.
 */
function isTechnicalIntegration(text: string): boolean {
  if (!/\b(?:connect|integrat\w*|hook)\b/.test(text)) return false;
  if (PEOPLE.test(text)) return false;
  return TECHNICAL_SYSTEM.test(text);
}

function asksForPhone(text: string): boolean {
  // "Who invented the telephone?" mentions the device. It does not ask for a number.
  if (/\b(?:invented|inventor|discovered|history|population|weather|capital of)\b/.test(text)) return false;
  if (/\bmobiles?\b/.test(text) && /\b(?:apps?|applications?|development)\b/.test(text) && !/\bnumber\b/.test(text)) {
    return false;
  }
  if (/\bhow (?:can|do) i call\b/.test(text)) return true;
  if (/\bnumber (?:i can|to) call\b/.test(text)) return true;
  if (/\b(?:your|company|companys)\s+number\b/.test(text)) return true;
  if (/\b(?:your|company|companys)\s+(?:phone|telephone)\b/.test(text)) return true;
  if (/\bcontact\s+(?:no|number)\b/.test(text)) return true;
  if (/\bmobiles?\s+(?:no|number)\b/.test(text)) return true;
  if (/\b(?:phones?|telephones?)\s+(?:no|number)\b/.test(text)) return true;
  return /^(?:(?:please|share|give me|tell me) )?(?:your |the )?(?:phones?|telephones?)$/.test(text);
}

function asksForEmail(text: string): boolean {
  return /\be ?mails?\b/.test(text);
}

function asksToReachPeople(text: string): boolean {
  if (isTechnicalIntegration(text)) return false;
  if (/\bhow (?:can|do|to) i (?:contact|reach|connect|enquire|inquire|get in touch)\b/.test(text)) return true;
  const asksForInformation =
    /\b(?:what|which|features?|modules?|technolog\w*|how does|how do|steps|process|example)\b/.test(text) &&
    !/\b(?:contact details|contact info|phone|e ?mail)\b/.test(text);
  if (asksForInformation) return false;
  if (/\b(?:get in touch|speak|talk|discuss a project|sales team|contact details|contact info|who should i contact)\b/.test(text)) {
    return true;
  }
  if (/\b(?:contact|reach|enquir\w*|inquir\w*)\b/.test(text) && (PEOPLE.test(text) || text.split(/\s+/).length <= 10)) {
    return true;
  }
  if (/\bconnect\b/.test(text) && (text.split(/\s+/).length <= 8 || PEOPLE.test(text))) return true;
  return false;
}

/**
 * A request for a published phone number, email, or a way to reach the team.
 * Technical "connect X to Y" questions stay on the normal answer path.
 */
export function directContactKind(message: string): DirectContactKind | null {
  const text = normalizeContactText(message);
  if (!text || isTechnicalIntegration(text)) return null;
  const phone = asksForPhone(text);
  const email = asksForEmail(text);
  if (phone && email) return "both";
  if (phone) return "phone";
  if (email) return "email";
  if (asksToReachPeople(text)) return "both";
  return null;
}

/** Approved contact details from `companyInfo`. No second copy of the phone or email. */
export function directContactReply(kind: DirectContactKind): string {
  if (kind === "phone") return `The phone number is ${companyInfo.phone}.`;
  if (kind === "email") return `The email address is ${companyInfo.email}.`;
  return contactFollowUp();
}
