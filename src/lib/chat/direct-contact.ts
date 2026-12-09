import { companyInfo } from "@/data/site";
import { contactFollowUp } from "@/lib/chat/output";

export type DirectContactKind = "phone" | "email" | "both";

function contactKey(message: string): string {
  return message.replace(/\s+/g, " ").trim().replace(/[.?!]+$/g, "").toLowerCase();
}

/**
 * Whole-question match for a contact detail.
 * Extra words keep project questions on the normal retrieval path.
 */
export function directContactKind(message: string): DirectContactKind | null {
  const text = contactKey(message);
  if (
    /^(?:(?:what(?:'s| is)|whats) )?(?:your |the )?(?:phone(?: number)?|contact number|mobile number|telephone number)$/.test(
      text,
    )
  ) {
    return "phone";
  }
  if (/^(?:(?:what(?:'s| is)|whats) )?(?:your |the )?e-?mail(?: address| id)?$/.test(text)) {
    return "email";
  }
  if (/^how (?:can|do) i (?:contact|reach) (?:your |the )?(?:company|team|you)$/.test(text)) {
    return "both";
  }
  return null;
}

/** Approved contact details from `companyInfo`. No second copy of the phone or email. */
export function directContactReply(kind: DirectContactKind): string {
  if (kind === "phone") return `The phone number is ${companyInfo.phone}.`;
  if (kind === "email") return `The email address is ${companyInfo.email}.`;
  return contactFollowUp();
}
