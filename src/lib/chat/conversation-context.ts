import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import type { ChatOpenAI } from "@langchain/openai";
import { contactFollowUp } from "@/lib/chat/output";

export type ConversationTurn = {
  role: "visitor" | "assistant";
  text: string;
};

export type ContextDecision =
  | { action: "retrieve"; query: string }
  | { action: "clarify" }
  | { action: "standalone" };

/** Recent messages passed to the answer model and, when needed, the contextualizer. */
export const HISTORY_MESSAGE_LIMIT = 8;

/** Character budget for that window. Older turns are dropped first. */
export const HISTORY_CHAR_LIMIT = 1800;

const QUERY_LIMIT = 500;

/**
 * Extra model call.
 * It runs only when the visitor message depends on earlier turns in this session
 * (a short follow-up, a pronoun, or a clarification phrase) and the caller supplies
 * `contextualize`. Self-contained questions, new topics, direct contact questions,
 * and the first message of a session do not call it.
 * A bare "what about that?" with two open subjects is clarified locally and does
 * not call the model or Pinecone.
 * The call reuses the existing chat model. The prompt is a few hundred tokens and
 * asks for a short JSON search query, not an answer. Added latency is one chat
 * round trip, only on those follow-ups. If the call fails, a local rewrite is used.
 */
export const CONTEXT_SYSTEM = [
  "You prepare a search query for a company knowledge base.",
  "Return one JSON object and nothing else.",
  'Use {"action":"retrieve","query":"..."} when the new message depends on the conversation. The query must stand alone and name the latest subject it refers to.',
  "A request for an example, a use case, benefits, maintenance, or a more practical explanation refers to that latest subject, even when the subject includes several offerings.",
  'Use {"action":"standalone"} when the new message is already complete, names a new concept such as what something is or how a named process works, or changes the subject.',
  'Use {"action":"clarify"} only for a pronoun such as that or this when two different subjects are still equally possible.',
  "Do not answer the visitor. Do not add facts that are not already in the conversation.",
].join(" ");

const DANGLING = /\b(that|this|it|those|them|these)\b/i;

const BARE_REFERENCE = /^(?:what about (?:that|this)|explain that|and that)$/i;

/**
 * A short request to continue, illustrate, or examine the latest subject.
 * A message that names its own subject is not forced into this path.
 */
const CONTINUATION =
  /\b(more|examples?|use cases?|elaborat\w*|explain|details?|continue|expand|further|practically|in detail|look like|benefits?|advantages?|purpose|features?|modules?|maintenance|security|customi[sz]\w*|options?|limitations?|components?|technolog\w*|help)\b/i;

const SHORT_FOLLOW_UP = /^(?:yes|no|okay|ok|sure|why|how|continue|more|both|another|another one)[.?!]*$/i;

export function selectConversationHistory(
  messages: ReadonlyArray<{ role: string; text: string }>,
  currentMessage: string,
): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  for (const message of messages) {
    if (message.role !== "visitor" && message.role !== "assistant") continue;
    const text = message.text.trim();
    if (!text) continue;
    turns.push({ role: message.role, text });
  }
  const current = currentMessage.trim();
  const last = turns[turns.length - 1];
  if (last && last.role === "visitor" && last.text === current) turns.pop();

  const recent = turns.slice(-HISTORY_MESSAGE_LIMIT);
  let used = recent.reduce((sum, turn) => sum + turn.text.length, 0);
  while (recent.length > 1 && used > HISTORY_CHAR_LIMIT) {
    const removed = recent.shift();
    used -= removed?.text.length ?? 0;
  }
  if (recent.length === 1 && recent[0].text.length > HISTORY_CHAR_LIMIT) {
    recent[0] = { role: recent[0].role, text: recent[0].text.slice(0, HISTORY_CHAR_LIMIT) };
  }
  return recent;
}

/** A follow-up that cannot be answered confidently when prior turns failed to load. */
export function messageNeedsUnavailableHistoryFallback(message: string): boolean {
  const text = message.trim();
  if (!text) return false;
  if (introducesNamedConcept(text)) return false;
  const words = text.split(/\s+/).length;
  if (SHORT_FOLLOW_UP.test(text.replace(/[.?!]+$/g, ""))) return true;
  if (DANGLING.test(text)) return true;
  if (CONTINUATION.test(text) && words <= 14 && !hasOwnSubject(text)) return true;
  if (/^(which|what|how|can|could|please|show|give|tell)\b/i.test(text) && words <= 10 && !hasOwnSubject(text)) {
    return true;
  }
  if (words <= 4 && /^(?:connect|callback|call me|contact me|reach out)[.?!]*$/i.test(text)) return true;
  return false;
}

export function messageNeedsPriorContext(message: string, history: readonly ConversationTurn[]): boolean {
  if (history.length === 0) return false;
  const text = message.trim();
  if (introducesNamedConcept(text)) return false;
  const words = text.split(/\s+/).length;
  if (SHORT_FOLLOW_UP.test(text.replace(/[.?!]+$/g, ""))) return true;
  if (DANGLING.test(text)) return true;
  if (CONTINUATION.test(text) && words <= 14 && !hasOwnSubject(text)) return true;
  if (/^(which|what|how|can|could|please|show|give|tell)\b/i.test(text) && words <= 10 && !hasOwnSubject(text)) return true;
  return false;
}

export function isAmbiguousFollowUp(message: string, history: readonly ConversationTurn[]): boolean {
  const text = message.replace(/\s+/g, " ").trim().replace(/[.?!]+$/g, "").toLowerCase();
  if (/\b(examples?|use cases?)\b/i.test(text)) return false;
  const previousAssistant = [...history].reverse().find((turn) => turn.role === "assistant");
  const openTopics = previousAssistant ? topicLabels(previousAssistant.text) : [];
  const comparesOpenTopics =
    /\b(?:both|compare|the other one|which one|previous option)\b/.test(text) && !hasOwnSubject(text);
  if (comparesOpenTopics && openTopics.length >= 2) return true;
  const pronounFollowUp =
    BARE_REFERENCE.test(text) ||
    (/\b(that|this)\b/.test(text) && !hasOwnSubject(text) && text.split(/\s+/).length <= 8);
  if (!pronounFollowUp) return false;
  return openTopics.length >= 2;
}

export function localContextDecision(message: string, history: readonly ConversationTurn[]): ContextDecision {
  if (history.length === 0) return { action: "standalone" };
  if (isAmbiguousFollowUp(message, history)) return { action: "clarify" };
  if (!messageNeedsPriorContext(message, history)) return { action: "standalone" };
  return { action: "retrieve", query: retrievalQuery(message, lastSubject(history)) };
}

export function unavailableFollowUp(message: string, history: readonly ConversationTurn[]): string {
  const topic = history.length > 0 ? lastSubject(history) : "that request";
  const attribute = attributeName(message);
  const subject = attribute ? `${attribute} for ${topic}` : topic;
  return `I don't have ${subject} in the company knowledge I can use. ${contactFollowUp()}`;
}

export function contextUser(input: { message: string; history: readonly ConversationTurn[] }): string {
  const lines = input.history.map((turn) =>
    turn.role === "visitor" ? `Visitor: ${turn.text}` : `Assistant (not a verified fact): ${turn.text}`,
  );
  return ["Recent conversation:", ...lines, "", "New visitor message:", input.message].join("\n");
}

export function parseContextDecision(raw: string): ContextDecision | null {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const action = "action" in parsed ? parsed.action : undefined;
  if (action === "clarify" || action === "standalone") return { action };
  if (action !== "retrieve" || !("query" in parsed) || typeof parsed.query !== "string") return null;
  const query = parsed.query.replace(/\s+/g, " ").trim().slice(0, QUERY_LIMIT);
  if (!query) return null;
  return { action: "retrieve", query };
}

export async function contextualizeFollowUp(
  model: ChatOpenAI,
  input: { message: string; history: readonly ConversationTurn[] },
): Promise<ContextDecision> {
  const response = await model.invoke([
    new SystemMessage({ content: CONTEXT_SYSTEM }),
    new HumanMessage({ content: contextUser(input) }),
  ]);
  const decision = parseContextDecision(textFromModel(response));
  if (!decision) throw new Error("Context decision was unusable.");
  return decision;
}

function hasOwnSubject(text: string): boolean {
  return /\b(mobile|websites?|web|crm|e-?commerce|ecommerce|services?|company|team|industr\w*)\b/i.test(text);
}

/**
 * A question that names its own subject, such as "What is Flutter?" or
 * "How does payment integration work?". Generic follow-ups such as
 * "What are the benefits?" stay attached to the previous subject.
 */
function introducesNamedConcept(text: string): boolean {
  if (/\b(?:it|that|this|those|them|these)\b/i.test(text)) return false;
  if (/\b(?:difference between|how (?:does|do))\b/i.test(text)) return true;
  const named = text.match(/\bwhat(?:'s| is| are)\s+(.+?)\s*\??$/i);
  if (!named) return false;
  const subject = named[1].replace(/\b(?:an|a|the|its|your)\b/gi, " ").replace(/\s+/g, " ").trim();
  if (!subject || /^(?:it|that|this|they|them|those|these)$/i.test(subject)) return false;
  return !/^(?:benefits?|features?|modules?|technolog\w*|pric\w*|costs?|examples?|maintenance|differences?)$/i.test(
    subject,
  );
}

function namedConcept(text: string): string | null {
  const match = text.match(/\b(?:what(?:'s| is| are)|how (?:does|do))\s+(.+?)(?:\s+work)?\s*\??$/i);
  if (!match) return null;
  const subject = match[1].replace(/\b(?:an|a|the|its|your)\b/gi, " ").replace(/\s+/g, " ").trim();
  if (!subject || /^(?:it|that|this|they|them|benefits?|features?|modules?)$/i.test(subject)) return null;
  return subject;
}

function topicLabels(text: string): string[] {
  const labels: string[] = [];
  if (/\bmobile\b/i.test(text)) labels.push("mobile");
  if (/\b(website|websites|web)\b/i.test(text)) labels.push("web");
  if (/\bcrm\b/i.test(text)) labels.push("crm");
  if (/\be-?commerce\b/i.test(text)) labels.push("ecommerce");
  return labels;
}

function topicPhrase(text: string): string {
  if (/\be-?commerce\b/i.test(text)) return "an e-commerce website";
  if (/\bcrm\b/i.test(text)) return "a CRM system";
  if (/\bmobile\b/i.test(text)) return "mobile application development";
  if (/\b(website|websites|web)\b/i.test(text)) return "web development";
  if (/\bindustr/i.test(text)) return "the industries CodeYourLogic works with";
  if (/\bservices?\b/i.test(text)) return "the services offered by CodeYourLogic";
  const named = namedConcept(text);
  if (named) return named;
  const cleaned = text.replace(/[.?!]+$/g, "").trim();
  return cleaned.length > 160 ? cleaned.slice(0, 160) : cleaned;
}

function lastSubject(history: readonly ConversationTurn[]): string {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const turn = history[index];
    if (turn.role !== "visitor") continue;
    const earlier = history.slice(0, index);
    if (earlier.length > 0 && messageNeedsPriorContext(turn.text, earlier)) continue;
    return topicPhrase(turn.text);
  }
  return "the previous question";
}

export function priorConversationTopic(history: readonly ConversationTurn[]): string | null {
  if (history.length === 0) return null;
  const topic = lastSubject(history);
  if (!/\b(?:crm|erp|website|web|mobile|e-?commerce|service|app)\b/i.test(topic)) return null;
  return topic;
}

function retrievalQuery(message: string, topic: string): string {
  const text = message.trim();
  let query: string;
  if (/\b(?:how long|how much time|how soon|timeline|duration|time will it take|will it take)\b/i.test(text)) {
    query = `Timeline and duration for ${topic}`;
  } else if (/\b(?:prices?|pricing|costs?|how much)\b/i.test(text)) query = `Pricing for ${topic}`;
  else if (/\btechnolog/i.test(text)) query = `Technologies used for ${topic}`;
  else if (/\bmodules?\b/i.test(text)) query = `Modules and features available for ${topic}`;
  else if (/\bfeatures?\b/i.test(text)) query = `Features available for ${topic}`;
  else if (/\b(examples?|use cases?)\b/i.test(text)) query = `An example of ${topic}`;
  else if (/\bbenefits?\b/i.test(text)) query = `Benefits of ${topic}`;
  else if (/\bmaintenance\b/i.test(text)) query = `Maintenance for ${topic}`;
  else if (/\bwhy\b/i.test(text)) query = `Why a business would need ${topic}`;
  else if (/\bhelp\b/i.test(text)) query = `How ${topic} helps`;
  else if (/\bhow (?:does|do)\b/i.test(text)) query = `How ${topic} works`;
  else if (/\b(more|explain|detail|elaborat\w*|practically|in detail|look like)\b/i.test(text)) {
    query = `More detail about ${topic}`;
  }
  else query = `${text.replace(/[?]+$/g, "").trim()} about ${topic}`;
  return query.replace(/\s+/g, " ").trim().slice(0, QUERY_LIMIT);
}

function attributeName(message: string): string | null {
  if (/\b(?:how long|how much time|how soon|timeline|duration|time will it take|will it take)\b/i.test(message)) {
    return "a confirmed duration";
  }
  if (/\b(?:prices?|pricing|costs?|how much)\b/i.test(message)) return "pricing";
  if (/\btechnolog/i.test(message)) return "technology";
  if (/\bmodules?\b/i.test(message)) return "module";
  if (/\bfeatures?\b/i.test(message)) return "feature";
  return null;
}

function textFromModel(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object" || !("content" in raw)) return "";
  const content = raw.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
      return "";
    })
    .join("");
}
