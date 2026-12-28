import { hasSubstantiveRequest, normalizeContactText } from "@/lib/chat/direct-contact";
import type { ConversationTurn } from "@/lib/chat/conversation-context";

export type VisitorIntentKind =
  | "visitor_connect"
  | "company_contact"
  | "technical"
  | "service"
  | "conversational"
  | "other";

export type VisitorIntentDecision = {
  kind: VisitorIntentKind;
  substantive: boolean;
  uncertain: boolean;
  source: "rule" | "semantic" | "context";
};

export type IntentClassifier = (input: {
  message: string;
  history: readonly ConversationTurn[];
}) => Promise<VisitorIntentDecision | null>;

const COMPANY_DETAIL =
  /\b(?:your|company|companys|official) (?:e ?mail|phone|telephone|number|contact(?: details| info)?)\b|\b(?:what(?:s| is)|share|give me|tell me) (?:your |the |an? )?(?:official )?(?:e ?mail|phone|number|contact)\b|\bcontact details\b|\bcontact info\b|\bwho should i contact\b|\bofficial (?:e ?mail|phone|contact)\b/;

const HOW_TO_REACH =
  /\bhow (?:can|do|to) (?:i|we) (?:contact|reach|connect|enquire|inquire|get in touch|call|email)\b|\bhow to (?:connect|contact|reach|get in touch)\b|\b(?:best|right) way to (?:contact|reach|get in touch)\b|\bwhere (?:do|can|should) (?:i|we) (?:send|submit)\b|\bsend (?:you |us )?(?:an? )?(?:enquiry|inquiry)\b|\breach (?:the |your )?office\b/;

const TECHNICAL_SYSTEM =
  /\b(?:apis?|databases?|servers?|payments?|gateways?|react|next(?:\.?js)?|node(?:\.?js)?|mongodb|backends?|frontends?|flutter|aws|azure|apps?|applications?|websites?|services?|systems?)\b/i;

const PEOPLE =
  /\b(?:team|company|someone|somebody|sales|office|person|human|specialist|representative|people|staff|codeyourlogic)\b/;

const CADENCE =
  /\b(?:weekly|twice|thrice|frequenc\w*|progress|updates?|status reports?|times? a week|a week|every week|how often|how frequently|going on|how work is going|regular meetings?)\b/;

const INTEREST_ONLY =
  /\b(?:interested in|looking at|curious about|want to know about|tell me about)\b.{0,40}\b(?:services?|offerings?|work)\b/;

const SERVICE_HELP =
  /\b(?:build|develop|create|design|make|price|cost|timeline|crm|website|app|application|software)\b/;

const OUTSIDE_TOPIC =
  /\b(?:homework|weather|recipe|poem|movie|capital of|cricket|joke)\b/;

const GREETING = /^(?:hi|hello|hey|thanks|thank you|ok|okay|bye|tell me more)$/;

type IntentSignals = {
  text: string;
  words: number;
  substantive: boolean;
  people: boolean;
  software: boolean;
  publishedDetails: boolean;
  howToReach: boolean;
  visitorRecipient: boolean;
  engagement: boolean;
  desire: boolean;
  interestOnly: boolean;
  arrangeTalk: boolean;
  callback: boolean;
  shortConnect: boolean;
  technical: boolean;
  cadence: boolean;
  asksTeamHelp: boolean;
  outsideTopic: boolean;
};

/**
 * Local meaning-based classification. This is not a list of visitor sentences.
 * It looks at who the visitor wants to reach, whether they asked for published
 * company details, and whether "connect" refers to software integration.
 */
export function classifyVisitorIntentLocal(
  message: string,
  history: readonly ConversationTurn[] = [],
): VisitorIntentDecision {
  const signals = readSignals(message, history);
  if (!signals.text) {
    return { kind: "other", substantive: false, uncertain: false, source: "rule" };
  }
  if (signals.cadence) {
    return decision(signals.substantive ? "service" : "other", signals, false, "rule");
  }
  if (signals.technical) {
    return decision("technical", { ...signals, substantive: true }, false, history.length ? "context" : "rule");
  }
  if ((signals.publishedDetails || signals.howToReach) && !signals.visitorRecipient) {
    return decision("company_contact", signals, false, "rule");
  }
  if (signals.interestOnly && !signals.visitorRecipient && !signals.arrangeTalk && !signals.desire) {
    return decision("service", { ...signals, substantive: true }, false, "rule");
  }
  if (/^(?:i am |im )?interested$/.test(signals.text)) {
    return decision("service", { ...signals, substantive: true }, false, "rule");
  }
  if (signals.outsideTopic) {
    return decision("other", signals, false, "rule");
  }
  if (wantsHumanEngagement(signals, history)) {
    return decision(
      "visitor_connect",
      signals,
      false,
      history.length > 0 && signals.words <= 4 ? "context" : "rule",
    );
  }
  const questionLike = /^(?:how|what|why|when|where|who|do you|does|is|are)\b/.test(signals.text);
  const uncertain =
    !signals.substantive &&
    !questionLike &&
    !GREETING.test(signals.text) &&
    ((signals.words <= 8 && (signals.engagement || signals.desire || signals.words <= 6)) ||
      (signals.engagement && signals.words <= 16));
  return decision(signals.substantive ? "service" : "other", signals, uncertain, "rule");
}

export function visitorWantsTeamContact(message: string, history: readonly ConversationTurn[] = []): boolean {
  return classifyVisitorIntentLocal(message, history).kind === "visitor_connect";
}

export async function classifyVisitorIntent(
  message: string,
  history: readonly ConversationTurn[],
  classify?: IntentClassifier,
): Promise<VisitorIntentDecision> {
  const local = classifyVisitorIntentLocal(message, history);
  if (!local.uncertain || !classify) return local;
  try {
    const semantic = await classify({ message, history });
    if (!semantic) return local;
    return reconcileSemantic(local, semantic, message, history);
  } catch {
    return local;
  }
}

export const INTENT_SYSTEM = [
  "Classify one website-chat message for a software company.",
  "Return one JSON object and nothing else.",
  'Use {"kind":"visitor_connect","substantive":false} when the visitor wants to talk with the team, be contacted, arrange a call, discuss requirements with a person, or get in touch.',
  'Use {"kind":"company_contact","substantive":false} when the visitor asks for the company email, phone number, or how to reach the company.',
  'Use {"kind":"technical","substantive":true} when connect or contact means joining software systems, APIs, databases, or payment gateways.',
  'Use {"kind":"service","substantive":true} for a company, service, price, timeline, or technology question that does not ask a person to follow up.',
  'Use {"kind":"other","substantive":false} for greetings, unrelated questions, homework, or a statement of interest that does not ask to engage.',
  "Set substantive to true when the same message also asks about a service, price, timeline, or technical topic.",
  "Use the recent conversation. A short follow-up such as connect after a service discussion is visitor_connect, unless that discussion was about integrating systems.",
  "Do not treat a request for published company details as visitor_connect.",
  "Do not answer the visitor.",
].join(" ");

export function intentUser(message: string, history: readonly ConversationTurn[]): string {
  const lines = history.map((turn) =>
    turn.role === "visitor" ? `Visitor: ${turn.text}` : `Assistant: ${turn.text}`,
  );
  return ["Recent conversation:", ...(lines.length ? lines : ["(none)"]), "", "New visitor message:", message].join("\n");
}

export function parseIntentDecision(raw: string): VisitorIntentDecision | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !("kind" in parsed) || typeof parsed.kind !== "string") return null;
  const kind = parsed.kind;
  if (
    kind !== "visitor_connect" &&
    kind !== "company_contact" &&
    kind !== "technical" &&
    kind !== "service" &&
    kind !== "conversational" &&
    kind !== "other"
  ) {
    return null;
  }
  const substantive = "substantive" in parsed && parsed.substantive === true;
  return { kind, substantive, uncertain: false, source: "semantic" };
}

function decision(
  kind: VisitorIntentKind,
  signals: IntentSignals,
  uncertain: boolean,
  source: VisitorIntentDecision["source"],
): VisitorIntentDecision {
  return { kind, substantive: signals.substantive, uncertain, source };
}

function readSignals(message: string, history: readonly ConversationTurn[]): IntentSignals {
  const text = normalizeContactText(message);
  const words = text ? text.split(" ").length : 0;
  const substantive = Boolean(text) && hasSubstantiveRequest(text);
  return {
    text,
    words,
    substantive,
    people: PEOPLE.test(text),
    software: TECHNICAL_SYSTEM.test(text),
    publishedDetails: COMPANY_DETAIL.test(text) || /^(?:your |the )?(?:e ?mail|phone|telephone|number|contact)$/.test(text),
    howToReach: HOW_TO_REACH.test(text),
    visitorRecipient:
      /\b(?:contact|call|email|reach|phone|ring|ping) (?:me|us)\b/.test(text) ||
      /\b(?:get back to|follow up with) (?:me|us)\b/.test(text),
    engagement: /\b(?:connect|contact|call|callback|talk|speak|discuss|meet|reach|touch|guide|consult|conversation)\b/.test(
      text,
    ),
    desire: /\b(?:i|we|please|can we|could we|lets|let us|would like|want|need|wish)\b/.test(text),
    interestOnly: INTEREST_ONLY.test(text),
    arrangeTalk:
      /\b(?:arrange|schedule|book|set up) (?:a |some )?(?:call|meeting|discussion|consultation|conversation)\b/.test(text) ||
      /\b(?:hop on|jump on) (?:a )?(?:quick )?(?:call|meeting)\b/.test(text),
    callback: /\b(?:callback|call back)\b/.test(text),
    shortConnect:
      /^(?:ok |okay |yes |please |lets |let us |can we |could we |i want to |i would like to )?connect(?: me| us| now)?(?: then)?$/.test(
        text,
      ),
    technical: isTechnicalIntegration(text, history),
    cadence: CADENCE.test(text),
    asksTeamHelp:
      /\b(?:can|could) (?:your team|someone|somebody|a person) (?:help|assist|guide|call|contact|discuss)\b/.test(text) ||
      /\b(?:help|assist|guide) me with (?:this|that|it|starting)\b/.test(text),
    outsideTopic: OUTSIDE_TOPIC.test(text),
  };
}

function isTechnicalIntegration(text: string, history: readonly ConversationTurn[]): boolean {
  if (!/\b(?:connect|integrat\w*|hook)\b/.test(text)) return false;
  if (PEOPLE.test(text) && !TECHNICAL_SYSTEM.test(text)) return false;
  if (TECHNICAL_SYSTEM.test(text)) return true;
  if (text.split(" ").length <= 3 && historyLooksTechnical(history)) return true;
  return false;
}

function historyLooksTechnical(history: readonly ConversationTurn[]): boolean {
  // Use the visitor's own recent questions. An assistant sentence such as
  // "integrates well" must not turn a later "connect" into a software question.
  const recentVisitor = history
    .filter((turn) => turn.role === "visitor")
    .slice(-3)
    .map((turn) => turn.text)
    .join(" ");
  return TECHNICAL_SYSTEM.test(recentVisitor) && /\b(?:connect|integrat\w*|api|gateway|database)\b/i.test(recentVisitor);
}

function historyLooksLikeServiceTalk(history: readonly ConversationTurn[]): boolean {
  if (history.length === 0 || historyLooksTechnical(history)) return false;
  const recent = history.slice(-4).map((turn) => turn.text).join(" ");
  return /\b(?:crm|website|app|service|project|software|company|team)\b/i.test(recent);
}

function wantsHumanEngagement(signals: IntentSignals, history: readonly ConversationTurn[]): boolean {
  if (signals.shortConnect) return !historyLooksTechnical(history);
  if (signals.callback || signals.visitorRecipient || signals.arrangeTalk) return true;
  if (/\b(?:get in touch|reach out)\b/.test(signals.text)) return true;
  if (/\b(?:interested in working with|work with your (?:company|team)|move forward|move ahead|take this forward|partner with)\b/.test(signals.text)) {
    return true;
  }
  if (/\b(?:ready to proceed|what(?:s| is) next with your team)\b/.test(signals.text)) return true;
  if (/\b(?:help from a human|real person|put(?:ting)? me in touch)\b/.test(signals.text)) return true;
  if (/\b(?:talk|speak|discuss) (?:to|with) (?:someone|somebody|the team|your team|a person|your people)\b/.test(signals.text)) {
    return true;
  }
  if (/\b(?:discuss|talk about|talk through) (?:my |our |the )?(?:requirements?|project|needs|next steps?)\b/.test(signals.text)) {
    return true;
  }
  if (/\b(?:would like|want|need|wish|hope) to discuss\b/.test(signals.text)) return true;
  if (/\bproject\b.{0,48}\bdiscuss\b|\bdiscuss\b.{0,48}\bproject\b/.test(signals.text)) return true;
  if (/\b(?:set up|setup) time to (?:talk|speak|discuss)\b/.test(signals.text)) return true;
  if (/\b(?:someone|somebody|a person|a human) (?:to )?(?:contact|call|reach|guide|help|talk|speak|follow up)\b/.test(signals.text)) {
    return true;
  }
  if (signals.asksTeamHelp && !SERVICE_HELP.test(signals.text)) return true;
  if (/\b(?:human|specialist|person) to (?:follow up|help|guide|call|contact)\b/.test(signals.text)) return true;
  if (/\b(?:walk me through|guide me)\b/.test(signals.text) && (signals.people || signals.desire)) return true;
  if (
    signals.desire &&
    signals.engagement &&
    (signals.people || signals.visitorRecipient) &&
    !signals.software
  ) {
    return true;
  }
  if (
    historyLooksLikeServiceTalk(history) &&
    signals.words <= 4 &&
    /^(?:connect|lets talk|talk|call me|contact me|yes connect|please connect)$/.test(signals.text)
  ) {
    return true;
  }
  return false;
}

function reconcileSemantic(
  local: VisitorIntentDecision,
  semantic: VisitorIntentDecision,
  message: string,
  history: readonly ConversationTurn[],
): VisitorIntentDecision {
  const signals = readSignals(message, history);
  if (signals.technical || (signals.software && !signals.people && !signals.visitorRecipient && semantic.kind === "visitor_connect")) {
    return {
      kind: signals.technical ? "technical" : "service",
      substantive: true,
      uncertain: false,
      source: "semantic",
    };
  }
  if (
    historyLooksTechnical(history) &&
    !signals.people &&
    !signals.visitorRecipient &&
    !signals.shortConnect &&
    semantic.kind === "visitor_connect"
  ) {
    return { kind: "technical", substantive: true, uncertain: false, source: "semantic" };
  }
  if ((signals.publishedDetails || signals.howToReach) && !signals.visitorRecipient) {
    return { kind: "company_contact", substantive: signals.substantive, uncertain: false, source: "semantic" };
  }
  if (
    /\b(?:best way to contact|official (?:e ?mail|contact)|send (?:an? )?(?:enquiry|inquiry)|reach (?:the |your )?office)\b/.test(
      signals.text,
    ) &&
    !signals.visitorRecipient
  ) {
    return { kind: "company_contact", substantive: signals.substantive, uncertain: false, source: "semantic" };
  }
  if (signals.outsideTopic || (signals.interestOnly && semantic.kind === "visitor_connect" && !signals.visitorRecipient)) {
    return { kind: signals.interestOnly ? "service" : "other", substantive: signals.substantive, uncertain: false, source: "semantic" };
  }
  if (/^(?:i am |im )?interested$/.test(signals.text) && semantic.kind === "visitor_connect" && !signals.visitorRecipient) {
    return { kind: "service", substantive: true, uncertain: false, source: "semantic" };
  }
  return {
    ...semantic,
    substantive: semantic.substantive || local.substantive || signals.substantive,
    uncertain: false,
    source: "semantic",
  };
}
