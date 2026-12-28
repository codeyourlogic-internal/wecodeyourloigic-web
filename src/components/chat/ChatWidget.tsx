"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import { useTranslation } from "react-i18next";
import { MAX_MESSAGE_LENGTH, type ChatErrorCode } from "@/lib/chat/contract";
import { confirmChatLead, sendChatMessage } from "@/lib/chat/client";
import { extractContactDetails, LEAD_ASK_BOTH, LEAD_FAILURE, LEAD_PENDING } from "@/lib/chat/lead-collection";
import { submitChatLead } from "@/lib/contact";
import { trackConversion } from "@/lib/cookies/analytics";
import { loadCurrentConversation, mergeRestoredMessages } from "@/lib/conversations/history";
import { companyInfo } from "@/data/site";
import { cn } from "@/lib/utils";

const CHAT_ERROR_TRANSLATION: Record<ChatErrorCode, string> = {
  INVALID_JSON: "chat.errors.invalidJson",
  INVALID_CONTENT_TYPE: "chat.errors.invalidContentType",
  MESSAGE_REQUIRED: "chat.errors.messageRequired",
  MESSAGE_TOO_LONG: "chat.errors.messageTooLong",
  REQUEST_TOO_LARGE: "chat.errors.requestTooLarge",
  METHOD_NOT_ALLOWED: "chat.errors.methodNotAllowed",
  RATE_LIMITED: "chat.errors.rateLimited",
  INTERNAL_ERROR: "chat.errors.internal",
};

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
};

const LINK_IN_TEXT = /https?:\/\/[^\s<>"']+|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const EMAIL_ADDRESS = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;

const LEAD_DRAFT_KEY = "cyl_chat_lead_draft";

type LeadDraftMemory = { email?: string; phone?: string };

function readStoredLeadDraft(): LeadDraftMemory {
  try {
    const raw = sessionStorage.getItem(LEAD_DRAFT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as LeadDraftMemory;
    return {
      ...(typeof parsed.email === "string" ? { email: parsed.email } : {}),
      ...(typeof parsed.phone === "string" ? { phone: parsed.phone } : {}),
    };
  } catch {
    return {};
  }
}

function writeStoredLeadDraft(draft: LeadDraftMemory): void {
  try {
    sessionStorage.setItem(LEAD_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // The in-memory draft still covers this page view.
  }
}

function clearStoredLeadDraft(): void {
  try {
    sessionStorage.removeItem(LEAD_DRAFT_KEY);
  } catch {
    // Ignore storage failures after the lead is already saved.
  }
}

const MARKDOWN_BODY_CLASS =
  "[&_p]:m-0 [&_p+p]:mt-2 [&_ul]:my-1 [&_ul]:list-disc [&_ul]:pl-4 [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:pl-4 [&_li]:my-0.5 [&_h1]:mb-1 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mb-1 [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:mb-1 [&_h3]:text-sm [&_h3]:font-semibold [&_blockquote]:my-1 [&_blockquote]:border-l-2 [&_blockquote]:border-current [&_blockquote]:pl-2 [&_pre]:my-1 [&_pre]:overflow-x-auto";

function gmailComposeUrl(email: string): string {
  return `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(email)}`;
}

/** Allows http(s) and turns a mailto address into the existing Gmail compose link. */
function safeChatUrl(url: string): string {
  const trimmed = url.trim();
  if (/^mailto:/i.test(trimmed)) {
    const address = trimmed.slice(trimmed.indexOf(":") + 1).split("?")[0];
    return EMAIL_ADDRESS.test(address) ? gmailComposeUrl(address) : "";
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return trimmed;
  } catch {
    return "";
  }
  return "";
}

/** Drops raw tags. Script and style contents are removed; other tag text is kept. */
function stripRawHtml(text: string): string {
  return text
    .replace(/<(https?:\/\/[^>\s]+)>/gi, "$1")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<\/?[A-Za-z][^>\n]*>/g, "");
}

/** Shows the real address. A Gmail compose link still displays the email address. */
function visibleLinkText(href: string): string {
  try {
    const parsed = new URL(href);
    if (parsed.protocol === "https:" && parsed.hostname === "mail.google.com") {
      return parsed.searchParams.get("to") || href;
    }
    return href;
  } catch {
    return href;
  }
}

/** Turns bare URLs and emails into Markdown links. Existing labels such as "this link" are replaced by the URL. */
export function prepareChatMarkdown(text: string): string {
  const holders: string[] = [];
  const hold = (value: string) => {
    holders.push(value);
    return `\u0000${holders.length - 1}\u0000`;
  };
  const masked = stripRawHtml(text).replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_full, _label: string, href: string) => {
    const safe = safeChatUrl(href);
    if (!safe) return _label;
    return hold(`[${visibleLinkText(safe)}](${safe})`);
  });
  const linked = masked.replace(new RegExp(LINK_IN_TEXT.source, "gi"), (raw) => {
    const visible = raw.replace(/[),.;:!?]+$/g, "");
    const trailing = raw.slice(visible.length);
    if (!visible) return raw;
    const href = /^https?:\/\//i.test(visible) ? visible : gmailComposeUrl(visible);
    return `[${visible}](${href})${trailing}`;
  });
  return linked.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => holders[Number(index)] ?? "");
}

function ChatMessageBody({ text, linkClassName }: { text: string; linkClassName: string }) {
  return (
    <ReactMarkdown
      skipHtml
      remarkPlugins={[remarkBreaks]}
      urlTransform={safeChatUrl}
      disallowedElements={["img", "script", "iframe", "object", "embed", "style", "link", "meta", "form", "input"]}
      unwrapDisallowed
      components={{
        a: ({ href, children }) => {
          const safe = typeof href === "string" ? safeChatUrl(href) : "";
          if (!safe) return <span>{children}</span>;
          return (
            <a href={safe} target="_blank" rel="noopener noreferrer" className={linkClassName}>
              {visibleLinkText(safe)}
            </a>
          );
        },
      }}
    >
      {prepareChatMarkdown(text)}
    </ReactMarkdown>
  );
}

async function finishPendingLead(
  reply: string,
  draft: LeadDraftMemory = readStoredLeadDraft(),
): Promise<{ reply: string; created: boolean; submitted: boolean }> {
  const email = draft.email;
  const phone = draft.phone;
  const withoutPending = reply.replace(LEAD_PENDING, "").trim();
  if (!email || !phone) {
    return { reply: withoutPending || LEAD_ASK_BOTH, created: false, submitted: false };
  }
  const delivered = await submitChatLead({ email, phone });
  if (!delivered.ok) return { reply: LEAD_FAILURE, created: false, submitted: false };
  const confirmed = await confirmChatLead();
  if (!confirmed.ok || confirmed.reply === LEAD_FAILURE) {
    return { reply: LEAD_FAILURE, created: false, submitted: false };
  }
  clearStoredLeadDraft();
  const done = confirmed.reply;
  return {
    reply: withoutPending ? `${withoutPending} ${done}` : done,
    created: confirmed.lead?.created === true,
    submitted: true,
  };
}

export function ChatWidget() {
  const { t } = useTranslation();
  const titleId = useId();
  const launcherRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const messageCount = useRef(0);
  const sendingRef = useRef(false);
  const leadDraftRef = useRef<LeadDraftMemory>({});
  const stickToBottomRef = useRef(true);
  const panelId = useId();

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [limitReached, setLimitReached] = useState(false);
  const [limitContact, setLimitContact] = useState({ email: companyInfo.email, phone: companyInfo.phone });
  const [leadPhase, setLeadPhase] = useState<"collecting" | "ready" | "submitted" | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    launcherRef.current?.focus();
  }, []);

  useEffect(() => {
    leadDraftRef.current = readStoredLeadDraft();
    let cancelled = false;
    void loadCurrentConversation().then((restored) => {
      if (cancelled) return;
      if (!restored.ok) {
        setError(t("chat.restoreFailed"));
        return;
      }
      setMessages((current) => mergeRestoredMessages(current, restored.messages));
      if (restored.session?.limitReached) {
        setLimitReached(true);
        setLimitContact({
          email: restored.session.contact?.email ?? companyInfo.email,
          phone: restored.session.contact?.phone ?? companyInfo.phone,
        });
      }
      setLeadPhase(restored.leadPhase);
    });
    return () => {
      cancelled = true;
    };
  }, [t]);

  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const viewport = window.visualViewport;
    if (!panel || !viewport || typeof viewport.addEventListener !== "function" || typeof window.matchMedia !== "function") return;
    const mobile = window.matchMedia("(max-width: 767px)");

    const syncToKeyboard = () => {
      if (!mobile.matches) {
        panel.style.removeProperty("height");
        panel.style.removeProperty("top");
        return;
      }
      const covered = window.innerHeight - viewport.height - viewport.offsetTop;
      if (covered > 80) {
        panel.style.top = `${viewport.offsetTop}px`;
        panel.style.height = `${viewport.height}px`;
      } else {
        panel.style.removeProperty("height");
        panel.style.removeProperty("top");
      }
    };

    syncToKeyboard();
    viewport.addEventListener("resize", syncToKeyboard);
    viewport.addEventListener("scroll", syncToKeyboard);
    return () => {
      viewport.removeEventListener("resize", syncToKeyboard);
      viewport.removeEventListener("scroll", syncToKeyboard);
      panel.style.removeProperty("height");
      panel.style.removeProperty("top");
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  const scrollListToBottom = useCallback(() => {
    const list = listRef.current;
    if (!list || !stickToBottomRef.current) return;
    list.scrollTop = list.scrollHeight;
  }, []);

  useEffect(() => {
    scrollListToBottom();
  }, [messages, sending, error, open, limitReached, scrollListToBottom]);

  useEffect(() => {
    if (!open) return;
    stickToBottomRef.current = true;
    const list = listRef.current;
    if (!list) return;
    const snapToLatest = () => {
      list.scrollTop = list.scrollHeight;
    };
    snapToLatest();
    const frame = requestAnimationFrame(snapToLatest);
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const handleListScroll = () => {
    const list = listRef.current;
    if (!list) return;
    const distanceFromBottom = list.scrollHeight - list.scrollTop - list.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 48;
  };

  const appendMessage = (role: ChatMessage["role"], text: string) => {
    messageCount.current += 1;
    setMessages((current) => [
      ...current,
      { id: `${role}-${messageCount.current}`, role, text },
    ]);
  };

  const submitMessage = async () => {
    if (sendingRef.current) return;

    const message = draft.trim();
    setError(null);

    if (!message) {
      setError(t("chat.messageRequired"));
      return;
    }

    if (message.length > MAX_MESSAGE_LENGTH) {
      setError(t("chat.messageTooLong"));
      return;
    }

    sendingRef.current = true;
    stickToBottomRef.current = true;
    setDraft("");
    appendMessage("user", message);
    setSending(true);

    try {
      const found = extractContactDetails(message);
      if (found.email) leadDraftRef.current.email = found.email;
      if (found.phone) leadDraftRef.current.phone = found.phone;
      if (found.email || found.phone) writeStoredLeadDraft(leadDraftRef.current);
      const result = await sendChatMessage(message);
      if (!result.ok) {
        const key =
          result.code === "UNKNOWN" ? "chat.errorGeneric" : CHAT_ERROR_TRANSLATION[result.code];
        setError(t(key));
        return;
      }
      if (result.session?.limitReached) {
        setLimitReached(true);
        setLimitContact({
          email: result.session.contact?.email ?? companyInfo.email,
          phone: result.session.contact?.phone ?? companyInfo.phone,
        });
      }
      if (result.lead?.pending) setLeadPhase("ready");
      else if (result.lead?.created || result.lead?.duplicate) setLeadPhase("submitted");
      let reply = result.reply;
      let created = result.lead?.created === true;
      if (result.lead?.pending || reply.includes(LEAD_PENDING)) {
        const finished = await finishPendingLead(reply, leadDraftRef.current);
        reply = finished.reply;
        created = finished.created;
        if (finished.submitted) setLeadPhase("submitted");
        if (finished.created || finished.reply !== LEAD_FAILURE) {
          if (!reply.includes(LEAD_FAILURE) && !reply.includes(LEAD_ASK_BOTH)) {
            leadDraftRef.current = {};
          }
        }
      }
      if (reply.includes(LEAD_PENDING)) {
        reply = LEAD_FAILURE;
        created = false;
      }
      if (created) {
        trackConversion("generate_lead", {
          form_id: "chat_lead",
          lead_type: "chat",
        });
      }
      appendMessage("assistant", reply);
    } catch {
      setError(t("chat.errorNetwork"));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sendingRef.current) return;
    void submitMessage();
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (sendingRef.current) return;
      void submitMessage();
    }
  };

  return (
    <div className="fixed bottom-[max(2.25rem,env(safe-area-inset-bottom,0px))] right-4 z-50 flex flex-col items-end gap-3 sm:bottom-[max(2.5rem,env(safe-area-inset-bottom,0px))] sm:right-6">
      {open && (
        <section
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-labelledby={titleId}
          aria-busy={sending}
          data-chat-panel=""
          className="flex w-full max-w-none flex-col overflow-hidden border-0 bg-white max-md:fixed max-md:inset-0 max-md:z-50 max-md:h-screen max-md:rounded-none max-md:supports-[height:100dvh]:h-dvh md:h-[min(32rem,calc(100dvh-9.5rem))] md:w-[min(24rem,calc(100vw-2rem))] md:rounded-2xl md:border md:border-zinc-200 md:shadow-2xl"
        >
          <header className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top,0px))] sm:px-4 md:py-3 md:pt-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="relative h-10 w-10 shrink-0 overflow-hidden rounded-full bg-orange-600" aria-hidden="true">
                <img
                  src="/images/chat/cyl-assistant.png"
                  alt=""
                  width={512}
                  height={512}
                  draggable={false}
                  className="absolute inset-0 h-full w-full object-cover"
                />
              </span>
              <div className="min-w-0 leading-tight">
                <h2 id={titleId} className="truncate text-sm font-semibold text-zinc-900">
                  {t("chat.title")}
                </h2>
                <p className="truncate text-xs text-zinc-500">{t("chat.subtitle")}</p>
              </div>
            </div>
            <button
              type="button"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-zinc-600 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500 md:h-8 md:w-8"
              aria-label={t("chat.close")}
              onClick={close}
            >
              <X className="h-4 w-4" />
            </button>
          </header>

          <div
            ref={listRef}
            onScroll={handleListScroll}
            className="flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto overscroll-contain px-4 py-3"
          >
            <p className="rounded-2xl bg-zinc-100 px-3 py-2 text-sm text-zinc-800">{t("chat.welcome")}</p>
            <div aria-live="polite" className="flex flex-col gap-3">
              {messages.map((message) => (
                <div
                  key={message.id}
                  className={cn(
                    "max-w-[85%] break-words rounded-2xl px-3 py-2 text-sm",
                    MARKDOWN_BODY_CLASS,
                    message.role === "user"
                      ? "self-end bg-orange-600 text-white"
                      : "self-start bg-zinc-100 text-zinc-800",
                  )}
                >
                  <ChatMessageBody
                    text={message.text}
                    linkClassName={
                      message.role === "user"
                        ? "underline break-all"
                        : "font-medium text-orange-700 underline break-all"
                    }
                  />
                </div>
              ))}
              {sending && (
                <p className="chat-typing self-start rounded-2xl bg-zinc-100 px-3 py-2.5" aria-label={t("chat.sending")}>
                  <span className="flex items-center gap-1" aria-hidden="true">
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 [animation-delay:0ms]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 [animation-delay:150ms]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-zinc-400 [animation-delay:300ms]" />
                  </span>
                </p>
              )}
            </div>
            {limitReached && (
              <p className="rounded-2xl border border-orange-200 bg-orange-50 px-3 py-2 text-sm text-zinc-800" role="status">
                {t("chat.sessionLimit")}{" "}
                {t("chat.sessionLimitEmail")}{" "}
                <a
                  href={`mailto:${limitContact.email}`}
                  className="font-medium text-orange-700 underline break-all"
                >
                  {limitContact.email}
                </a>{" "}
                {t("chat.sessionLimitCall")}{" "}
                <a
                  href={`tel:${limitContact.phone.replace(/\s/g, "")}`}
                  className="font-medium text-orange-700 underline break-all"
                >
                  {limitContact.phone}
                </a>
                .
              </p>
            )}
            {leadPhase === "ready" && (
              <p className="rounded-2xl border border-orange-200 bg-orange-50 px-3 py-2 text-sm text-zinc-800" role="status">
                {t("chat.leadReadyResume")}
              </p>
            )}
            {error && (
              <p className="text-sm text-red-500" role="alert">
                {error}
              </p>
            )}
          </div>

          <form
            onSubmit={handleSubmit}
            className="flex shrink-0 items-end gap-2 border-t border-zinc-200 bg-white p-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] [@media(max-height:400px)]:p-2"
          >
            <label htmlFor="chat-message" className="sr-only">
              {t("chat.placeholder")}
            </label>
            <textarea
              ref={inputRef}
              id="chat-message"
              name="message"
              rows={2}
              value={draft}
              disabled={sending}
              placeholder={t("chat.placeholder")}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleInputKeyDown}
              className="max-h-24 min-h-11 w-full resize-none overflow-y-auto rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 shadow-sm focus:border-orange-500 focus:outline-none focus:ring-2 focus:ring-orange-500/40 disabled:opacity-60 [@media(max-height:400px)]:max-h-11"
            />
            <button
              type="submit"
              disabled={sending}
              className="inline-flex shrink-0 items-center justify-center rounded-lg bg-orange-600 px-3 py-2 text-sm font-medium text-white hover:bg-orange-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t("chat.send")}
            </button>
          </form>
        </section>
      )}

      <button
        ref={launcherRef}
        type="button"
        className={cn(
          "relative flex h-16 w-16 items-center justify-center overflow-hidden rounded-full bg-orange-600 text-white shadow-[0_4px_14px_rgba(234,88,12,0.4)] transition-transform hover:scale-105 hover:bg-orange-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/70 focus-visible:ring-offset-2",
          open && "max-md:hidden",
        )}
        aria-label={open ? t("chat.close") : t("chat.open")}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {open ? (
          <X className="h-6 w-6" />
        ) : (
          <img
            src="/images/chat/cyl-assistant.png"
            alt=""
            width={512}
            height={512}
            draggable={false}
            className="pointer-events-none absolute inset-0 h-full w-full object-cover"
          />
        )}
      </button>
    </div>
  );
}
