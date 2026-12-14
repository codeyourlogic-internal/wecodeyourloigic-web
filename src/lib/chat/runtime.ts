import { createChatModel, invokeChatModel } from "@/lib/chat/chat-model";
import {
  contextualizeFollowUp,
  selectConversationHistory,
  type ConversationTurn,
} from "@/lib/chat/conversation-context";
import { readChatModelConfig } from "@/lib/chat/model-config";
import {
  answerVisitorQuestion,
  type ChatOrchestratorDependencies,
} from "@/lib/chat/orchestrate";
import { activeConversationStore } from "@/lib/conversations/store";
import { readKnowledgeConfig } from "@/lib/knowledge/config";
import { createEmbeddingClient } from "@/lib/knowledge/embeddings";
import { createKnowledgeVectorClient, createPineconeClient } from "@/lib/knowledge/pinecone";
import { retrieveKnowledge } from "@/lib/knowledge/retriever";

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
      return retrieveKnowledge(question, {
        namespace: knowledge.pineconeNamespace,
        dimensions: knowledge.embeddingDimensions,
        embedQuery: (text) => embeddings.embedQuery(text),
        searcher,
      });
    },
    complete(prompt) {
      return invokeChatModel(model, prompt);
    },
    contextualize(input) {
      return contextualizeFollowUp(model, input);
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
};

export async function answerForRouteDetails(
  message: string,
  scope?: ChatSessionScope,
): Promise<{ reply: string; intent: string }> {
  const dependencies = override ?? (await liveDependencies());
  const history = await recentHistory(scope, message);
  const answer = await answerVisitorQuestion(message, dependencies, { history });
  return { reply: answer.reply, intent: answer.assistant.intent };
}

async function recentHistory(scope: ChatSessionScope | undefined, message: string): Promise<ConversationTurn[]> {
  if (!scope) return [];
  try {
    const current = await activeConversationStore().read(scope.sessionId, scope.generation);
    return selectConversationHistory(current.messages, message);
  } catch {
    console.error("[chat] conversation history unavailable");
    return [];
  }
}

export async function answerForRoute(message: string): Promise<string> {
  const details = await answerForRouteDetails(message);
  return details.reply;
}
