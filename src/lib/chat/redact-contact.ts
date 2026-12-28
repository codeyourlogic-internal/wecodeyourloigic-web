import { companyInfo } from "@/data/site";

const EMAIL_IN_TEXT = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_IN_TEXT = /(?<!\d)(?:\+?\d[\d\s().-]{8,}\d)(?!\d)/g;
const COMPANY_EMAIL = companyInfo.email.toLowerCase();
const COMPANY_PHONE_DIGITS = companyInfo.phone.replace(/\D/g, "");

/** `rajat@gmail.com` becomes `r***@g***.com`. */
export function redactEmail(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.indexOf("@");
  if (at <= 0) return trimmed;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const dot = domain.indexOf(".");
  if (dot <= 0) return `${local[0]}***@***`;
  const host = domain.slice(0, dot);
  const rest = domain.slice(dot);
  return `${local[0]}***@${host[0]}***${rest}`;
}

/** `9876543210` becomes `******3210`. The last four digits stay visible. */
export function redactPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return "*".repeat(digits.length);
  return `${"*".repeat(digits.length - 4)}${digits.slice(-4)}`;
}

/** Redact visitor email addresses and phone numbers. Published company details stay visible. */
export function redactContactDetails(text: string): string {
  const withoutEmails = text.replace(EMAIL_IN_TEXT, (email) =>
    email.toLowerCase() === COMPANY_EMAIL ? email : redactEmail(email),
  );
  return withoutEmails.replace(PHONE_IN_TEXT, (phone) => {
    const digits = phone.replace(/\D/g, "");
    if (digits === COMPANY_PHONE_DIGITS) return phone;
    if (digits.length < 10 || digits.length > 15) return phone;
    return redactPhone(phone);
  });
}
