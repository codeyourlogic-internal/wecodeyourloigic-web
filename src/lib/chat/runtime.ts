import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { createChatModel, invokeChatModel } from "@/lib/chat/chat-model";
import { selectConversationHistory, type ConversationTurn } from "@/lib/chat/conversation-context";
import { readChatModelConfig } from "@/lib/chat/model-config";
import {
  answerVisitorQuestion,
  type ChatOrchestratorDependencies,
} from "@/lib/chat/orchestrate";
import { PLANNER_SYSTEM, plannerUser, type PlannerLeadPhase } from "@/lib/chat/planner";
import { activeConversationStore } from "@/lib/conversations/store";
import { activeSessionStore } from "@/lib/chat/session-store";
import { readKnowledgeConfig } from "@/lib/knowledge/config";
import { createEmbeddingClient } from "@/lib/knowledge/embeddings";
import { createKnowledgeVectorClient, createPineconeClient } from "@/lib/knowledge/pinecone";
import { retrieveChatKnowledge } from "@/lib/knowledge/chat-retrieval";
import { toRetrievedChunk } from "@/lib/knowledge/retriever";

let override: ChatOrchestratorDependencies | null = null;
let live: Promise<ChatOrchestratorDependencies> | null = null;

/** Test-only seam. Production requests leave this unset and use the live clients. */
export function setChatDependenciesForTests(dependencies: ChatOrchestratorDependencies | null): void {
  override = dependencies;
}

async function buildLiveDependencies(): Promise<ChatOrchestratorDependencies> {
  const knowledge = readKnowledgeConfig();
  const chat = readChatModelConfig();
  const embeddings = createEmbeddingClient(knowledge);
  const pinecone = createPineconeClient(knowledge.pineconeApiKey);
  const searcher = await createKnowledgeVectorClient(pinecone, knowledge);
  const model = createChatModel(chat);
  return {
    retrieve(question) {
      return retrieveChatKnowledge(question, {
        namespace: knowledge.pineconeNamespace,
        dimensions: knowledge.embeddingDimensions,
        embedQuery: (text) => embeddings.embedQuery(text),
        searcher,
        fetchByIds: async (ids) => {
          const matches = await searcher.fetchByIds(ids);
          return matches
            .map((match) => toRetrievedChunk(match))
            .filter((chunk): chunk is NonNullable<typeof chunk> => chunk !== null);
        },
      });
    },
    complete(prompt) {
      return invokeChatModel(model, prompt);
    },
    async plan(input) {
      const response = await model.invoke([
        new SystemMessage({ content: PLANNER_SYSTEM }),
        new HumanMessage({ content: plannerUser(input) }),
      ]);
      const content = response.content;
      return typeof content === "string" ? content : "";
    },
  };
}

function liveDependencies(): Promise<ChatOrchestratorDependencies> {
  if (!live) {
    live = buildLiveDependencies().catch((error: unknown) => {
      live = null;
      throw error;
    });
  }
  return live;
}

export type ChatSessionScope = {
  sessionId: string;
  generation: string;
  leadPhase?: PlannerLeadPhase;
};

export async function answerForRouteDetails(
  message: string,
  scope?: ChatSessionScope,
): Promise<{ reply: string; intent: string; collectLead: boolean; leadAskOnly: boolean }> {
  const dependencies = override ?? (await liveDependencies());
  const loaded = await recentHistory(scope, message);
  const leadPhase = scope?.leadPhase ?? (await currentLeadPhase(scope?.sessionId));
  const answer = await answerVisitorQuestion(message, dependencies, {
    history: loaded.history,
    historyUnavailable: loaded.unavailable,
    leadPhase,
  });
  return {
    reply: answer.reply,
    intent: answer.assistant.intent,
    collectLead: answer.collectLead === true,
    leadAskOnly: answer.leadAskOnly === true,
  };
}

async function currentLeadPhase(sessionId: string | undefined): Promise<PlannerLeadPhase> {
  if (!sessionId) return null;
  try {
    const snapshot = await activeSessionStore().readSnapshot(sessionId);
    return snapshot?.leadPhase ?? null;
  } catch {
    return null;
  }
}

async function recentHistory(
  scope: ChatSessionScope | undefined,
  message: string,
): Promise<{ history: ConversationTurn[]; unavailable: boolean }> {
  if (!scope) return { history: [], unavailable: false };
  try {
    const current = await activeConversationStore().read(scope.sessionId, scope.generation);
    return { history: selectConversationHistory(current.messages, message), unavailable: false };
  } catch {
    console.error("[chat] conversation history unavailable");
    return { history: [], unavailable: true };
  }
}

export async function answerForRoute(message: string): Promise<string> {
  const details = await answerForRouteDetails(message);
  return details.reply;
}
