import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import mammoth from "mammoth";
import { KnowledgeError } from "@/lib/knowledge/errors";

/** Hash the original DOCX bytes. Do not hash extracted text. */
export function hashDocumentBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Keep paragraph breaks and collapse whitespace that does not change meaning.
 * Character counts used later are based on this normalized text.
 */
export function normalizeDocumentText(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isEnoent(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT",
  );
}

/**
 * Read a DOCX from disk. `documentLabel` is the only path that may appear in an error.
 * Pass the project-relative label, not an absolute path.
 */
export async function readDocxFile(
  filePath: string,
  documentLabel: string,
): Promise<Buffer> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (isEnoent(error)) {
      throw new KnowledgeError(
        "DOCUMENT_MISSING",
        `Company knowledge document was not found. Place the approved DOCX at ${documentLabel}.`,
      );
    }
    throw new KnowledgeError(
      "DOCUMENT_INVALID",
      `The DOCX at ${documentLabel} could not be read.`,
    );
  }
}

/** Extract text with Mammoth. The public chatbot API never calls this. */
export async function extractDocxText(
  bytes: Buffer,
  documentLabel: string,
): Promise<string> {
  if (bytes.length === 0) {
    throw new KnowledgeError(
      "DOCUMENT_INVALID",
      `The DOCX at ${documentLabel} is invalid or corrupted.`,
    );
  }

  let raw = "";
  try {
    const result = await mammoth.extractRawText({ buffer: bytes });
    raw = result.value;
  } catch {
    throw new KnowledgeError(
      "DOCUMENT_INVALID",
      `The DOCX at ${documentLabel} is invalid or corrupted.`,
    );
  }

  const text = normalizeDocumentText(raw);
  if (!text) {
    throw new KnowledgeError(
      "DOCUMENT_EMPTY",
      `The DOCX at ${documentLabel} has no usable text.`,
    );
  }
  return text;
}
