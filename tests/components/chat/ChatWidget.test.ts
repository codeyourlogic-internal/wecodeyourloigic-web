import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { companyInfo } from "@/data/site";
import { STUB_REPLY } from "@/lib/chat/contract";

const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", {
  url: "http://localhost/",
  pretendToBeVisual: true,
});

const view = dom.window;

function installGlobal(name: string, value: unknown) {
  const current = Object.getOwnPropertyDescriptor(globalThis, name);
  if (current && !current.configurable && !current.writable) return;
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

installGlobal("window", view);
installGlobal("document", view.document);
installGlobal("HTMLElement", view.HTMLElement);
installGlobal("Element", view.Element);
installGlobal("Node", view.Node);
installGlobal("DocumentFragment", view.DocumentFragment);
installGlobal("SVGElement", view.SVGElement);
installGlobal("MutationObserver", view.MutationObserver);
installGlobal("getComputedStyle", view.getComputedStyle.bind(view));
installGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
  setTimeout(() => callback(Date.now()), 0),
);
installGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
installGlobal("IS_REACT_ACT_ENVIRONMENT", true);

type Act = typeof import("react").act;
type CreateElement = typeof import("react").createElement;

let act: Act;
let createElement: CreateElement;
let createRoot: (container: Element) => Root;
let ChatWidget: typeof import("@/components/chat/ChatWidget").ChatWidget;
let FloatingContactButtons: typeof import("@/components/layout/FloatingContactButtons").FloatingContactButtons;

let root: Root | undefined;
const originalFetch = globalThis.fetch;

before(async () => {
  const react = await import("react");
  const reactDom = await import("react-dom/client");
  act = react.act;
  createElement = react.createElement;
  createRoot = reactDom.createRoot;
  const i18n = (await import("@/lib/i18n/client")).default;
  await new Promise<void>((resolve) => {
    if (i18n.isInitialized) {
      resolve();
      return;
    }
    i18n.on("initialized", () => resolve());
  });
  ({ ChatWidget } = await import("@/components/chat/ChatWidget"));
  ({ FloatingContactButtons } = await import("@/components/layout/FloatingContactButtons"));
});

beforeEach(() => {
  globalThis.fetch = async (input, init) => {
    if (requestUrl(input).includes("/api/conversations/current")) return conversationRestoreResponse();
    return originalFetch(input, init);
  };
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = undefined;
  }
  document.body.replaceChildren();
});

async function mount(node: ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(node);
  });
  return host;
}

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = Object.getPrototypeOf(element) as object;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new view.Event("input", { bubbles: true }));
}

function byLabel(label: string) {
  return [...document.querySelectorAll("button")].find(
    (button) => button.getAttribute("aria-label") === label || button.textContent?.trim() === label,
  );
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isChatPost(input: RequestInfo | URL, init?: RequestInit): boolean {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  return method === "POST" && requestUrl(input).includes("/api/chat");
}

function conversationRestoreResponse(
  messages: Array<{ id: string; role: "visitor" | "assistant"; text: string }> = [],
  session?: { used: number; remaining: number; limitReached: boolean },
  leadPhase: "collecting" | "ready" | "submitted" | null = null,
): Response {
  return Response.json({
    success: true,
    messages,
    generation: "generation-1",
    leadPhase,
    session: session
      ? {
          limit: 20,
          used: session.used,
          remaining: session.remaining,
          limitReached: session.limitReached,
          ...(session.limitReached
            ? { contact: { email: companyInfo.email, phone: companyInfo.phone, path: "/contact/" } }
            : {}),
        }
      : { limit: 20, used: 0, remaining: 20, limitReached: false },
  });
}

describe("ChatWidget behaviour", () => {
  it("opens onto the message field, closes from the header, and restores the launcher on Escape", async () => {
    await mount(createElement(ChatWidget));
    const launcher = byLabel("Open chat");
    assert.ok(launcher);

    await act(async () => {
      launcher.click();
    });

    const dialog = document.querySelector("[role='dialog']");
    const input = document.querySelector("#chat-message");
    assert.ok(dialog);
    assert.equal(document.activeElement, input);
    assert.equal(launcher.getAttribute("aria-expanded"), "true");
    assert.match(dialog.querySelector("header")?.className ?? "", /shrink-0/);
    assert.match(dialog.querySelector("form")?.className ?? "", /shrink-0/);
    assert.match(dialog.querySelector(".overflow-y-auto")?.className ?? "", /overflow-y-auto/);
    assert.equal(dialog.querySelector("h2")?.textContent, "CYL Assistant");
    assert.match(dialog.textContent ?? "", /Your ideas, our expertise\./);
    assert.match(dialog.className, /max-md:fixed/);
    assert.match(dialog.className, /max-md:inset-0/);
    assert.match(dialog.className, /max-md:h-screen/);
    assert.match(dialog.className, /h-dvh/);
    assert.match(dialog.className, /md:rounded-2xl/);
    assert.match(dialog.className, /md:h-\[min\(32rem,calc\(100dvh-9\.5rem\)\)\]/);

    await act(async () => {
      view.dispatchEvent(new view.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });

    assert.equal(document.querySelector("[role='dialog']"), null);
    assert.equal(document.activeElement, byLabel("Open chat"));

    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const headerClose = document.querySelector("[role='dialog'] button[aria-label='Close chat']");
    assert.ok(headerClose);
    await act(async () => {
      (headerClose as HTMLButtonElement).click();
    });
    assert.equal(document.querySelector("[role='dialog']"), null);
    assert.equal(document.activeElement?.getAttribute("aria-label"), "Open chat");
  });

  it("blocks an empty message and shows the assistant reply after a valid send", async () => {
    let calls = 0;
    globalThis.fetch = async (input, init) => {
      if (requestUrl(input).includes("/api/conversations/current")) return conversationRestoreResponse();
      if (isChatPost(input, init)) calls += 1;
      return Response.json({ success: true, reply: STUB_REPLY });
    };
    await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });

    const send = byLabel("Send");
    assert.ok(send);
    await act(async () => {
      send.click();
    });
    assert.equal(calls, 0);
    assert.equal(document.querySelector("[role='alert']")?.textContent, "Enter a message before sending.");

    const blank = document.querySelector("#chat-message");
    assert.ok(blank instanceof view.HTMLTextAreaElement);
    await act(async () => {
      setNativeValue(blank, "   ");
    });
    await act(async () => {
      send.click();
    });
    assert.equal(calls, 0);
    assert.equal(document.querySelector("[role='alert']")?.textContent, "Enter a message before sending.");

    const input = document.querySelector("#chat-message");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    await act(async () => {
      setNativeValue(input, "Hello there");
    });
    await act(async () => {
      send.click();
    });

    assert.equal(calls, 1);
    assert.equal([...document.querySelectorAll("p")].some((node) => node.textContent === "Hello there"), true);
    assert.equal([...document.querySelectorAll("p")].some((node) => node.textContent === STUB_REPLY), true);
    assert.equal(send.disabled, false);
    assert.equal(input.disabled, false);
  });

  it("asks for email and phone in the widget after a connect request", async () => {
    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/conversations/current")) {
        return Response.json({ success: true, messages: [] });
      }
      return Response.json({
        success: true,
        reply: "Please share your email address and phone number so our team can contact you.",
      });
    };
    await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const input = document.querySelector("#chat-message");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    await act(async () => {
      setNativeValue(input, "connect");
    });
    await act(async () => {
      byLabel("Send")?.click();
    });
    assert.match(document.body.textContent ?? "", /email address and phone number/);
    assert.equal((document.body.textContent ?? "").includes("could not send"), false);
    assert.equal(document.querySelector("form#chat-lead-form, #chat-lead-email"), null);
  });

  it("shows the thank-you message after the widget finishes a pending lead", async () => {
    const previousKey = process.env.NEXT_PUBLIC_FORM_ACCESS_KEY;
    process.env.NEXT_PUBLIC_FORM_ACCESS_KEY = "test-form-access-key";
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/conversations/current")) {
        return Response.json({ success: true, messages: [] });
      }
      if (url.includes("web3forms.com")) {
        return Response.json({ success: true });
      }
      if (url.includes("/api/chat/lead")) {
        return Response.json({
          success: true,
          reply: "Thank you. Our team has your email and phone number and will contact you.",
          lead: { created: true, duplicate: false },
        });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as { message?: string };
      if (payload.message === "connect") {
        return Response.json({
          success: true,
          reply: "Please share your email address and phone number so our team can contact you.",
        });
      }
      if (payload.message?.includes("@")) {
        return Response.json({ success: true, reply: "Please share your phone number." });
      }
      return Response.json({
        success: true,
        reply: "Sending your details now.",
        lead: { created: false, duplicate: false, pending: true },
      });
    };
    try {
      await mount(createElement(ChatWidget));
      await act(async () => {
        byLabel("Open chat")?.click();
      });
      const input = document.querySelector("#chat-message");
      assert.ok(input instanceof view.HTMLTextAreaElement);
      for (const message of ["connect", "visitor@example.com", "9876543210"]) {
        await act(async () => {
          setNativeValue(input, message);
        });
        await act(async () => {
          byLabel("Send")?.click();
        });
      }
      const text = document.body.textContent ?? "";
      assert.match(text, /Thank you/);
      assert.equal(text.includes("Sending your details now."), false);
      assert.equal(text.includes("delivery is not confirmed"), false);
    } finally {
      if (previousKey === undefined) delete process.env.NEXT_PUBLIC_FORM_ACCESS_KEY;
      else process.env.NEXT_PUBLIC_FORM_ACCESS_KEY = previousKey;
    }
  });

  it("keeps the retry notice when pending lead delivery fails", async () => {
    const previousKey = process.env.NEXT_PUBLIC_FORM_ACCESS_KEY;
    process.env.NEXT_PUBLIC_FORM_ACCESS_KEY = "test-form-access-key";
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/conversations/current")) {
        return Response.json({ success: true, messages: [] });
      }
      if (url.includes("web3forms.com")) {
        return Response.json({ success: false }, { status: 500 });
      }
      const payload = JSON.parse(String(init?.body ?? "{}")) as { message?: string };
      if (payload.message === "connect") {
        return Response.json({
          success: true,
          reply: "Please share your email address and phone number so our team can contact you.",
        });
      }
      return Response.json({
        success: true,
        reply: "Sending your details now.",
        lead: { created: false, duplicate: false, pending: true },
      });
    };
    try {
      await mount(createElement(ChatWidget));
      await act(async () => {
        byLabel("Open chat")?.click();
      });
      const input = document.querySelector("#chat-message");
      assert.ok(input instanceof view.HTMLTextAreaElement);
      for (const message of ["connect", "visitor@example.com 9876543210"]) {
        await act(async () => {
          setNativeValue(input, message);
        });
        await act(async () => {
          byLabel("Send")?.click();
        });
      }
      const text = document.body.textContent ?? "";
      assert.match(text, /could not send/);
      assert.match(text, /delivery is not confirmed/);
      assert.equal(text.includes("Thank you. Our team has your email"), false);
    } finally {
      if (previousKey === undefined) delete process.env.NEXT_PUBLIC_FORM_ACCESS_KEY;
      else process.env.NEXT_PUBLIC_FORM_ACCESS_KEY = previousKey;
    }
  });

  it("turns a website address in a reply into a link", async () => {
    globalThis.fetch = async () =>
      Response.json({ success: true, reply: "The website for CodeYourLogic is https://codeyourlogic.com/." });
    await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const input = document.querySelector("#chat-message");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    await act(async () => {
      setNativeValue(input, "What is your website?");
    });
    await act(async () => {
      byLabel("Send")?.click();
    });
    const link = document.querySelector("a[href='https://codeyourlogic.com/']");
    assert.equal(link?.textContent, "https://codeyourlogic.com/");
    assert.equal(link?.getAttribute("target"), "_blank");
  });

  it("opens an email address in Gmail", async () => {
    globalThis.fetch = async () =>
      Response.json({ success: true, reply: "Email us at contact@codeyourlogic.com." });
    await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const input = document.querySelector("#chat-message");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    await act(async () => {
      setNativeValue(input, "How can I email you?");
    });
    await act(async () => {
      byLabel("Send")?.click();
    });
    const link = document.querySelector("a[href^='https://mail.google.com/mail/']");
    assert.equal(link?.textContent, "contact@codeyourlogic.com");
    assert.equal(
      link?.getAttribute("href"),
      "https://mail.google.com/mail/?view=cm&fs=1&to=contact%40codeyourlogic.com",
    );
    assert.equal(link?.getAttribute("target"), "_blank");
  });

  async function sendReply(reply: string) {
    globalThis.fetch = async () => Response.json({ success: true, reply });
    await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const input = document.querySelector("#chat-message");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    await act(async () => {
      setNativeValue(input, "Show the formatting");
    });
    await act(async () => {
      byLabel("Send")?.click();
    });
  }

  it("shows the website address instead of a this-link label", async () => {
    await sendReply(
      "You can find CodeYourLogic on Facebook at [this link](https://www.facebook.com/profile.php?id=61591846175078).",
    );
    const link = document.querySelector("a[href='https://www.facebook.com/profile.php?id=61591846175078']");
    assert.equal(link?.textContent, "https://www.facebook.com/profile.php?id=61591846175078");
    assert.equal(document.body.textContent?.includes("this link"), false);
  });

  it("renders bold, headings, and lists without showing Markdown markers", async () => {
    await sendReply("# Our Services\n\n**Mobile Development**\n\n- Web Development\n\n1. Discovery\n2. Build");
    const dialog = document.querySelector("[role='dialog']");
    assert.equal(dialog?.querySelector("h1")?.textContent, "Our Services");
    assert.equal(dialog?.querySelector("strong")?.textContent, "Mobile Development");
    assert.equal(dialog?.querySelector("ul li")?.textContent, "Web Development");
    assert.deepEqual(
      [...(dialog?.querySelectorAll("ol li") ?? [])].map((item) => item.textContent),
      ["Discovery", "Build"],
    );
    assert.equal(dialog?.textContent?.includes("**"), false);
    assert.equal(dialog?.textContent?.includes("# Our"), false);
  });

  it("keeps a short plain reply as a paragraph", async () => {
    await sendReply("We build websites for growing teams.");
    const dialog = document.querySelector("[role='dialog']");
    assert.equal(dialog?.querySelector("h1"), null);
    assert.equal(dialog?.querySelector("ul"), null);
    assert.match(dialog?.textContent ?? "", /We build websites for growing teams\./);
  });

  it("does not interpret raw HTML from the model", async () => {
    await sendReply("<script>alert(1)</script><strong>Nope</strong>");
    const dialog = document.querySelector("[role='dialog']");
    assert.equal(dialog?.querySelector("script"), null);
    assert.equal(dialog?.querySelector("strong"), null);
    assert.match(dialog?.textContent ?? "", /Nope/);
    assert.equal(dialog?.textContent?.includes("alert(1)"), false);
    assert.equal(dialog?.textContent?.includes("<script>"), false);
    assert.equal(dialog?.textContent?.includes("<strong>"), false);
  });

  it("ignores a second click and a second Enter while the first request is pending", async () => {
    let calls = 0;
    let release: ((response: Response) => void) | undefined;
    globalThis.fetch = (input, init) => {
      if (requestUrl(input).includes("/api/conversations/current")) {
        return Promise.resolve(conversationRestoreResponse());
      }
      if (isChatPost(input, init)) calls += 1;
      return new Promise((resolve) => {
        release = resolve;
      });
    };
    await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const input = document.querySelector("#chat-message");
    const send = byLabel("Send");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    assert.ok(send);
    await act(async () => {
      setNativeValue(input, "Only once");
    });
    await act(async () => {
      send.click();
    });
    await act(async () => {
      send.click();
      input.dispatchEvent(new view.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });

    assert.equal(calls, 1);
    assert.equal(send.disabled, true);
    assert.equal(input.disabled, true);
    assert.equal(document.querySelector("[role='dialog']")?.getAttribute("aria-busy"), "true");
    const typing = document.querySelector(".chat-typing");
    assert.ok(typing);
    assert.equal(typing.getAttribute("aria-label"), "Sending...");
    assert.equal(typing.textContent?.includes("Sending"), false);
    assert.equal([...document.querySelectorAll("p")].filter((node) => node.textContent === "Only once").length, 1);

    await act(async () => {
      release?.(Response.json({ success: true, reply: STUB_REPLY }));
    });
    assert.equal([...document.querySelectorAll("p")].filter((node) => node.textContent === "Only once").length, 1);
    assert.equal(send.disabled, false);
    assert.equal(document.querySelector("[role='dialog']")?.getAttribute("aria-busy"), "false");
  });

  it("lets the visitor send again after success and after a network failure", async () => {
    const replies: Array<"fail" | "ok"> = ["ok"];
    globalThis.fetch = async () => {
      const next = replies.shift() ?? "ok";
      if (next === "fail") throw new TypeError("offline");
      return Response.json({ success: true, reply: STUB_REPLY });
    };
    await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const input = document.querySelector("#chat-message");
    const send = byLabel("Send");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    assert.ok(send);

    await act(async () => {
      setNativeValue(input, "First");
    });
    await act(async () => {
      send.click();
    });
    assert.equal([...document.querySelectorAll("p")].some((node) => node.textContent === STUB_REPLY), true);

    await act(async () => {
      setNativeValue(input, "Second");
    });
    replies.push("fail");
    await act(async () => {
      send.click();
    });
    assert.equal(
      document.querySelector("[role='alert']")?.textContent,
      "Could not reach the server. Check your connection and try again.",
    );
    assert.equal(send.disabled, false);

    await act(async () => {
      setNativeValue(input, "Third");
    });
    await act(async () => {
      send.click();
    });
    assert.equal([...document.querySelectorAll("p")].filter((node) => node.textContent === STUB_REPLY).length, 2);
    assert.equal([...document.querySelectorAll("p")].filter((node) => node.textContent === "Third").length, 1);
  });

  it("does not send on Shift+Enter", async () => {
    let calls = 0;
    globalThis.fetch = async (input, init) => {
      if (requestUrl(input).includes("/api/conversations/current")) return conversationRestoreResponse();
      if (isChatPost(input, init)) calls += 1;
      return Response.json({ success: true, reply: STUB_REPLY });
    };
    await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const input = document.querySelector("#chat-message");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    await act(async () => {
      setNativeValue(input, "Line");
      input.dispatchEvent(
        new view.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    assert.equal(calls, 0);
    assert.equal(input.value, "Line");
  });
});

describe("surrounding contact controls", () => {
  it("keeps the WhatsApp and phone links pointed at the published contact details", async () => {
    const host = await mount(createElement(FloatingContactButtons));
    const whatsapp = host.querySelector("a[href^='https://wa.me/']");
    const phone = host.querySelector("a[href^='tel:']");
    assert.equal(whatsapp?.getAttribute("href"), companyInfo.whatsapp.url);
    assert.equal(phone?.getAttribute("href"), "tel:+919241249929");
  });

  it("shows official company contact details when a chat response reaches the limit", async () => {
    globalThis.fetch = async (input) => {
      if (requestUrl(input).includes("/api/conversations/current")) return conversationRestoreResponse();
      return Response.json({
        success: true,
        reply: "This chat has reached its limit. Please share your email address and phone number so our team can contact you.",
        session: {
          limit: 20,
          used: 20,
          remaining: 0,
          limitReached: true,
          contact: { email: companyInfo.email, phone: companyInfo.phone, path: "/contact/" },
        },
      });
    };
    const host = await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const input = document.querySelector("#chat-message");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    await act(async () => {
      setNativeValue(input, "What services do you provide?");
    });
    await act(async () => {
      byLabel("Send")?.click();
    });
    const text = document.body.textContent ?? "";
    assert.match(text, /This chat has reached its limit/);
    assert.equal(text.includes(companyInfo.email), true);
    assert.equal(text.includes(companyInfo.phone), true);
    assert.equal(host.querySelector(`a[href="mailto:${companyInfo.email}"]`)?.textContent, companyInfo.email);
    assert.equal(
      host.querySelector(`a[href="tel:${companyInfo.phone.replace(/\s/g, "")}"]`)?.textContent,
      companyInfo.phone,
    );
  });

  it("restores a non-empty transcript, the chat limit, and a ready lead phase", async () => {
    globalThis.fetch = async (input) => {
      if (requestUrl(input).includes("/api/conversations/current")) {
        return conversationRestoreResponse(
          [
            { id: "1", role: "visitor", text: "Please contact me" },
            { id: "2", role: "assistant", text: "Sending your details now." },
          ],
          { used: 20, remaining: 0, limitReached: true },
          "ready",
        );
      }
      return Response.json({ success: true, reply: "unused" });
    };
    const host = await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    const text = document.body.textContent ?? "";
    assert.match(text, /Please contact me/);
    assert.match(text, /Sending your details now/);
    assert.match(text, /This chat has reached its limit/);
    assert.match(text, /delivery is not confirmed/);
    assert.equal(text.includes(companyInfo.email), true);
    assert.equal(text.includes(companyInfo.phone), true);
    assert.equal(host.querySelector(`a[href="mailto:${companyInfo.email}"]`)?.textContent, companyInfo.email);
    assert.equal(
      host.querySelector(`a[href="tel:${companyInfo.phone.replace(/\s/g, "")}"]`)?.textContent,
      companyInfo.phone,
    );
    assert.equal(text.includes("Thank you. Our team has your email"), false);
    const input = document.querySelector("#chat-message");
    assert.ok(input instanceof view.HTMLTextAreaElement);
    assert.equal(input.disabled, false);
  });

  it("shows a recoverable error when conversation restore fails", async () => {
    globalThis.fetch = async (input) => {
      if (requestUrl(input).includes("/api/conversations/current")) {
        return Response.json({ success: false }, { status: 500 });
      }
      return Response.json({ success: true, reply: "unused" });
    };
    await mount(createElement(ChatWidget));
    await act(async () => {
      byLabel("Open chat")?.click();
    });
    assert.match(document.body.textContent ?? "", /previous chat could not be restored/);
    assert.equal(document.body.textContent?.includes("Please contact me"), false);
  });

  it("keeps the cookie banner stacked above the chat widget", () => {
    const banner = readFileSync(new URL("../../../src/components/cookies/CookieConsent.tsx", import.meta.url), "utf8");
    const widget = readFileSync(new URL("../../../src/components/chat/ChatWidget.tsx", import.meta.url), "utf8");
    assert.equal(banner.includes("z-[100]"), true);
    assert.equal(widget.includes("z-50"), true);
  });
});
