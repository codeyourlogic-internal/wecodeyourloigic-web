export type WidgetMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
};

/** Keeps messages already on screen. A late history response must not append them again. */
export function mergeRestoredMessages(current: WidgetMessage[], restored: WidgetMessage[]): WidgetMessage[] {
  if (current.length > 0) return current;
  return restored;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function loadCurrentConversation(): Promise<WidgetMessage[]> {
  try {
    const response = await fetch("/api/conversations/current/", {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "same-origin",
    });
    if (!response.ok) return [];
    const payload = (await response.json()) as unknown;
    if (!isRecord(payload) || payload.success !== true || !Array.isArray(payload.messages)) return [];
    const restored: WidgetMessage[] = [];
    for (const item of payload.messages) {
      if (!isRecord(item) || typeof item.id !== "string" || typeof item.text !== "string") continue;
      if (item.role !== "visitor" && item.role !== "assistant") continue;
      restored.push({
        id: item.id,
        role: item.role === "visitor" ? "user" : "assistant",
        text: item.text,
      });
    }
    return restored;
  } catch {
    return [];
  }
}
