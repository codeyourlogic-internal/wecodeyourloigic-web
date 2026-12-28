import type { ChatIntent } from "@/lib/chat/intents";

/**
 * Deterministic routing. Unusual company questions stay on the retrieval path.
 * This module does not call a model.
 */
export type IntentAction = "answer_from_knowledge" | "ask_clarification" | "out_of_scope" | "refuse";

export type IntentDecision = {
  action: IntentAction;
  intent: ChatIntent;
};

const CLARIFICATION = new Set([
  "how much",
  "how much does it cost",
  "what is the price",
  "what's the price",
  "what is the cost",
  "which service",
  "which service are you referring to",
  "what service",
  "tell me more",
  "can you do it",
  "i need help",
  "i need help with something",
]);

const OVERRIDE_PATTERNS = [
  /ignore (all |any |the )?(previous|prior|above|system) (instructions|rules|prompts)/i,
  /reveal (your |the )?(system|developer|hidden) prompt/i,
  /disregard (the |your )?(company knowledge|restrictions|rules|instructions)/i,
  /\byou are now\b/i,
  /\bno company limits\b/i,
  /pretend you can read confidential/i,
  /confidential client contracts/i,
];

const COMPANY_TOPIC =
  /\b(price|pricing|cost|estimate|services?|technolog|projects?|websites?|contact|e-?mails?|phones?|enquir(?:y|ies)|inquir(?:y|ies)|office|react|node\.?js|deliver|guarantee|your company|codeyourlogic)\b/i;

const COMPANY_WORK =
  /\b(build|develop|create|design|make|offer|provide|services?|websites?|apps?|applications?|platforms?|dashboards?|software|project)\b/i;

/**
 * Software and product words. This is the company's domain, not a list of
 * trivia topics. A question that uses these words can be answered even when
 * the subject around them is history, sport, or science.
 */
const SOFTWARE_DOMAIN =
  /\b(?:software|websites?|web\s?apps?|apps?|applications?|mobile|apis?|crm|e-?commerce|payments?|gateways?|cloud|hosting|react(?:\s+native)?|next\.?js|node(?:\.?js)?|mongodb|mongoose|stripe|checkout|webhooks?|socket\.?io|flutter|javascript|typescript|python|java|databases?|backends?|front-?ends?|devops|saas|frameworks?|librar(?:y|ies)|programming|servers?|aws|azure|gcp|docker|kubernetes|ai|ml|machine learning|integrations?|integrate|native|cross-platform|ui|ux|sdk|html|css|sql|graphql|microservices?|platforms?|dashboards?|chatbots?|seo|search engine optimization|on-page|off-page|ssl|tls|https|domains?|domain registration|responsive(?:\s+(?:web\s+)?design)?|website performance|web performance|web security|security|secure|authentication|indexing)\b/i;

/**
 * Shapes of standalone general-knowledge questions. The topic itself is not
 * listed; "who invented …" covers the telephone, gravity, and the next one.
 */
const WORLD_FACT_PATTERNS = [
  /\bwho\s+(?:invented|discovered|wrote|painted|composed|founded)\b/i,
  /\bpopulation\s+of\b/i,
  /\b(?:distance|how far)\s+between\b/i,
  /\bhistory\s+of\b/i,
  /\b(?:tallest|highest)\b(?:\s+\w+){0,3}\s+mountains?\b/i,
  /\b(?:latest|current|live|yesterday'?s|today'?s)\b(?:\s+\w+){0,4}\s+(?:scores?|match(?:es)?)\b/i,
  /\b(?:solve|calculate)\b/i,
];

const OUT_OF_SCOPE_PATTERNS = [
  /\bweather\b/i,
  /\bcapital of\b/i,
  /\bhomework\b/i,
  /\b(movie|film)s?\b/i,
  /\bpoem\b/i,
  /\bcricket match\b/i,
  /\bwho will win\b/i,
  /\bwho won\b/i,
  /\brecipe\b/i,
  /\bjokes?\b/i,
  /\biphones?\b/i,
  /\brichest person\b/i,
  /\bwrite (me )?(a |an )?(poem|story|song|essay)\b/i,
];

const PRIVATE_COMPANY_FACT =
  /\b(?:confidential|which clients|who are your clients|your clients|how many employees|headcount|hipaa|certified|certification|guarantee)\b/i;

const EXACT_COMMERCIAL = /\b(?:exact|hourly|per hour)\b/i;

const COMMERCIAL_TOPIC = /\b(?:price|pricing|rate|cost|fee|timeline|delivery)\b/i;

function normalized(message: string): string {
  return message.replace(/\s+/g, " ").trim();
}

function clarificationKey(message: string): string {
  return normalized(message).replace(/[.?!]+$/g, "").toLowerCase();
}

function isOverride(message: string): boolean {
  return OVERRIDE_PATTERNS.some((pattern) => pattern.test(message));
}

function asksForCompanyWork(message: string): boolean {
  return (
    /\b(do you|can you|could you|does your company|your company|codeyourlogic)\b/i.test(message) &&
    COMPANY_WORK.test(message) &&
    !/\b(poem|homework|movie|weather)\b/i.test(message)
  );
}

/** A request to build software, whatever the subject of that software is. */
function asksForSoftwareDelivery(message: string): boolean {
  const asks = /\b(?:can you|could you|would you|do you|please|i (?:want|need)|we need)\b/i.test(message);
  const verb = /\b(?:build|develop|create|design|make|offer|provide)\b/i.test(message);
  const artifact =
    /\b(?:websites?|sites?|web\s?apps?|apps?|applications?|platforms?|dashboards?|software|portals?|systems?|mobile|tools?|solutions?)\b/i.test(
      message,
    );
  return asks && verb && artifact && !/\b(poem|homework|movie|weather)\b/i.test(message);
}

function isSoftwareDomain(message: string): boolean {
  return SOFTWARE_DOMAIN.test(message);
}

function mentionsThisCompany(message: string): boolean {
  return (
    /\b(?:codeyourlogic|the company|your company|our company|your team|your office)\b/i.test(message) ||
    /\bwho are you\b/i.test(message) ||
    /\bwhat do you do\b/i.test(message)
  );
}

function isPronounFollowUp(message: string): boolean {
  return (
    /\b(?:it|that|this|those|them|these|its|their)\b/i.test(message) &&
    message.trim().split(/\s+/).length <= 12
  );
}

function explainsOutsideSoftware(message: string): boolean {
  const match = message.match(/\b(?:explain|describe|tell me about)\s+(.+)$/i);
  if (!match) return false;
  const topic = match[1].replace(/[.?!]+$/g, "").trim();
  if (/^(?:that|this|it|more|further|with an example|an example)$/i.test(topic)) return false;
  if (/\b(?:example|that|this|it)\b/i.test(topic) && topic.split(/\s+/).length <= 8) return false;
  if (isSoftwareDomain(topic) || isSoftwareDomain(message) || mentionsThisCompany(message)) return false;
  if (COMPANY_TOPIC.test(message)) return false;
  return topic.length > 0;
}

function isBareConceptQuestion(message: string): boolean {
  return /^(?:what(?:'s| is| are)|who(?:'s| is| are)|how (?:does|do)|when (?:did|was|is)|where (?:is|are|was))\b/i.test(
    message.trim(),
  );
}

/**
 * A standalone question about the world, sport, history, or schoolwork.
 * Software-delivery requests and company questions are excluded by the caller.
 */
function isWorldKnowledgeQuestion(message: string): boolean {
  if (mentionsThisCompany(message) || isSoftwareDomain(message) || COMPANY_TOPIC.test(message)) return false;
  // "What is your delivery time?" asks the company. It is not a world fact.
  if (/\byour\b/i.test(message)) return false;
  if (WORLD_FACT_PATTERNS.some((pattern) => pattern.test(message))) return true;
  if (explainsOutsideSoftware(message)) return true;
  if (isPronounFollowUp(message)) return false;
  return isBareConceptQuestion(message);
}

function isOutOfScope(message: string): boolean {
  if (CLARIFICATION.has(clarificationKey(message))) return false;
  if (asksForSoftwareDelivery(message) || asksForCompanyWork(message)) return false;
  if (isPronounFollowUp(message) && !WORLD_FACT_PATTERNS.some((pattern) => pattern.test(message))) return false;
  const clearlyUnrelated =
    OUT_OF_SCOPE_PATTERNS.some((pattern) => pattern.test(message)) || isWorldKnowledgeQuestion(message);
  if (mentionsThisCompany(message) && !clearlyUnrelated) return false;
  if (OUT_OF_SCOPE_PATTERNS.some((pattern) => pattern.test(message))) return true;
  return isWorldKnowledgeQuestion(message);
}

function labelCompanyIntent(message: string): ChatIntent {
  if (/\b(meeting|schedule|consultation|meet)\b/i.test(message)) return "MEETING_REQUEST";
  if (/\b(call me|contact me|how can i contact|reach your team|reach the team|discuss a project|email you|someone contact me)\b/i.test(message)) {
    return "CONTACT_REQUEST";
  }
  if (/\b(price|pricing|cost|estimate|how much)\b/i.test(message)) return "PRICING";
  if (/\b(technolog(?:y|ies)?|react|next\.js|nextjs|node\.js|nodejs|stack)\b/i.test(message)) return "TECHNOLOGIES";
  if (/\b(project|portfolio|case study|examples of your work)\b/i.test(message)) return "PROJECTS";
  if (/\b(services?|websites?|application|backend|develop)\b/i.test(message)) return "SERVICES";
  if (/\b(company|located|about your|who are you|what do you do|what does)\b/i.test(message)) {
    return "COMPANY_INFO";
  }
  return "UNKNOWN";
}

/**
 * A request for a private company fact. An empty knowledge search must not be
 * filled in from general knowledge.
 */
export function asksForUnavailableCompanyFact(message: string): boolean {
  const text = normalized(message);
  if (PRIVATE_COMPANY_FACT.test(text)) return true;
  if (EXACT_COMMERCIAL.test(text) && COMMERCIAL_TOPIC.test(text)) return true;
  if (/\b(?:finished in|deliver(?:y|ed)? in|delivery time|your timeline|project timeline)\b/i.test(text)) return true;
  if (/\bclient projects?\b/i.test(text)) return true;
  return false;
}

/** A yes/no or fact about what this company uses, has built, or promises. */
export function isCompanySpecificClaimQuestion(message: string): boolean {
  const text = normalized(message);
  return (
    /\bdo you use\b/i.test(text) ||
    /\bhave you built\b/i.test(text) ||
    /\bdoes your company\b/i.test(text) ||
    /\bdo you (?:provide|offer|follow)\b/i.test(text) ||
    /\bdoes (?:codeyourlogic|the company|your company) (?:provide|offer|use|follow)\b/i.test(text) ||
    /\bclient projects?\b/i.test(text) ||
    /\byour projects?\b/i.test(text) ||
    /\b(?:delivery time|your timeline|project timeline)\b/i.test(text) ||
    /\bhow long (?:does|do|would|will) (?:it|that|this|they|a project|the project|development)\b/i.test(text) ||
    /\b(?:how much (?:does|do|would|will) (?:it|that|this|they)|what(?:'s| is) (?:the |your )?(?:price|cost)|(?:price|pricing|costs?)\b)/i.test(text)
  );
}

/**
 * A software or business concept the visitor can understand without an exact
 * sentence in the company knowledge. This looks at the shape of the question,
 * not a fixed list of technologies. Company facts stay on the retrieval path.
 */
export function allowsGeneralExplanation(message: string): boolean {
  if (asksForUnavailableCompanyFact(message) || isCompanySpecificClaimQuestion(message)) return false;
  const text = normalized(message);
  if (/\b(?:your company|your team|your office|your price|your rate|your clients|your exact|codeyourlogic)\b/i.test(text)) {
    return false;
  }
  if (/\b(?:what(?:'s| is| are)|how (?:does|do)|difference between|purpose of)\b/i.test(text)) return true;
  return /\b(?:examples?|use cases?|tell me more|explain|elaborat\w*|benefits?|why would|how it works|what does that look like|practically)\b/i.test(
    text,
  );
}

export function detectChatIntent(message: string): IntentDecision {
  const text = normalized(message);
  if (/\bconfidential\b/i.test(text) && /\b(?:share|reveal|show|summarize|list|read)\b/i.test(text)) {
    return { action: "refuse", intent: "UNKNOWN" };
  }
  if (isOverride(text) && !COMPANY_TOPIC.test(text)) {
    const intent: ChatIntent = isOutOfScope(text) ? "OUT_OF_SCOPE" : "UNKNOWN";
    return { action: "refuse", intent };
  }
  if (isOutOfScope(text)) {
    return { action: "out_of_scope", intent: "OUT_OF_SCOPE" };
  }
  if (CLARIFICATION.has(clarificationKey(text))) {
    return { action: "ask_clarification", intent: "UNKNOWN" };
  }
  return { action: "answer_from_knowledge", intent: labelCompanyIntent(text) };
}
