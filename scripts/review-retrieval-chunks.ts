import { resolve } from "node:path";
import { chunkDocumentText } from "../src/lib/knowledge/chunker";
import { KNOWLEDGE_DOCUMENT_LABEL, KNOWLEDGE_SOURCE_ID } from "../src/lib/knowledge/config";
import { extractDocxText, hashDocumentBytes, readDocxFile } from "../src/lib/knowledge/document-extractor";
import { previewText, sectionHint } from "../src/lib/knowledge/retrieval-eval";
import { buildVectorId } from "../src/lib/knowledge/vector-ids";

/**
 * Local candidate catalog for human labeling.
 * It reads the approved DOCX, chunks it with the current settings, and prints ids.
 * It does not call Pinecone, the chat model, or any write API.
 */
async function main(): Promise<void> {
  const root = resolve(__dirname, "..");
  const bytes = await readDocxFile(resolve(root, KNOWLEDGE_DOCUMENT_LABEL), KNOWLEDGE_DOCUMENT_LABEL);
  const hash = hashDocumentBytes(bytes);
  const text = await extractDocxText(bytes, KNOWLEDGE_DOCUMENT_LABEL);
  const chunks = await chunkDocumentText(text);
  const query = process.argv.slice(2).join(" ").trim().toLowerCase();
  console.log(
    JSON.stringify({
      document: KNOWLEDGE_DOCUMENT_LABEL,
      sourceHash: hash,
      chunkCount: chunks.length,
      filter: query || null,
    }),
  );
  chunks.forEach((chunk, index) => {
    if (query && !chunk.toLowerCase().includes(query)) return;
    console.log(
      JSON.stringify({
        id: buildVectorId(KNOWLEDGE_SOURCE_ID, hash, index),
        chunkIndex: index,
        title: "company-knowledge",
        section: sectionHint(chunk),
        preview: previewText(chunk),
      }),
    );
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.name : "Chunk review failed.");
  process.exitCode = 1;
});
