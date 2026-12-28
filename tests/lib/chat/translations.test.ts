import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { CHAT_ERROR_CODES } from "@/lib/chat/contract";
import { supportedLngs } from "@/lib/i18n/settings";

const ERROR_KEY_BY_CODE = {
  INVALID_JSON: "invalidJson",
  INVALID_CONTENT_TYPE: "invalidContentType",
  MESSAGE_REQUIRED: "messageRequired",
  MESSAGE_TOO_LONG: "messageTooLong",
  REQUEST_TOO_LARGE: "requestTooLarge",
  METHOD_NOT_ALLOWED: "methodNotAllowed",
  RATE_LIMITED: "rateLimited",
  INTERNAL_ERROR: "internal",
} as const;

const REQUIRED_CHAT_PATHS = [
  "open",
  "close",
  "title",
  "welcome",
  "placeholder",
  "send",
  "sending",
  "errorNetwork",
  "errorGeneric",
  "messageRequired",
  "messageTooLong",
  "leadOpen",
  "leadClose",
  "leadTitle",
  "leadName",
  "leadEmail",
  "leadPhone",
  "leadOptional",
  "leadProject",
  "leadSubmit",
  "leadNotConnected",
  "leadNameRequired",
  "leadProjectRequired",
  "restoreFailed",
  "leadReadyResume",
  "sessionLimit",
  "sessionLimitEmail",
  "sessionLimitCall",
] as const;

function leafPaths(value: unknown, prefix = ""): Map<string, string> {
  if (typeof value === "string") return new Map([[prefix, value]]);
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`chat translation at "${prefix}" is not a string or object`);
  }
  const paths = new Map<string, string>();
  for (const [key, child] of Object.entries(value)) {
    const next = prefix ? `${prefix}.${key}` : key;
    for (const [path, text] of leafPaths(child, next)) paths.set(path, text);
  }
  return paths;
}

function chatLeaves(locale: string): Map<string, string> {
  const file = readFileSync(new URL(`../../../public/locales/${locale}/common.json`, import.meta.url), "utf8");
  const parsed = JSON.parse(file) as { chat?: unknown };
  assert.ok(parsed.chat, `${locale} is missing the chat object`);
  return leafPaths(parsed.chat);
}

describe("chat translation consistency", () => {
  it("uses the five supported languages and the same chat keys in each", () => {
    assert.deepEqual(supportedLngs, ["en", "hi", "de", "fr", "es"]);
    const english = chatLeaves("en");
    for (const locale of supportedLngs) {
      const leaves = chatLeaves(locale);
      assert.deepEqual([...leaves.keys()].sort(), [...english.keys()].sort(), locale);
      for (const [path, text] of leaves) {
        assert.equal(text.trim().length > 0, true, `${locale} chat.${path} is empty`);
      }
    }
  });

  it("covers launcher, composer, errors, and lead text in every language", () => {
    for (const locale of supportedLngs) {
      const leaves = chatLeaves(locale);
      for (const path of REQUIRED_CHAT_PATHS) {
        assert.equal(leaves.has(path), true, `${locale} chat.${path}`);
      }
      for (const code of CHAT_ERROR_CODES) {
        const path = `errors.${ERROR_KEY_BY_CODE[code]}`;
        assert.equal(leaves.has(path), true, `${locale} chat.${path}`);
      }
    }
  });
});
