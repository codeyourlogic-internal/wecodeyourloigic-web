import { createChatModel, invokeChatModel } from "@/lib/chat/chat-model";
import { readChatModelConfig } from "@/lib/chat/model-config";
import {
  answerVisitorQuestion,
  type ChatOrchestratorDependencies,
} from "@/lib/chat/orchestrate";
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

export async function answerForRouteDetails(message: string): Promise<{ reply: string; intent: string }> {
  const dependencies = override ?? (await liveDependencies());
  const answer = await answerVisitorQuestion(message, dependencies);
  return { reply: answer.reply, intent: answer.assistant.intent };
}

export async function answerForRoute(message: string): Promise<string> {
  const details = await answerForRouteDetails(message);
  return details.reply;
}
