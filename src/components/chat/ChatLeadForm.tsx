"use client";

import { useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { chatLeadHasErrors, validateChatLead, type ChatLeadFieldErrors } from "@/lib/chat/lead-validation";
import { idempotencyKeyForAttempt } from "@/lib/leads/idempotency";
import { cn } from "@/lib/utils";

const fieldClass =
  "w-full rounded-lg border border-zinc-300 bg-white px-4 py-3 text-sm text-zinc-900 placeholder:text-zinc-400 shadow-sm focus:outline-none focus:ring-2 focus:ring-orange-500/40 focus:border-orange-500 transition-colors";

type LeadErrors = ChatLeadFieldErrors;
type LeadNotice = { tone: "ok" | "error"; text: string };

export function ChatLeadForm() {
  const { t } = useTranslation();
  const [fieldErrors, setFieldErrors] = useState<LeadErrors>({});
  const [notice, setNotice] = useState<LeadNotice | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const attemptRef = useRef<{ key: string; fingerprint: string } | null>(null);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current) return;
    setNotice(null);

    const formData = new window.FormData(event.currentTarget);
    const name = String(formData.get("name") || "");
    const email = String(formData.get("email") || "");
    const phone = String(formData.get("phone") || "");
    const project = String(formData.get("project") || "");
    const nextErrors = validateChatLead(
      { name, email, phone, project },
      {
        name: t("chat.leadNameRequired"),
        email: t("common.validation.email"),
        phone: t("common.validation.phone"),
        project: t("chat.leadProjectRequired"),
      },
    );

    if (chatLeadHasErrors(nextErrors)) {
      setFieldErrors(nextErrors);
      return;
    }

    const fingerprint = JSON.stringify({
      name: name.trim(),
      email: email.trim(),
      phone: phone.trim(),
      project: project.trim(),
    });
    attemptRef.current = idempotencyKeyForAttempt(
      attemptRef.current,
      fingerprint,
      () => crypto.randomUUID(),
    );
    const idempotencyKey = attemptRef.current.key;

    setFieldErrors({});
    submittingRef.current = true;
    setSubmitting(true);

    void (async () => {
      try {
        const response = await fetch("/api/leads/", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            idempotencyKey,
            name,
            email,
            phone,
            requirement: project,
          }),
        });
        const payload = (await response.json()) as {
          success?: boolean;
          duplicate?: boolean;
          error?: string;
          fields?: { name?: string; email?: string; phone?: string; requirement?: string };
        };
        if (!response.ok || payload.success !== true) {
          if (payload.fields) {
            setFieldErrors({
              name: payload.fields.name,
              email: payload.fields.email,
              phone: payload.fields.phone,
              project: payload.fields.requirement,
            });
          }
          setNotice({
            tone: "error",
            text: payload.error === "SESSION_REQUIRED" ? t("chat.leadSessionRequired") : t("chat.leadFailed"),
          });
          return;
        }
        attemptRef.current = null;
        setNotice({
          tone: "ok",
          text: payload.duplicate ? t("chat.leadDuplicate") : t("chat.leadSaved"),
        });
      } catch {
        setNotice({ tone: "error", text: t("chat.leadFailed") });
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    })();
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3" noValidate>
      <h3 className="text-sm font-semibold text-zinc-800">{t("chat.leadTitle")}</h3>
      <div>
        <label htmlFor="chat-lead-name" className="mb-1.5 block text-sm font-semibold text-zinc-700">
          {t("chat.leadName")}{" "}
          <span className="text-orange-600" aria-hidden="true">
            *
          </span>
        </label>
        <input
          id="chat-lead-name"
          name="name"
          type="text"
          required
          autoComplete="name"
          aria-invalid={Boolean(fieldErrors.name)}
          aria-describedby={fieldErrors.name ? "chat-lead-name-error" : undefined}
          onChange={() => {
            setFieldErrors((prev) => ({ ...prev, name: undefined }));
            setNotice(null);
          }}
          className={cn(fieldClass, fieldErrors.name && "border-red-500 focus:ring-red-500")}
        />
        {fieldErrors.name && (
          <p id="chat-lead-name-error" className="mt-1.5 text-sm text-red-500" role="alert">
            {fieldErrors.name}
          </p>
        )}
      </div>
      <div>
        <label htmlFor="chat-lead-email" className="mb-1.5 block text-sm font-semibold text-zinc-700">
          {t("chat.leadEmail")}{" "}
          <span className="text-orange-600" aria-hidden="true">
            *
          </span>
        </label>
        <input
          id="chat-lead-email"
          name="email"
          type="email"
          required
          autoComplete="email"
          inputMode="email"
          aria-invalid={Boolean(fieldErrors.email)}
          aria-describedby={fieldErrors.email ? "chat-lead-email-error" : undefined}
          onChange={() => {
            setFieldErrors((prev) => ({ ...prev, email: undefined }));
            setNotice(null);
          }}
          className={cn(fieldClass, fieldErrors.email && "border-red-500 focus:ring-red-500")}
        />
        {fieldErrors.email && (
          <p id="chat-lead-email-error" className="mt-1.5 text-sm text-red-500" role="alert">
            {fieldErrors.email}
          </p>
        )}
      </div>
      <div>
        <label htmlFor="chat-lead-phone" className="mb-1.5 block text-sm font-semibold text-zinc-700">
          {t("chat.leadPhone")}{" "}
          <span className="font-normal text-zinc-400">({t("chat.leadOptional")})</span>
        </label>
        <input
          id="chat-lead-phone"
          name="phone"
          type="tel"
          autoComplete="tel"
          inputMode="tel"
          aria-invalid={Boolean(fieldErrors.phone)}
          aria-describedby={fieldErrors.phone ? "chat-lead-phone-error" : undefined}
          onChange={() => {
            setFieldErrors((prev) => ({ ...prev, phone: undefined }));
            setNotice(null);
          }}
          className={cn(fieldClass, fieldErrors.phone && "border-red-500 focus:ring-red-500")}
        />
        {fieldErrors.phone && (
          <p id="chat-lead-phone-error" className="mt-1.5 text-sm text-red-500" role="alert">
            {fieldErrors.phone}
          </p>
        )}
      </div>
      <div>
        <label htmlFor="chat-lead-project" className="mb-1.5 block text-sm font-semibold text-zinc-700">
          {t("chat.leadProject")}{" "}
          <span className="text-orange-600" aria-hidden="true">
            *
          </span>
        </label>
        <textarea
          id="chat-lead-project"
          name="project"
          rows={3}
          required
          aria-invalid={Boolean(fieldErrors.project)}
          aria-describedby={fieldErrors.project ? "chat-lead-project-error" : undefined}
          onChange={() => {
            setFieldErrors((prev) => ({ ...prev, project: undefined }));
            setNotice(null);
          }}
          className={cn(fieldClass, "min-h-[88px] resize-none", fieldErrors.project && "border-red-500 focus:ring-red-500")}
        />
        {fieldErrors.project && (
          <p id="chat-lead-project-error" className="mt-1.5 text-sm text-red-500" role="alert">
            {fieldErrors.project}
          </p>
        )}
      </div>
      {notice && (
        <p
          className={cn(
            "rounded-lg border px-3 py-2 text-sm",
            notice.tone === "ok"
              ? "border-emerald-200 bg-emerald-50 text-emerald-900"
              : "border-red-200 bg-red-50 text-red-700",
          )}
          role={notice.tone === "ok" ? "status" : "alert"}
        >
          {notice.text}
        </p>
      )}
      <button
        type="submit"
        disabled={submitting}
        className="inline-flex w-full items-center justify-center rounded-lg bg-orange-600 px-4 py-2.5 text-sm font-medium text-white shadow-lg shadow-orange-600/25 transition-colors hover:bg-orange-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {submitting ? t("chat.leadSending") : t("chat.leadSubmit")}
      </button>
    </form>
  );
}
