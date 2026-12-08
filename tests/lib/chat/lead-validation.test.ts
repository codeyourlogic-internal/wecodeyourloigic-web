import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chatLeadHasErrors, validateChatLead, type ChatLeadMessages } from "@/lib/chat/lead-validation";

const messages: ChatLeadMessages = {
  name: "Name is required.",
  email: "Email is invalid.",
  phone: "Phone is invalid.",
  project: "Project is required.",
};

const valid = {
  name: "Ada Lovelace",
  email: "ada@example.com",
  phone: "+91 9241249929",
  project: "A custom CRM for admissions.",
};

describe("chat lead validation", () => {
  it("accepts a complete lead and an omitted phone", () => {
    assert.equal(chatLeadHasErrors(validateChatLead(valid, messages)), false);
    assert.equal(
      chatLeadHasErrors(validateChatLead({ ...valid, phone: "" }, messages)),
      false,
    );
    assert.equal(
      chatLeadHasErrors(validateChatLead({ ...valid, phone: "   " }, messages)),
      false,
    );
  });

  it("rejects missing, empty, and whitespace-only required fields", () => {
    const missing = validateChatLead({ name: "", email: "", phone: "", project: "" }, messages);
    assert.equal(missing.name, messages.name);
    assert.equal(missing.email, messages.email);
    assert.equal(missing.project, messages.project);
    assert.equal(missing.phone, undefined);

    const blank = validateChatLead(
      { name: "  ", email: "ada@example.com", phone: "", project: "\n\t" },
      messages,
    );
    assert.equal(blank.name, messages.name);
    assert.equal(blank.project, messages.project);
    assert.equal(blank.email, undefined);
  });

  it("rejects invalid emails and accepts a normal address", () => {
    assert.equal(
      validateChatLead({ ...valid, email: "ada@" }, messages).email,
      messages.email,
    );
    assert.equal(
      validateChatLead({ ...valid, email: "ada@example.com" }, messages).email,
      undefined,
    );
    assert.equal(
      validateChatLead({ ...valid, email: `${"a".repeat(250)}@example.com` }, messages).email,
      messages.email,
    );
  });

  it("rejects a phone that is present but not a usable number", () => {
    assert.equal(validateChatLead({ ...valid, phone: "123" }, messages).phone, messages.phone);
    assert.equal(validateChatLead({ ...valid, phone: "123456789" }, messages).phone, messages.phone);
    assert.equal(
      validateChatLead({ ...valid, phone: "+91 9241249929" }, messages).phone,
      undefined,
    );
    assert.equal(
      validateChatLead({ ...valid, phone: "+1234567890123456" }, messages).phone,
      messages.phone,
    );
  });

  it("does not invent a maximum length for the project description", () => {
    const longProject = validateChatLead({ ...valid, project: "a".repeat(5000) }, messages);
    assert.equal(chatLeadHasErrors(longProject), false);
  });
});
