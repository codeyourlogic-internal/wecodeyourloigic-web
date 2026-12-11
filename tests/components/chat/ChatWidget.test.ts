import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, before, describe, it } from "node:test";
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
let ChatLeadForm: typeof import("@/components/chat/ChatLeadForm").ChatLeadForm;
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
  ({ ChatLeadForm } = await import("@/components/chat/ChatLeadForm"));
  ({ FloatingContactButtons } = await import("@/components/layout/FloatingContactButtons"));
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
    assert.match(dialog.className, /md:h-\[min\(32rem,calc\(100dvh-7\.5rem\)\)\]/);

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
    globalThis.fetch = async () => {
      calls += 1;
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
    globalThis.fetch = () => {
      calls += 1;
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
    globalThis.fetch = async () => {
      calls += 1;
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

describe("lead form and surrounding contact controls", () => {
  it("shows field errors and does not send a valid lead anywhere", async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(null, { status: 500 });
    };
    const host = await mount(createElement(ChatLeadForm));
    const form = host.querySelector("form");
    assert.ok(form);
    await act(async () => {
      form.requestSubmit();
    });
    assert.equal(host.querySelector("#chat-lead-name-error")?.textContent, "Please enter your name.");
    assert.equal(host.querySelector("#chat-lead-project-error")?.textContent, "Please describe your project.");
    assert.equal(calls, 0);

    const name = host.querySelector("#chat-lead-name");
    const email = host.querySelector("#chat-lead-email");
    const project = host.querySelector("#chat-lead-project");
    assert.ok(name instanceof view.HTMLInputElement);
    assert.ok(email instanceof view.HTMLInputElement);
    assert.ok(project instanceof view.HTMLTextAreaElement);
    name.value = "Ada";
    email.value = "not-an-email";
    project.value = "A CRM";
    await act(async () => {
      form.requestSubmit();
    });
    assert.ok(host.querySelector("#chat-lead-email-error"));
    assert.equal(calls, 0);

    email.value = "ada@example.com";
    await act(async () => {
      form.requestSubmit();
    });
    assert.equal(host.querySelector("[role='status']")?.textContent, "Lead delivery is not connected yet. Nothing was sent.");
    assert.equal(calls, 0);
  });

  it("keeps the WhatsApp and phone links pointed at the published contact details", async () => {
    const host = await mount(createElement(FloatingContactButtons));
    const whatsapp = host.querySelector("a[href^='https://wa.me/']");
    const phone = host.querySelector("a[href^='tel:']");
    assert.equal(whatsapp?.getAttribute("href"), companyInfo.whatsapp.url);
    assert.equal(phone?.getAttribute("href"), "tel:+919241249929");
  });

  it("keeps the cookie banner stacked above the chat widget", () => {
    const banner = readFileSync(new URL("../../../src/components/cookies/CookieConsent.tsx", import.meta.url), "utf8");
    const widget = readFileSync(new URL("../../../src/components/chat/ChatWidget.tsx", import.meta.url), "utf8");
    assert.equal(banner.includes("z-[100]"), true);
    assert.equal(widget.includes("z-50"), true);
  });
});
