import { companyInfo } from "@/data/site";
import { normalizeContactText } from "@/lib/chat/direct-contact";

/**
 * A visitor who names one thing to build, without asking for the catalog,
 * the price, or the timeline. "I want a website and an app" is not this.
 */
const ASKS_FOR_A_LIST =
  /\b(?:types?|kinds?|options|list|features?|modules?|steps?|process|compare|comparison|examples?|which services|what do you (?:offer|build|provide|develop))\b/;

const ASKS_FOR_SCOPE =
  /\b(?:how long|how much time|how soon|timelines?|durations?|time will it take|will it take|pric\w*|costs?|quotes?|quotations?|budgets?|fees?|how much)\b/;

const WANTS_ONE_BUILT =
  /^(?:i want|i need|we want|we need|looking for|can you build|can you develop|can you make|please build|please develop)\b/;

type ServiceBrief = {
  re: RegExp;
  line: string;
  ask: string;
  path: string;
};

const SERVICES: readonly ServiceBrief[] = [
  {
    re: /\b(?:e-?commerce|woocommerce|online stores?|online shops?)\b/,
    line: "We build online stores, from a quick WooCommerce setup to a custom shop.",
    ask: "What should the store sell?",
    path: "/services/woocommerce/",
  },
  {
    re: /\b(?:mobile|ios|android)\b|\b(?:an?|the) (?:apps?|applications?)\b/,
    line: "We build native and cross-platform apps for iOS and Android.",
    ask: "What should the app do?",
    path: "/services/mobile-development/",
  },
  {
    re: /\b(?:websites?|web ?apps?|web applications?|web development)\b/,
    line: "We build websites and web applications, from a marketing site to a larger platform.",
    ask: "What should the website do?",
    path: "/services/web-development/",
  },
];

/** A few lines and one link. Null when the visitor asked for more than one service or for the list. */
export function briefServiceReply(message: string): string | null {
  const text = normalizeContactText(message);
  if (
    !text ||
    text.split(" ").length > 8 ||
    /\b(?:crms?|erps?|blockchains?|devops|machine learning)\b/.test(text) ||
    ASKS_FOR_A_LIST.test(text) ||
    ASKS_FOR_SCOPE.test(text) ||
    !WANTS_ONE_BUILT.test(text)
  ) {
    return null;
  }
  const matches = SERVICES.filter((service) => service.re.test(text));
  if (matches.length !== 1) return null;
  const service = matches[0];
  return `${service.line} ${service.ask} You can read more at ${companyInfo.url}${service.path}.`;
}
