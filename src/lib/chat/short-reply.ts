import { companyInfo } from "@/data/site";
import { normalizeContactText } from "@/lib/chat/direct-contact";
import { contactFollowUp } from "@/lib/chat/output";

/**
 * A price, a timeline, or a meeting has to stay in the answer.
 * Those questions are not the services menu.
 */
const LEAVES_THE_MENU =
  /\b(?:how long|how much time|how soon|timelines?|durations?|time will it take|will it take|pric\w*|costs?|quotes?|quotations?|budgets?|fees?|how much|meet|meeting|schedule|tomorrow|appointment)\b/;

const ELABORATE =
  /\b(?:explain|elaborate|tell me more|more details|more detail|in detail|break (?:it|this) down|walk me through|go deeper)\b/;

const ONE_SERVICE =
  /\b(?:crms?|erps?|websites?|web apps?|mobile|android|ios|woocommerce|blockchain|desktops?|devops|machine learning|artificial intelligence)\b/;

const MENU =
  /\b(?:what|which) (?:all )?(?:kind of |types of )?(?:services?|offerings?|solutions?) (?:do |does |can |did )?(?:you|your|the company|company|u)\b|\b(?:what|which) (?:do|does|can) (?:you|your company|the company|company) (?:offer|provide|do)\b|\b(?:your services|services you (?:provide|offer|have)|services (?:the )?company (?:provide|offer)|what services)\b/;

const LIST_ITEM = /^\s*(?:[-*•]|\d+\.)\s+\S/;

/** The visitor asked to go further on something already mentioned. */
export function asksToElaborate(message: string): boolean {
  return ELABORATE.test(normalizeContactText(message));
}

/**
 * "What services do you provide?" and the same question in a visitor's own words.
 * A named product, a price, or a timeline is a different question.
 */
export function asksForServiceMenu(message: string): boolean {
  const text = normalizeContactText(message);
  if (!text || LEAVES_THE_MENU.test(text) || ELABORATE.test(text) || ONE_SERVICE.test(text)) return false;
  return MENU.test(text);
}

/** One sentence of the published services, then where to read or talk. */
export function serviceMenuReply(): string {
  return [
    "We provide web development, mobile development, WooCommerce and e-commerce, desktop applications, cloud and DevOps, AI and machine learning, blockchain, custom CRM and ERP, and dedicated developers.",
    `For a specific service, visit ${companyInfo.url}/services/.`,
    contactFollowUp(),
  ].join(" ");
}

function listLabel(line: string): string {
  const body = line.replace(/^\s*(?:[-*•]|\d+\.)\s+/, "").replace(/\*\*/g, "").trim();
  const colon = body.indexOf(":");
  if (colon > 0 && colon <= 60) return body.slice(0, colon).trim();
  return body.replace(/[.]+$/, "").trim();
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

function isListItem(line: string): boolean {
  return LIST_ITEM.test(line);
}

function isNamedPoint(line: string): boolean {
  return isListItem(line) || /^[A-Z][^:\n]{2,48}:\s+\S/.test(line);
}

function isLinkOnly(line: string): boolean {
  return /^(?:more info|read more|details|link)\s*:/i.test(line);
}

/** A bullet catalog, or the same catalog written as "Name: description" plus a link on each row. */
export function looksLikeCatalog(text: string): boolean {
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const items = lines.filter((line) => isListItem(line)).length;
  const plainLabels = lines.filter((line) => /^[A-Z][^:\n]{2,48}:\s+\S/.test(line)).length;
  const links = text.match(/https?:\/\/[^\s)]+/g)?.length ?? 0;
  const boldLabels = text.match(/\*\*[^*]{2,40}:\*\*/g)?.length ?? 0;
  return items >= 2 || plainLabels >= 3 || links >= 3 || boldLabels >= 3;
}

/**
 * Turn a point-by-point catalog into a sentence.
 * The introduction stays. Each item keeps its name, not the paragraph under it.
 */
function collapseCatalog(reply: string): string {
  const parts: string[] = [];
  let intro = "";
  let names: string[] = [];

  const flush = () => {
    if (names.length === 0) {
      if (intro) parts.push(intro);
    } else {
      const listed = joinNames(names);
      const lead = intro.replace(/[:]\s*$/, "").trim();
      const attaches = /:\s*$/.test(intro) || /\binclude$/i.test(lead);
      if (attaches && lead) parts.push(`${lead}: ${listed}.`);
      else if (lead) parts.push(`${lead.endsWith(".") ? lead : `${lead}.`} ${listed}.`);
      else parts.push(`${listed}.`);
    }
    intro = "";
    names = [];
  };

  for (const line of reply.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || isLinkOnly(trimmed)) continue;
    if (isNamedPoint(trimmed)) {
      const label = listLabel(trimmed);
      if (label) names.push(label);
      continue;
    }
    flush();
    intro = trimmed.replace(/\*\*/g, "").replace(/^#+\s*/, "");
  }
  flush();
  return parts.join(" ").replace(/\s+/g, " ").replace(/\.\./g, ".").trim();
}

function keepContact(original: string, next: string): string {
  const follow = contactFollowUp();
  if (!original.includes(follow) || next.includes(follow)) return next;
  return `${next} ${follow}`;
}

/**
 * A catalog becomes a short chat reply.
 * A reply that is already a few sentences is left as the model wrote it.
 * "Explain" or "tell me more" may stay a little longer, and still not a catalog.
 */
export function shortenVisitorReply(message: string, reply: string): string {
  if (!looksLikeCatalog(reply)) return reply;
  if (asksForServiceMenu(message)) return serviceMenuReply();
  const collapsed = collapseCatalog(reply);
  if (!collapsed) return reply;
  return keepContact(reply, collapsed);
}
