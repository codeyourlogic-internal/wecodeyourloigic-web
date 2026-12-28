import { companyInfo } from "@/data/site";
import { visitorWantsTeamContact } from "@/lib/chat/visitor-intent";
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

const PRODUCT_SUBJECT =
  /\b(?:crms?|erps?|websites?|web\s?apps?|web\s?applications?|mobiles?|androids?|ios|apps?|applications?|e-?commerce|woocommerces?|desktops?|shops?|stores?|clouds?|devops|ai|machine learning|llms?|blockchains?|softwares?|portals?|saas|platforms?|chatbots?)\b/;

const TIMELINE_ASK =
  /\b(?:how long|how much time|how soon|timelines?|durations?|time will it take|will it take|take to (?:build|develop|make|finish|complete)|delivery time)\b/;

const PRICE_ASK =
  /\b(?:pric\w*|costs?|quotes?|quotations?|budgets?|fees?|rates?|how much (?:does|do|will|would|is|are))\b/;

const CADENCE_ASK =
  /\b(?:twice|thrice|frequenc\w*|weekly|times? a week|a week|every week|how often|how frequently|updates?|progress)\b/;

/**
 * Remove the contact-request wording so a CRM, price, or timeline question
 * in the same message is still visible.
 */
function withoutContactClauses(text: string): string {
  return text
    .replace(
      /\bhow (?:can|do|to) (?:i|we) (?:contact|reach|connect|enquire|inquire|get in touch)\b(?:\s+(?:with|to))?(?:\s+(?:the|your|our))?(?:\s+(?:team|company|someone|somebody|you|office|codeyourlogic))?/g,
      " ",
    )
    .replace(/\b(?:contact|reach|email|call)\b(?:\s+\w+){0,3}\b(?:team|company|someone|you|office)\b/g, " ")
    .replace(/\b(?:phone|telephone|mobile|contact)\s+(?:no|number)\b/g, " ")
    .replace(/\be ?mails?\b/g, " ")
    .replace(/\b(?:get in touch|contact details|contact info|phone number|email address)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The message asks for a service, a build, a price, or a timeline,
 * not only for a phone number or a way to reach the team.
 */
export function hasSubstantiveRequest(text: string): boolean {
  if (TIMELINE_ASK.test(text) || PRICE_ASK.test(text)) return true;
  const rest = withoutContactClauses(text);
  if (!rest) return false;
  if (PRODUCT_SUBJECT.test(rest)) return true;
  return /\b(?:build|develop|create|quotation|quote|project|services?|features?|modules?|process|integrat\w*)\b/.test(rest);
}

function asksToReachPeople(text: string): boolean {
  if (isTechnicalIntegration(text) || isProjectCommunication(text) || speaksAboutTheWork(text)) return false;
  // Asking how to reach the company is a request for the published details.
  // A visitor who wants to be contacted is classified separately as connect intent.
  if (/\bhow (?:can|do|to) (?:i|we) (?:contact|reach|connect|enquire|inquire|get in touch|call)\b/.test(text)) {
    return true;
  }
  if (/\bhow to (?:connect|contact|reach|get in touch)\b/.test(text)) return true;
  if (/\b(?:best|right) way to (?:contact|reach|get in touch)\b/.test(text)) return true;
  if (/\bwhere (?:do|can|should) (?:i|we) (?:send|submit)\b/.test(text)) return true;
  if (/\b(?:contact details|contact info|who should i contact|sales team|official contact)\b/.test(text)) return true;
  if (/\breach (?:the |your )?office\b/.test(text)) return true;
  return false;
}

/**
 * A request for a published phone number, email, or a way to reach the team.
 * Technical "connect X to Y" questions stay on the normal answer path.
 */
export function directContactKind(message: string): DirectContactKind | null {
  const text = normalizeContactText(message);
  if (!text || isTechnicalIntegration(text) || isProjectCommunication(text)) return null;
  // A visitor supplying their own address is not asking for the company email.
  if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(message)) return null;
  // A callback request asks for the visitor's own details, not the company number.
  if (visitorWantsTeamContact(message)) return null;
  // A CRM, price, or timeline question in the same message must reach retrieval.
  if (hasSubstantiveRequest(text)) return null;
  const phone = asksForPhone(text);
  const email = asksForEmail(text);
  if (phone && email) return "both";
  if (phone) return "phone";
  if (email) return "email";
  if (asksToReachPeople(text)) return "both";
  return null;
}

/**
 * The visitor asked for a phone, an email, or a way to reach the team.
 * This stays true when the same message also asks about a service or a timeline,
 * so the approved details can be added after that answer.
 * A question about meeting cadence or project progress is not a request for the published number.
 */
export function visitorAskedForContact(message: string): boolean {
  const text = normalizeContactText(message);
  if (!text || isTechnicalIntegration(text) || CADENCE_ASK.test(text)) return false;
  if (visitorWantsTeamContact(message)) return false;
  if (asksForPhone(text) || asksForEmail(text) || asksToReachPeople(text)) return true;
  return /\b(?:meetings?|schedul\w*)\b/.test(text) && PEOPLE.test(text);
}

/** Approved contact details from `companyInfo`. No second copy of the phone or email. */
export function directContactReply(kind: DirectContactKind): string {
  if (kind === "phone") return `The phone number is ${companyInfo.phone}.`;
  if (kind === "email") return `The email address is ${companyInfo.email}.`;
  return contactFollowUp();
}
