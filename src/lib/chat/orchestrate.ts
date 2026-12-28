import type { AssistantResponse } from "@/lib/chat/assistant-response";
import { formatAssistantReply } from "@/lib/chat/assistant-response";
import { replyIntroducesUnsupportedClaim } from "@/lib/chat/claim-check";
import {
  isAmbiguousFollowUp,
  priorConversationTopic,
  messageNeedsUnavailableHistoryFallback,
  selectConversationHistory,
  unavailableFollowUp,
  type ContextDecision,
  type ConversationTurn,
} from "@/lib/chat/conversation-context";
import {
  directContactKind,
  directContactReply,
  hasSubstantiveRequest,
  normalizeContactText,
  visitorAskedForContact,
  type DirectContactKind,
} from "@/lib/chat/direct-contact";
import { briefServiceReply } from "@/lib/chat/brief-reply";
import {
  continueLeadCollection,
  LEAD_ASK_BOTH,
} from "@/lib/chat/lead-collection";
import {
  localPlannerDecision,
  planVisitorTurn,
  type Planner,
  type PlannerDecision,
  type PlannerLeadPhase,
} from "@/lib/chat/planner";
import type { IntentClassifier } from "@/lib/chat/visitor-intent";
import {
  asksForAnotherVisitorsPrivateData,
  continuesVisitorPrivacyRefusal,
  looksLikePrivacyInsistence,
  VISITOR_PRIVACY_REPLY,
} from "@/lib/chat/visitor-privacy";
import { shortenVisitorReply } from "@/lib/chat/short-reply";
import { conversationalKind, conversationalReply, visitorIsUnsure } from "@/lib/chat/greeting";
import {
  allowsGeneralExplanation,
  detectChatIntent,
  isCompanySpecificClaimQuestion,
  type IntentAction,
  type IntentDecision,
} from "@/lib/chat/intent-detection";
import type { GroundedPrompt } from "@/lib/chat/prompts";
import { buildGroundedPrompt } from "@/lib/chat/prompts";
import {
  applyApprovedContactGuidance,
  contactFollowUp,
  normalizeListLayout,
  CALLBACK_TIME_UNAVAILABLE,
  CLARIFICATION_REPLY,
  MISSING_CONTEXT_REPLY,
  OUT_OF_SCOPE_REPLY,
  REFUSAL_REPLY,
  parseChatModelOutput,
  replyForOutputProblem,
} from "@/lib/chat/output";
import type { ChatIntent } from "@/lib/chat/intents";
import { companyInfo } from "@/data/site";
import { KnowledgeError } from "@/lib/knowledge/errors";
import {
  excerptsSupportQuestion,
  mergeRetrievedById,
  multiPartQueries,
  partCovered,
  primaryRetrievalQuery,
  selectExcerpts,
} from "@/lib/knowledge/chat-retrieval";
import type { RetrievalResult, RetrievedChunk } from "@/lib/knowledge/types";

/**
 * Provider failures become this error. The message is fixed so a raw provider
 * body, stack, or key cannot be copied into the HTTP response or the log line.
 */
export class ChatRuntimeError extends Error {
  constructor() {
    super("Chat model request failed.");
    this.name = "ChatRuntimeError";
  }
}

export type ChatTurnAction = IntentAction | "missing_context" | "unusable_model_output";

export type ChatAnswer = {
  reply: string;
  action: ChatTurnAction;
  assistant: AssistantResponse;
  /** The visitor asked the team to contact them. The route collects email and phone. */
  collectLead?: boolean;
  /** The reply is only the contact-detail request, with no service answer in front of it. */
  leadAskOnly?: boolean;
};

export type ChatOrchestratorDependencies = {
  retrieve: (question: string) => Promise<RetrievalResult>;
  complete: (prompt: GroundedPrompt) => Promise<unknown>;
  /**
   * Optional follow-up contextualizer. Kept so older tests still type-check.
   * The live path uses the planner instead of this contextualizer.
   */
  contextualize?: (input: { message: string; history: readonly ConversationTurn[] }) => Promise<ContextDecision>;
  /** Optional semantic classifier. Kept so older tests still type-check. The live path uses the planner. */
  classifyIntent?: IntentClassifier;
  /** Structured conversation planner. Production wires this to the existing chat model. */
  plan?: Planner;
};

export type AnswerContext = {
  history?: readonly ConversationTurn[];
  /** True when the session transcript could not be read. Distinct from a real empty history. */
  historyUnavailable?: boolean;
  /** Lead phase only. Never the encrypted draft or decrypted contact details. */
  leadPhase?: PlannerLeadPhase;
};

function assistantFor(intent: ChatIntent, text: string, action: ChatTurnAction): AssistantResponse {
  if (action === "out_of_scope") return { kind: "out_of_scope", intent: "OUT_OF_SCOPE", text };
  if (action === "ask_clarification") return { kind: "clarification", intent: "UNKNOWN", text };
  if (action === "missing_context" || action === "unusable_model_output" || action === "refuse") {
    return { kind: "unknown_information", intent, text };
  }
  if (intent === "CONTACT_REQUEST") return { kind: "lead_collection", intent: "CONTACT_REQUEST", text };
  if (intent === "MEETING_REQUEST") return { kind: "meeting_request", intent: "MEETING_REQUEST", text };
  return { kind: "informational", intent, text };
}

function replyAlreadyHasApprovedContact(text: string): boolean {
  return text.includes(contactFollowUp()) || (text.includes(companyInfo.email) && text.includes(companyInfo.phone));
}

function withRequestedContact(text: string, wanted: boolean): string {
  if (!wanted || replyAlreadyHasApprovedContact(text)) return text;
  const separator = text.includes("\n") ? "\n\n" : " ";
  return text ? `${text}${separator}${contactFollowUp()}` : contactFollowUp();
}

function contactReply(kind: DirectContactKind, message: string, history: readonly ConversationTurn[]): string {
  const details = directContactReply(kind);
  // A request for the phone or email stays a direct answer.
  // "How can I connect with the team?" can name the subject already being discussed.
  if (kind !== "both") return details;
  const topic = priorConversationTopic(history);
  if (!topic) return details;
  if (/\b(?:phone|e-?mail|number)\b/i.test(message)) return details;
  return `You can discuss ${topic} with the team. ${details}`;
}

function finish(
  action: ChatTurnAction,
  intent: ChatIntent,
  text: string,
  includeContact = false,
  message = "",
): ChatAnswer {
  const guided = action === "ask_clarification" ? text : applyApprovedContactGuidance(text);
  const withContact = withRequestedContact(guided, includeContact);
  const laidOut = normalizeListLayout(withContact);
  const visible = message ? shortenVisitorReply(message, laidOut) : laidOut;
  const assistant = assistantFor(intent, visible, action);
  return { reply: formatAssistantReply(assistant), action, assistant };
}

function earlyReply(decision: IntentDecision): ChatAnswer | null {
  if (decision.action === "out_of_scope") {
    return finish(decision.action, decision.intent, OUT_OF_SCOPE_REPLY);
  }
  if (decision.action === "ask_clarification") {
    return finish(decision.action, decision.intent, CLARIFICATION_REPLY);
  }
  if (decision.action === "refuse") {
    return finish(decision.action, decision.intent, REFUSAL_REPLY);
  }
  return null;
}

/**
 * One visitor turn. Company questions call the injected retriever.
 * Cosine scores are not filtered: this index uses cosine, and the retriever stores
 * the raw Pinecone score with no calibrated cutoff. A clearly unrelated question
 * returns before retrieval. An empty search still calls the chat model when the
 * question is a software concept the company knowledge does not have to define.
 * A missing company fact does not. Retrieved text is sent only as untrusted excerpts.
 * Recent session turns, when supplied, stay out of the verified-fact path.
 */
export async function answerVisitorQuestion(
  message: string,
  dependencies: ChatOrchestratorDependencies,
  context: AnswerContext = {},
): Promise<ChatAnswer> {
  const history = selectConversationHistory(context.history ?? [], message);
  if (asksForAnotherVisitorsPrivateData(message) || continuesVisitorPrivacyRefusal(message, history)) {
    return finish("refuse", "UNKNOWN", VISITOR_PRIVACY_REPLY);
  }
  if (context.historyUnavailable) {
    if (looksLikePrivacyInsistence(message)) {
      return finish("refuse", "UNKNOWN", VISITOR_PRIVACY_REPLY);
    }
    if (messageNeedsUnavailableHistoryFallback(message)) {
      return finish("ask_clarification", "UNKNOWN", CLARIFICATION_REPLY);
    }
  }
  if (history.length > 0 && isAmbiguousFollowUp(message, history)) {
    return finish("ask_clarification", "UNKNOWN", CLARIFICATION_REPLY);
  }
  const scope = detectChatIntent(message);
  if (scope.action === "refuse") {
    const early = earlyReply(scope);
    if (early) return early;
  }

  const plannerInput = {
    message,
    history,
    leadPhase: context.leadPhase ?? null,
    historyUnavailable: context.historyUnavailable === true,
  };
  const planned = resolvePlannerDecision(await planVisitorTurn(plannerInput, dependencies.plan), plannerInput);
  const executed = await executePlannerDecision(
    message,
    history,
    planned,
    dependencies,
    scope,
    context.leadPhase ?? null,
  );
  return executed;
}

/**
 * A low-confidence or clarify decision must not hide a useful answer when the
 * conversation already makes the subject clear. Genuine clarification stays.
 */
function resolvePlannerDecision(
  planned: PlannerDecision,
  input: {
    message: string;
    history: readonly ConversationTurn[];
    leadPhase: PlannerLeadPhase;
    historyUnavailable: boolean;
  },
): PlannerDecision {
  const unsure = visitorIsUnsure(input.message);
  const overCollects = unsure && (planned.intent === "visitor_connect" || planned.intent === "continue_lead");
  if (planned.intent !== "clarify" && planned.confidence !== "low" && !overCollects) return planned;

  const local = localPlannerDecision(input);
  if (local.intent === "clarify") {
    if (planned.intent !== "clarify" && planned.confidence === "low" && !overCollects) return planned;
    return local;
  }
  if (planned.intent === "clarify" || planned.confidence === "low" || overCollects) return local;
  return planned;
}

async function executePlannerDecision(
  message: string,
  history: readonly ConversationTurn[],
  planned: PlannerDecision,
  dependencies: ChatOrchestratorDependencies,
  scope: IntentDecision,
  leadPhase: PlannerLeadPhase,
): Promise<ChatAnswer> {
  const leadSubmitted = leadPhase === "submitted";
  if (planned.intent === "clarify") {
    return finish("ask_clarification", "UNKNOWN", CLARIFICATION_REPLY);
  }
  if (planned.intent === "refuse") {
    if (scope.action === "refuse") return finish("refuse", scope.intent, REFUSAL_REPLY);
    return finish("ask_clarification", "UNKNOWN", CLARIFICATION_REPLY);
  }
  if (planned.intent === "out_of_scope") {
    return finish("out_of_scope", "OUT_OF_SCOPE", OUT_OF_SCOPE_REPLY);
  }
  if (planned.intent === "greeting") {
    const talk = conversationalKind(message) ?? "greeting";
    return finish("answer_from_knowledge", "UNKNOWN", conversationalReply(talk, message));
  }
  if (planned.intent === "company_contact") {
    const kind = directContactKind(message) ?? "both";
    return finish("answer_from_knowledge", "CONTACT_REQUEST", contactReply(kind, message, history));
  }
  if (planned.intent === "continue_lead" && !leadSubmitted) {
    return { ...finish("answer_from_knowledge", "CONTACT_REQUEST", LEAD_ASK_BOTH), collectLead: true, leadAskOnly: true };
  }

  const substantive = planned.needsKnowledge || hasSubstantiveRequest(normalizeContactText(message));
  if (!leadSubmitted && planned.intent === "visitor_connect" && !substantive) {
    const collected = continueLeadCollection(message, {});
    const reply = collected.ready || collected.draft.email || collected.draft.phone ? collected.reply : LEAD_ASK_BOTH;
    return { ...finish("answer_from_knowledge", "CONTACT_REQUEST", reply), collectLead: true, leadAskOnly: true };
  }

  const includeContact = visitorAskedForContact(message);
  const brief = briefServiceReply(message);
  if (brief) {
    return finish("answer_from_knowledge", "SERVICES", brief, includeContact);
  }

  const dependsOnHistory = planned.topicRelation === "continue" || planned.topicRelation === "correct";
  const query = planned.needsKnowledge
    ? primaryRetrievalQuery({
        message,
        historyLength: history.length,
        topicRelation: planned.topicRelation,
        searchQuery: planned.searchQuery,
      })
    : message;
  let retrieved: RetrievalResult = {
    question: query,
    topK: 0,
    namespace: "",
    chunks: [],
  };
  if (planned.needsKnowledge) {
    try {
      retrieved = await retrieveSelected(query, message, dependencies.retrieve);
    } catch (error) {
      if (error instanceof KnowledgeError) throw error;
      throw new ChatRuntimeError();
    }
    if (
      (retrieved.chunks.length === 0 || !excerptsSupportQuestion(message, retrieved.chunks)) &&
      !allowsGeneralExplanation(message) &&
      !allowsGeneralExplanation(query)
    ) {
      return finish("missing_context", scope.intent, missingReply(message, history, dependsOnHistory));
    }
  }

  const prompt = buildGroundedPrompt({
    question: message,
    chunks: retrieved.chunks,
    history,
    resolvedSubject: planned.subject,
    resolvedQuestion: planned.searchQuery,
    leadPhase,
    visitorUnsure: visitorIsUnsure(message),
    asksCallbackTime: asksWhenTeamWillContact(message),
  });
  let raw: unknown;
  try {
    raw = await dependencies.complete(prompt);
  } catch (error) {
    if (error instanceof KnowledgeError) throw error;
    throw new ChatRuntimeError();
  }

  const parsed = parseChatModelOutput(raw);
  if (!parsed.ok) {
    return finish("unusable_model_output", scope.intent, replyForOutputProblem(parsed.problem));
  }
  const excerpts = retrieved.chunks.map((item) => item.text);
  if (
    statesUnstatedProject(parsed.text, excerpts) ||
    affirmsUngroundedCompanyClaim(message, parsed.text, excerpts, history)
  ) {
    return finish("missing_context", scope.intent, missingReply(message, history, dependsOnHistory), includeContact);
  }
  const withoutConcreteClaims = replyIntroducesUnsupportedClaim(parsed.text, excerpts)
    ? withoutUnsupportedConcreteClaims(parsed.text, excerpts)
    : parsed.text;
  if (replyIntroducesUnsupportedClaim(withoutConcreteClaims, excerpts)) {
    return finish("missing_context", scope.intent, missingReply(message, history, dependsOnHistory), includeContact);
  }
  const grounded = withoutUnsupportedCompanyClaims(withoutConcreteClaims, excerpts);
  if (!grounded) {
    return finish("missing_context", scope.intent, missingReply(message, history, dependsOnHistory), includeContact);
  }
  const qualified = preservePublishedFigureQualification(grounded, excerpts);
  if (!qualified) {
    return finish("missing_context", scope.intent, missingReply(message, history, dependsOnHistory), includeContact);
  }
  const timed = withholdUnsupportedCallbackPromise(message, qualified, excerpts);
  if (!timed) {
    return finish("missing_context", scope.intent, missingReply(message, history, dependsOnHistory), includeContact);
  }
  const answered = finish("answer_from_knowledge", scope.intent, timed, includeContact, message);
  if (leadSubmitted || planned.intent !== "visitor_connect") return answered;
  return {
    ...answered,
    reply: `${answered.reply} ${LEAD_ASK_BOTH}`,
    collectLead: true,
  };
}

function missingReply(message: string, history: readonly ConversationTurn[], dependsOnHistory: boolean): string {
  if (asksWhenTeamWillContact(message)) return CALLBACK_TIME_UNAVAILABLE;
  return dependsOnHistory ? unavailableFollowUp(message, history) : MISSING_CONTEXT_REPLY;
}

function asksWhenTeamWillContact(message: string): boolean {
  const text = normalizeContactText(message);
  if (!text) return false;
  const timing = /\b(?:when|how soon|what time|how long until)\b/.test(text);
  const contact = /\b(?:contact|connect|reach|call|get back|follow up|respond|reply)\b/.test(text);
  return timing && contact;
}

const FORM_EXPECTATION_ONLY =
  /\b(?:form success text|reply expectation on the form|published (?:reply )?expectation|not a (?:separately defined |separate )?(?:legal )?(?:service-level agreement|sla))\b/i;

const CONFIRMED_CALLBACK_TIME =
  /\b(?:callback|contact you|get back|reply within|respond within|response within)\b/i;

function excerptsConfirmCallbackTime(excerpts: readonly string[]): boolean {
  const evidence = excerpts.join("\n");
  if (!evidence.trim()) return false;
  if (FORM_EXPECTATION_ONLY.test(evidence)) return false;
  return CONFIRMED_CALLBACK_TIME.test(evidence) && /\b(?:\d+|twenty[- ]four)\s*-?\s*(?:hours?|hrs?|days?)\b/i.test(evidence);
}

function replyPromisesCallbackTime(reply: string): boolean {
  if (
    /\b(?:cannot confirm|can't confirm|not a confirmed|not an? sla|published (?:reply )?expectation|form success)\b/i.test(
      reply,
    )
  ) {
    return false;
  }
  return (
    /\b(?:will|shall)\b.{0,48}\b(?:get back|contact you|reply|respond|reach you|connect with you)\b.{0,40}\b(?:within|in)\b/i.test(
      reply,
    ) ||
    /\b(?:get back to you|contact you|reply to you)\s+within\b/i.test(reply) ||
    (/\bwithin\s+(?:\d+|twenty[- ]four)\s*-?\s*(?:hours?|hrs?|days?)\b/i.test(reply) &&
      /\b(?:team|we|our)\b/i.test(reply) &&
      /\b(?:contact|get back|reply|respond|connect)\b/i.test(reply))
  );
}

function replyAddressesUnknownCallbackTime(reply: string): boolean {
  return /\b(?:cannot confirm|can't confirm|exact (?:callback |contact |follow-up )?time|timing is not|not stated|not a confirmed)\b/i.test(
    reply,
  );
}

/**
 * A form reply expectation is not a confirmed callback time. A promise that the
 * team will respond within a stated period is kept only when the excerpts state
 * that commitment without qualifying it as a form expectation or a non-SLA.
 */
function withholdUnsupportedCallbackPromise(
  message: string,
  reply: string,
  excerpts: readonly string[],
): string {
  const confirmed = excerptsConfirmCallbackTime(excerpts);
  if (replyPromisesCallbackTime(reply) && !confirmed) {
    if (asksWhenTeamWillContact(message)) return CALLBACK_TIME_UNAVAILABLE;
    const kept = reply
      .split(/(?<=[.!?])[ \t]+/)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence.length > 0 && !replyPromisesCallbackTime(sentence))
      .join(" ")
      .trim();
    return kept;
  }
  if (asksWhenTeamWillContact(message) && !confirmed && !replyAddressesUnknownCallbackTime(reply)) {
    return CALLBACK_TIME_UNAVAILABLE;
  }
  return reply;
}

async function retrieveSelected(
  query: string,
  message: string,
  retrieve: (question: string) => Promise<RetrievalResult>,
): Promise<RetrievalResult> {
  const first = await retrieve(query);
  let chunks = selectExcerpts(first.chunks, query);
  const parts = multiPartQueries(message);
  if (parts) {
    const missing = parts.filter((part) => !partCovered(part, chunks));
    if (missing.length > 0) {
      const extras: RetrievedChunk[][] = [];
      for (const part of missing) {
        const extra = await retrieve(part);
        extras.push(extra.chunks);
      }
      chunks = selectExcerpts(mergeRetrievedById([first.chunks, ...extras]), message);
    }
  }
  return { ...first, question: query, chunks };
}

const PUBLISHED_FIGURE = /\b(?:50\+\s*engineers|200\+\s*projects|98\s*percent|20\+\s*countries)\b/i;
const FIGURE_QUALIFICATION = /\b(?:not (?:an |independently )?audited|not a contract(?:ual)?(?: term)?|not contractual)\b/i;

function preservePublishedFigureQualification(reply: string, excerpts: readonly string[]): string {
  const evidence = excerpts.join("\n");
  if (!PUBLISHED_FIGURE.test(reply) || !FIGURE_QUALIFICATION.test(evidence)) return reply;
  if (FIGURE_QUALIFICATION.test(reply)) return reply;
  return `${reply} The published figure is not an audited guarantee or a contract term.`;
}

const COMPANY_CAPABILITY =
  /\b(?:offers?|provides?|uses?|builds?|develops?|speciali[sz]es|charges?|completed)\b/i;

const DENIAL =
  /\b(?:does not|do not|don't|doesn't|cannot|can't|isn't|aren't|is not|are not|will not|won't|unavailable)\b/i;

/**
 * Drop a sentence that says CodeYourLogic offers or delivered something the
 * excerpts do not support. A general explanation that does not make that claim
 * is kept, including when no excerpt was retrieved.
 */
function withoutUnsupportedConcreteClaims(reply: string, excerpts: readonly string[]): string {
  const lines = reply.split("\n").map((line) => {
    const sentences = line
      .split(/(?<=[.!?])[ \t]+/)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence.length > 0 && !replyIntroducesUnsupportedClaim(sentence, excerpts));
    return sentences.join(" ");
  });
  return lines.join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function withoutUnsupportedCompanyClaims(reply: string, excerpts: readonly string[]): string {
  const evidence = excerpts.join("\n");
  const evidenceLower = evidence.toLowerCase();
  const lines = reply.split("\n").map((line) => {
    const sentences = line
      .split(/(?<=[.!?])[ \t]+/)
      .map((sentence) => sentence.trim())
      .filter(
        (sentence) =>
          sentence.length > 0 &&
          !unsupportedCompanySentence(sentence, evidence, evidenceLower) &&
          !unsupportedProcessCommitment(sentence, evidenceLower),
      );
    return sentences.join(" ");
  });
  return lines.join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

const HEDGED_PROCESS =
  /\b(?:typical(?:ly)?|may|might|often|usually|generally|can include|could include|common(?:ly)?)\b/i;

const PROCESS_COMMITMENT =
  /\b(?:weekly|demos?|demonstrations?|project managers?|knowledge transfer|twice|thrice|two or three times|guarantees?|agile|\d+\s*(?:hours?|hrs?|days?|weeks?|months?))\b/gi;

const NAMED_PROCESS =
  /\b(?:follow(?:s|ed)? (?:this|that|our|the|an) (?:exact )?process|our process|every (?:crm |project|engagement))\b/i;

/**
 * A stated cadence, manager, timeline, or "we follow this process" needs an excerpt.
 * "A typical project may include discovery" stays, because it is not a commitment.
 */
function unsupportedProcessCommitment(sentence: string, evidenceLower: string): boolean {
  if (DENIAL.test(sentence) || HEDGED_PROCESS.test(sentence)) return false;
  if (NAMED_PROCESS.test(sentence) && !/\b(?:process|discovery|design|development|qa|deployment|maintenance)\b/i.test(evidenceLower)) {
    return true;
  }
  const claimed = [...sentence.matchAll(PROCESS_COMMITMENT)].map((match) => match[0]);
  if (claimed.length === 0) return false;
  const missing = claimed.some((phrase) => !evidenceLower.includes(phrase.toLowerCase()));
  if (!missing) return false;
  const companyVoice = /\b(?:we|our|codeyourlogic|every project|you will|you'll|the team will|follows?)\b/i.test(sentence);
  const processStep = /\b(?:phase|steps?|discovery|design|development|qa|testing|deployment|maintenance|process)\b/i.test(sentence);
  return companyVoice || processStep;
}

function unsupportedCompanySentence(sentence: string, evidence: string, evidenceLower: string): boolean {
  if (!/\bcodeyourlogic\b/i.test(sentence) || !COMPANY_CAPABILITY.test(sentence) || DENIAL.test(sentence)) {
    return false;
  }
  if (!evidence.trim()) return true;
  const specifics = sentence.match(/\b[A-Z][A-Za-z0-9.+#-]{2,}\b/g) ?? [];
  return specifics.some((word) => {
    const token = word.toLowerCase();
    return token !== "codeyourlogic" && !evidenceLower.includes(token);
  });
}

const NAMED_TECHNOLOGY =
  /\b(?:flutter|react(?:\s+native)?|next\.?js|node\.?js|aws|azure|gcp|angular|vue|kubernetes|docker|python|java|crm|seo|erp)\b/i;

const AFFIRMS_COMPANY =
  /\b(?:yes|we (?:do|use|offer|provide|build|develop|have)|our company|codeyourlogic)\b/i;

/**
 * "Do you use it?" refers to a technology named earlier. That earlier explanation
 * is not evidence the company uses it.
 */
function resolvedTechnology(question: string, history: readonly ConversationTurn[]): string | null {
  const named = question.match(NAMED_TECHNOLOGY);
  if (named) return named[0].toLowerCase();
  if (!/\b(?:it|that|this|they|them|these|those|same)\b/i.test(question)) return null;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const found = history[index].text.match(NAMED_TECHNOLOGY);
    if (found) return found[0].toLowerCase();
  }
  return null;
}

function affirmsUngroundedCompanyClaim(
  question: string,
  reply: string,
  excerpts: readonly string[],
  history: readonly ConversationTurn[],
): boolean {
  if (!isCompanySpecificClaimQuestion(question) || DENIAL.test(reply)) return false;
  const evidence = excerpts.join("\n").toLowerCase();

  if (/\b(?:delivery time|your timeline|project timeline|how long)\b/i.test(question)) {
    const statesTime = /\b(?:deliver(?:y|ed|s)?|weeks?|days?|months?|hours?)\b/i.test(reply);
    const evidenceHasTime = /\b(?:weeks?|days?|months?|hours?|timeline|deliver)\b/i.test(evidence);
    return statesTime && !evidenceHasTime;
  }

  if (asksWhenTeamWillContact(question)) {
    return replyPromisesCallbackTime(reply) && !excerptsConfirmCallbackTime(excerpts);
  }

  if (/\b(?:client projects?|your projects?)\b/i.test(question)) {
    const statesProject = /\b(?:client|case study|completed|project for)\b/i.test(reply);
    const evidenceHasProject = /\b(?:client|case study)\b/i.test(evidence);
    return statesProject && !evidenceHasProject;
  }

  const token = resolvedTechnology(question, history);
  if (!token || !AFFIRMS_COMPANY.test(reply)) return false;
  return !evidence.includes(token);
}

function statesUnstatedProject(reply: string, excerpts: readonly string[]): boolean {
  const claim = /\b(?:completed(?:\s+\w+){0,2}\s+project|case study|our client)\b/i;
  if (!claim.test(reply)) return false;
  return !excerpts.some((excerpt) => claim.test(excerpt));
}
