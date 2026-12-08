import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseChatModelOutput } from "@/lib/chat/output";

function message(content: unknown, metadata?: Record<string, unknown>, extra?: Record<string, unknown>) {
  return {
    content,
    response_metadata: metadata,
    additional_kwargs: extra,
  };
}

describe("chat model output parsing", () => {
  it("accepts a completed text response", () => {
    assert.deepEqual(
      parseChatModelOutput(
        message("We build websites.", {
          finish_reason: "stop",
          normalized_finish_reason: "stop",
        }),
      ),
      { ok: true, text: "We build websites." },
    );
    assert.deepEqual(
      parseChatModelOutput(
        message([{ type: "text", text: "Hello." }], {
          finish_reason: "completed",
          normalized_finish_reason: "stop",
        }),
      ),
      { ok: true, text: "Hello." },
    );
  });

  it("rejects an empty response", () => {
    assert.deepEqual(
      parseChatModelOutput(message("", { finish_reason: "stop", normalized_finish_reason: "stop" })),
      { ok: false, problem: "empty" },
    );
  });

  it("rejects a whitespace-only response", () => {
    assert.deepEqual(
      parseChatModelOutput(
        message(" \n\t ", { finish_reason: "stop", normalized_finish_reason: "stop" }),
      ),
      { ok: false, problem: "whitespace" },
    );
  });

  it("rejects a malformed response and ignores reasoning text", () => {
    assert.equal(parseChatModelOutput(null).ok, false);
    assert.equal(parseChatModelOutput(message(12)).ok, false);
    const hidden = parseChatModelOutput({ content: { text: "hidden" } });
    assert.equal(hidden.ok, false);
    if (!hidden.ok) assert.equal(hidden.problem, "malformed");
    const reasoning = parseChatModelOutput(
      message(
        [
          { type: "reasoning", text: "secret chain of thought" },
          { type: "text", text: "Public answer." },
        ],
        { finish_reason: "stop", normalized_finish_reason: "stop" },
      ),
    );
    assert.deepEqual(reasoning, { ok: true, text: "Public answer." });
  });

  it("rejects a refusal without returning the provider refusal text", () => {
    const parsed = parseChatModelOutput(
      message("partial", { finish_reason: "stop", normalized_finish_reason: "stop" }, {
        refusal: "policy detail sk-secret",
      }),
    );
    assert.deepEqual(parsed, { ok: false, problem: "refusal" });
    assert.equal(JSON.stringify(parsed).includes("sk-secret"), false);
    const refused = parseChatModelOutput(
      message([{ type: "refusal", refusal: "no" }], {
        finish_reason: "stop",
        normalized_finish_reason: "content_filter",
      }),
    );
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.problem, "refusal");
  });

  it("rejects a truncated response instead of returning the partial text", () => {
    const parsed = parseChatModelOutput(
      message("A partial price is 5000", {
        finish_reason: "length",
        normalized_finish_reason: "length",
      }),
    );
    assert.deepEqual(parsed, { ok: false, problem: "truncated" });
    assert.equal(JSON.stringify(parsed).includes("5000"), false);
    const incomplete = parseChatModelOutput(
      message("cut off", { finish_reason: "incomplete", normalized_finish_reason: "length" }),
    );
    assert.equal(incomplete.ok, false);
    if (!incomplete.ok) assert.equal(incomplete.problem, "truncated");
  });
});
