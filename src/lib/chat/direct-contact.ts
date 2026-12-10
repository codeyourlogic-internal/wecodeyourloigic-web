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

/**
 * A question about meetings, cadence, or project progress.
 * "Connect with the team twice a week" is this, not a request for the phone number.
 */
function isProjectCommunication(text: string): boolean {
  return (
    /\b(?:meetings?|schedul\w*|weekly|twice|thrice|frequenc\w*|progress|updates?|status reports?)\b/.test(text) ||
    /\b(?:times? a week|a week|every week|how often|how frequently)\b/.test(text) ||
    /\b(?:going on|how work is going|development progress|project updates?)\b/.test(text)
  );
}

/** "Speak with someone about my project" is about the work, not a request for the published phone or email. */
function speaksAboutTheWork(text: string): boolean {
  return /\b(?:speak|talk)\b/.test(text) && /\b(?:project|progress|development|requirements|work)\b/.test(text);
}

function asksToReachPeople(text: string): boolean {
  if (isTechnicalIntegration(text) || isProjectCommunication(text) || speaksAboutTheWork(text)) return false;
  if (/\bhow (?:can|do|to) i (?:contact|reach|connect|enquire|inquire|get in touch)\b/.test(text)) return true;
  const asksForInformation =
    /\b(?:what|which|features?|modules?|technolog\w*|how does|how do|steps|process|example)\b/.test(text) &&
    !/\b(?:contact details|contact info|phone|e ?mail)\b/.test(text);
  if (asksForInformation) return false;
  if (/\b(?:get in touch|speak|talk|sales team|contact details|contact info|who should i contact)\b/.test(text)) {
    return true;
  }
  if (/\b(?:contact|reach|enquir\w*|inquir\w*)\b/.test(text) && (PEOPLE.test(text) || text.split(/\s+/).length <= 10)) {
    return true;
  }
  // A short "connect" or "how to connect" asks for a way to reach the team.
  // A longer sentence that merely contains "connect" and "team" does not.
  if (/\bconnect\b/.test(text) && text.split(/\s+/).length <= 8) return true;
  return false;
}

/**
 * A request for a published phone number, email, or a way to reach the team.
 * Technical "connect X to Y" questions stay on the normal answer path.
 */
export function directContactKind(message: string): DirectContactKind | null {
  const text = normalizeContactText(message);
  if (!text || isTechnicalIntegration(text) || isProjectCommunication(text)) return null;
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
