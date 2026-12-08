import { validateEmailAndPhone, type ContactFieldErrors } from "@/lib/validation";

/** The chat form's fields. Phone is optional. Name, email, and project are required. */
export type ChatLeadInput = {
  name: string;
  email: string;
  phone: string;
  project: string;
};

export type ChatLeadFieldErrors = ContactFieldErrors & {
  name?: string;
  project?: string;
};

export type ChatLeadMessages = {
  name: string;
  email: string;
  phone: string;
  project: string;
};

/**
 * Same rules the chat lead form uses.
 * An empty phone is allowed. A phone with any text must pass the shared phone check.
 * Name and project are required after trimming. There is no extra length limit.
 */
export function validateChatLead(
  input: ChatLeadInput,
  messages: ChatLeadMessages,
): ChatLeadFieldErrors {
  const errors: ChatLeadFieldErrors = {
    ...validateEmailAndPhone(
      input.email,
      input.phone,
      { email: messages.email, phone: messages.phone },
      { phoneRequired: false },
    ),
  };

  if (!input.name.trim()) errors.name = messages.name;
  if (!input.project.trim()) errors.project = messages.project;
  return errors;
}

export function chatLeadHasErrors(errors: ChatLeadFieldErrors): boolean {
  return Boolean(errors.name || errors.email || errors.phone || errors.project);
}
