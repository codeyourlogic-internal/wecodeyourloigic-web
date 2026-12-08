import {
  MAX_MESSAGE_LENGTH,
  MAX_REQUEST_BODY_BYTES,
  type ChatRequestErrorCode,
} from "@/lib/chat/contract";

export type ChatParseSuccess = { ok: true; message: string };
export type ChatParseFailure = { ok: false; code: ChatRequestErrorCode };
export type ChatParseResult = ChatParseSuccess | ChatParseFailure;

function failure(code: ChatRequestErrorCode): ChatParseFailure {
  return { ok: false, code };
}

/** Accepts `application/json` with an optional parameter such as charset. */
export function isJsonContentType(header: string | null): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

/** A single decimal Content-Length. Anything else is ignored and the body is counted. */
function declaredContentLength(header: string | null): number | null {
  if (!header) return null;
  const value = header.trim();
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Reads the body once, counting bytes. Cancels the stream as soon as the
 * configured limit is exceeded so the rest is not buffered.
 */
async function readLimitedBody(
  request: Request,
): Promise<{ ok: true; bytes: Uint8Array } | ChatParseFailure> {
  if (!request.body) {
    return { ok: true, bytes: new Uint8Array() };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > MAX_REQUEST_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return failure("REQUEST_TOO_LARGE");
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  return { ok: true, bytes: concatBytes(chunks, total) };
}

/** Validates one chat POST. Expected failures are returned. Unexpected errors throw. */
export async function parseChatRequest(request: Request): Promise<ChatParseResult> {
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return failure("INVALID_CONTENT_TYPE");
  }

  const declared = declaredContentLength(request.headers.get("content-length"));
  if (declared !== null && declared > MAX_REQUEST_BODY_BYTES) {
    return failure("REQUEST_TOO_LARGE");
  }

  const read = await readLimitedBody(request);
  if (!read.ok) return read;

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
  } catch {
    return failure("INVALID_JSON");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return failure("INVALID_JSON");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return failure("INVALID_JSON");
  }

  const messageValue = (parsed as { message?: unknown }).message;
  if (typeof messageValue !== "string") {
    return failure("MESSAGE_REQUIRED");
  }

  const message = messageValue.trim();
  if (!message) {
    return failure("MESSAGE_REQUIRED");
  }

  if (message.length > MAX_MESSAGE_LENGTH) {
    return failure("MESSAGE_TOO_LONG");
  }

  return { ok: true, message };
}
