export type ConversationalKind = "greeting" | "thanks" | "ack" | "farewell";

const GREETING =
  /^(?:hi+|hey+|hello|heya|hiya|yo|greetings|good (?:morning|afternoon|evening)|(?:hi|hello|hey) there)$/;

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
  return "Hi! Welcome to CodeYourLogic. How can I help you today?";
}
