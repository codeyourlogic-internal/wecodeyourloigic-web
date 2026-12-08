import type { EnvSource } from "@/lib/knowledge/config";
import { KnowledgeError } from "@/lib/knowledge/errors";

/**
 * Chat-model settings. These are separate from the embedding model in
 * `src/lib/knowledge/config.ts`. There is no default chat model: the company
 * has not confirmed which GPT model to use.
 */
export const CHAT_MODEL_ENV = "OPENAI_CHAT_MODEL";

/** Output-token bound passed to the installed LangChain chat client as `maxTokens`. */
export const MAX_ANSWER_TOKENS = 600;

/** One attempt. The client must not retry a failed chat request on its own. */
export const CHAT_MAX_RETRIES = 0;

export const CHAT_TIMEOUT_MS = 20_000;

export type ChatModelConfig = {
  openaiApiKey: string;
  chatModel: string;
};

function required(env: EnvSource, name: string, detail: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new KnowledgeError("CONFIGURATION", `Missing ${name}. ${detail}`);
  }
  return value;
}

/** Read the server-only chat model. Does not log the key or the model id. */
export function readChatModelConfig(env: EnvSource = process.env): ChatModelConfig {
  const openaiApiKey = required(
    env,
    "OPENAI_API_KEY",
    "Add it to .env.local. Do not prefix it with NEXT_PUBLIC_.",
  );
  const chatModel = required(
    env,
    CHAT_MODEL_ENV,
    "Set the confirmed chat model in .env.local. Do not use the embedding model here.",
  );
  if (chatModel === "text-embedding-3-small" || chatModel.startsWith("text-embedding")) {
    throw new KnowledgeError(
      "CONFIGURATION",
      "OPENAI_CHAT_MODEL must be a chat model. text-embedding models are only for vectors.",
    );
  }
  return { openaiApiKey, chatModel };
}
