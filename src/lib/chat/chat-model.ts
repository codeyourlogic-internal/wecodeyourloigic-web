import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { ChatOpenAI, type OpenAIChatModelId } from "@langchain/openai";
import {
  CHAT_MAX_RETRIES,
  CHAT_TIMEOUT_MS,
  MAX_ANSWER_TOKENS,
  type ChatModelConfig,
} from "@/lib/chat/model-config";
import type { GroundedPrompt } from "@/lib/chat/prompts";

/**
 * Server-side chat client. The model id comes from OPENAI_CHAT_MODEL.
 * Temperature is left at the provider default because the chat model is not
 * confirmed, and some models reject a caller-supplied temperature.
 * `maxRetries` is zero so a failed request is not repeated.
 */
export function createChatModel(config: ChatModelConfig): ChatOpenAI {
  const model = new ChatOpenAI({
    apiKey: config.openaiApiKey,
    model: config.chatModel as OpenAIChatModelId,
    maxTokens: MAX_ANSWER_TOKENS,
    maxRetries: CHAT_MAX_RETRIES,
  });
  model.timeout = CHAT_TIMEOUT_MS;
  return model;
}

export function invokeChatModel(model: ChatOpenAI, prompt: GroundedPrompt): Promise<unknown> {
  return model.invoke([
    new SystemMessage({ content: prompt.system }),
    new HumanMessage({ content: prompt.user }),
  ]);
}
