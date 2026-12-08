import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { KNOWLEDGE_DOCUMENT_LABEL } from "@/lib/knowledge/config";
import {
  extractDocxText,
  hashDocumentBytes,
  normalizeDocumentText,
  readDocxFile,
} from "@/lib/knowledge/document-extractor";
import { KnowledgeError } from "@/lib/knowledge/errors";

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    crc ^= data[index] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStore(files: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name);
    const crc = crc32(file.data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, file.data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(file.data.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + file.data.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, end]);
}

function documentXml(paragraphs: string[]): string {
  const body = paragraphs
    .map(
      (paragraph) =>
        `<w:p><w:r><w:t xml:space="preserve">${paragraph}</w:t></w:r></w:p>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
}

function docx(paragraphs: string[]): Buffer {
  const files = [
    {
      name: "[Content_Types].xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
      ),
    },
    {
      name: "_rels/.rels",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
      ),
    },
    { name: "word/document.xml", data: Buffer.from(documentXml(paragraphs)) },
  ];
  return zipStore(files);
}

describe("DOCX extraction", () => {
  it("extracts and normalizes a valid document", async () => {
    const text = await extractDocxText(
      docx(["Hello   paragraph.", "Second paragraph."]),
      KNOWLEDGE_DOCUMENT_LABEL,
    );
    assert.equal(text, "Hello paragraph.\n\nSecond paragraph.");
  });

  it("rejects an invalid document without including its bytes", async () => {
    await assert.rejects(
      () => extractDocxText(Buffer.from("this is not a docx"), KNOWLEDGE_DOCUMENT_LABEL),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "DOCUMENT_INVALID");
        assert.equal(
          error.message,
          `The DOCX at ${KNOWLEDGE_DOCUMENT_LABEL} is invalid or corrupted.`,
        );
        return true;
      },
    );
  });

  it("rejects a missing file without revealing the absolute path", async () => {
    const directory = mkdtempSync(join(tmpdir(), "cyl-knowledge-"));
    const absolutePath = join(directory, "missing.docx");
    try {
      await assert.rejects(
        () => readDocxFile(absolutePath, KNOWLEDGE_DOCUMENT_LABEL),
        (error: unknown) => {
          assert.ok(error instanceof KnowledgeError);
          assert.equal(error.code, "DOCUMENT_MISSING");
          assert.equal(
            error.message,
            `Company knowledge document was not found. Place the approved DOCX at ${KNOWLEDGE_DOCUMENT_LABEL}.`,
          );
          assert.equal(error.message.includes(absolutePath), false);
          return true;
        },
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a document with no usable text", async () => {
    await assert.rejects(
      () => extractDocxText(docx(["   "]), KNOWLEDGE_DOCUMENT_LABEL),
      (error: unknown) => {
        assert.ok(error instanceof KnowledgeError);
        assert.equal(error.code, "DOCUMENT_EMPTY");
        return true;
      },
    );
  });

  it("collapses whitespace and keeps paragraph breaks", () => {
    assert.equal(
      normalizeDocumentText("Hello   there \r\n\r\n\r\nNext\tline"),
      "Hello there\n\nNext line",
    );
  });

  it("hashes original bytes and changes when those bytes change", () => {
    const original = docx(["Hello paragraph."]);
    const modified = Buffer.from(original);
    modified[modified.length - 1] = (modified[modified.length - 1] ?? 0) ^ 1;
    assert.equal(hashDocumentBytes(original), hashDocumentBytes(Buffer.from(original)));
    assert.notEqual(hashDocumentBytes(original), hashDocumentBytes(modified));
    assert.match(hashDocumentBytes(original), /^[a-f0-9]{64}$/);
  });
});
