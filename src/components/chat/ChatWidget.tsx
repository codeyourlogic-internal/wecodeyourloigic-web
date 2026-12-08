"use client";

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { MessageCircle, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ChatLeadForm } from "@/components/chat/ChatLeadForm";
import { MAX_MESSAGE_LENGTH, type ChatErrorCode, type ChatSessionContact } from "@/lib/chat/contract";
import { sendChatMessage } from "@/lib/chat/client";
import { loadCurrentConversation, mergeRestoredMessages } from "@/lib/conversations/history";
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

export function ChatWidget() {
  const { t } = useTranslation();
  const titleId = useId();
  const launcherRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const messageCount = useRef(0);
  const sendingRef = useRef(false);
  const stickToBottomRef = useRef(true);
  const panelId = useId();

  const [open, setOpen] = useState(false);
  const [showLead, setShowLead] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [limitReached, setLimitReached] = useState(false);
  const [limitContact, setLimitContact] = useState<ChatSessionContact | null>(null);

  const close = useCallback(() => {
    setOpen(false);
    launcherRef.current?.focus();
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadCurrentConversation().then((restored) => {
      if (cancelled) return;
      setMessages((current) => mergeRestoredMessages(current, restored));
    });
    return () => {
      cancelled = true;
    };
  }, []);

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
    if (!showLead) return;
    stickToBottomRef.current = true;
    scrollListToBottom();
  }, [showLead, scrollListToBottom]);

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
    if (sendingRef.current || limitReached) return;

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
      const result = await sendChatMessage(message);
      if (!result.ok) {
        const key =
          result.code === "UNKNOWN" ? "chat.errorGeneric" : CHAT_ERROR_TRANSLATION[result.code];
        setError(t(key));
        return;
      }
      if (result.session?.limitReached) {
        setLimitReached(true);
        if (result.session.contact) setLimitContact(result.session.contact);
      }
      appendMessage("assistant", result.reply);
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
    <div className="fixed bottom-5 right-4 z-50 flex flex-col items-end gap-3 sm:bottom-6 sm:right-6">
      {open && (
        <section
          id={panelId}
          role="dialog"
          aria-labelledby={titleId}
          aria-busy={sending}
          className="mb-[6.75rem] flex w-[min(24rem,calc(100vw-2rem))] max-h-[min(32rem,calc(100dvh-12.75rem))] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl"
        >
          <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 px-3 py-2 sm:px-4 sm:py-3">
            <h2 id={titleId} className="text-sm font-semibold text-zinc-900">
              {t("chat.title")}
            </h2>
            <div className="flex min-w-0 items-center gap-1">
              <button
                type="button"
                className="inline-flex max-w-44 items-center rounded-md border border-orange-600 bg-orange-600 px-2.5 py-1 text-left text-xs font-semibold leading-snug text-white shadow-sm hover:bg-orange-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500 sm:max-w-none"
                aria-expanded={showLead}
                aria-controls={panelId}
                onClick={() => setShowLead((current) => !current)}
              >
                {showLead ? t("chat.leadClose") : t("chat.leadOpen")}
              </button>
              <button
                type="button"
                className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-600 hover:bg-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500"
                aria-label={t("chat.close")}
                onClick={close}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </header>

          <div
            ref={listRef}
            onScroll={handleListScroll}
            className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 py-3"
          >
            <p className="rounded-2xl bg-zinc-100 px-3 py-2 text-sm text-zinc-800">{t("chat.welcome")}</p>
            <div aria-live="polite" className="flex flex-col gap-3">
              {messages.map((message) => (
                <div
                  key={message.id}
                  className={cn(
                    "max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm",
                    message.role === "user"
                      ? "self-end bg-orange-600 text-white"
                      : "self-start bg-zinc-100 text-zinc-800",
                  )}
                >
                  {message.text}
                </div>
              ))}
              {sending && (
                <p className="self-start rounded-2xl bg-zinc-100 px-3 py-2 text-sm text-zinc-500">
                  {t("chat.sending")}
                </p>
              )}
            </div>
            {limitReached && limitContact && (
              <p className="rounded-2xl border border-orange-200 bg-orange-50 px-3 py-2 text-sm text-zinc-800" role="status">
                {t("chat.sessionLimit")}{" "}
                <a className="font-medium text-orange-700 underline" href={`mailto:${limitContact.email}`}>
                  {limitContact.email}
                </a>
                {", "}
                {t("chat.sessionLimitCall")}{" "}
                <a className="font-medium text-orange-700 underline" href={`tel:${limitContact.phone.replace(/\s/g, "")}`}>
                  {limitContact.phone}
                </a>
                {" or "}
                {t("chat.sessionLimitContact")}
              </p>
            )}
            {error && (
              <p className="text-sm text-red-500" role="alert">
                {error}
              </p>
            )}
            {showLead && <ChatLeadForm />}
          </div>

          <form onSubmit={handleSubmit} className="flex shrink-0 items-end gap-2 border-t border-zinc-200 p-3 [@media(max-height:400px)]:p-2">
            <label htmlFor="chat-message" className="sr-only">
              {t("chat.placeholder")}
            </label>
            <textarea
              ref={inputRef}
              id="chat-message"
              name="message"
              rows={2}
              value={draft}
              disabled={sending || limitReached}
              placeholder={t("chat.placeholder")}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleInputKeyDown}
              className="max-h-24 min-h-11 w-full resize-none overflow-y-auto rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 shadow-sm focus:border-orange-500 focus:outline-none focus:ring-2 focus:ring-orange-500/40 disabled:opacity-60 [@media(max-height:400px)]:max-h-11"
            />
            <button
              type="submit"
              disabled={sending || limitReached}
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
        className="flex h-12 w-12 items-center justify-center rounded-full bg-orange-600 text-white shadow-[0_4px_14px_rgba(234,88,12,0.4)] transition-transform hover:scale-105 hover:bg-orange-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-500/70 focus-visible:ring-offset-2"
        aria-label={open ? t("chat.close") : t("chat.open")}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {open ? <X className="h-5 w-5" /> : <MessageCircle className="h-5 w-5" />}
      </button>
    </div>
  );
}
