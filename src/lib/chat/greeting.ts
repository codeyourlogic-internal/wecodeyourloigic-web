import { hasSubstantiveRequest, normalizeContactText } from "@/lib/chat/direct-contact";
import { contactFollowUp } from "@/lib/chat/output";

export type ConversationalKind = "greeting" | "thanks" | "ack" | "farewell";

const GREETING =
  /^(?:hi+|hey+|hello|heya|hiya|yo|greetings|good (?:morning|afternoon|evening)|(?:hi|hello|hey) there|how are you|how are you doing|hows it going|how's it going)$/;

const THANKS = /^(?:thanks|thank you|thankyou|thanks a lot|thank you so much|thx)$/;

const ACK = /^(?:okay|ok|alright|all right)$/;

const FAREWELL = /^(?:bye+|goodbye|good bye|see you|see ya|cya)$/;

/** Drops the punctuation people add to a short hello, thanks, or goodbye. */
function conversationalText(message: string): string {
  return message
    .replace(/[!.,?;:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * A message that is only a greeting, thanks, an acknowledgement, or a goodbye.
 * "Hi, I need a CRM" is not one of these: the rest of the sentence is the question.
 */
export function conversationalKind(message: string): ConversationalKind | null {
  const text = conversationalText(message);
  if (!text || text.split(" ").length > 5) return null;
  if (GREETING.test(text)) return "greeting";
  if (THANKS.test(text)) return "thanks";
  if (ACK.test(text)) return "ack";
  if (FAREWELL.test(text)) return "farewell";
  return null;
}

/**
 * A short reply that does not name a service the visitor has not asked about.
 * The wording follows the phrase, so "Hi" and "Hello" are not the same sentence.
 */
export function conversationalReply(kind: ConversationalKind, message: string): string {
  const text = conversationalText(message);
  if (kind === "thanks") {
    return "You're welcome. Ask whenever you want to know about a service or a project.";
  }
  if (kind === "ack") {
    return "Sure. Ask me about a service or a project whenever you are ready.";
  }
  if (kind === "farewell") {
    return "Goodbye. Come back any time with a question about a project or our services.";
  }
  if (text.includes("morning")) return "Good morning! How can I help you today?";
  if (text.includes("afternoon")) return "Good afternoon! How can I help you today?";
  if (text.includes("evening")) return "Good evening! How can I help you today?";
  if (text.startsWith("hello")) {
    return "Hello! How can I help you? Feel free to ask about our services or your project requirements.";
  }
  if (text.startsWith("hey")) return "Hey! How can I help you today?";
  if (text.startsWith("how are you") || text.includes("going")) {
    return "I'm here and ready to help. Ask me about our services or your project requirements.";
  }
  return "Hi! Welcome to CodeYourLogic. How can I help you today?";
}

/**
 * The visitor is stuck, unsure, or asking us to choose, and the message does
 * not also ask for a service, a price, a timeline, or a phone number.
 * "I don't know, I need a CRM" is not this: the CRM question still has to be answered.
 */
const UNSURE =
  /\b(?:i (?:do not|dont) know|idk|no idea|no clue|not sure|unsure|uncertain|confused|i am lost|im lost|i am stuck|im stuck|help me (?:decide|choose|figure)|which (?:one|option) should i|what should i (?:choose|pick|do)|you (?:decide|choose)|whatever you (?:think|suggest|recommend)|i (?:cant|cannot) decide|guide me)\b/;

export function visitorIsUnsure(message: string): boolean {
  const text = normalizeContactText(message);
  if (!text || hasSubstantiveRequest(text)) return false;
  return UNSURE.test(text);
}

/** A short next step. It does not guess a service from the earlier conversation. */
export function unsureReply(): string {
  return `That's okay. Tell us a little about what you need. ${contactFollowUp()}`;
}
