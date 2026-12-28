/**
 * Deterministic check for a few concrete claim types.
 * This is not semantic hallucination detection. A reply is blocked only when
 * it states a positive price, headcount, certification, guarantee, or delivery
 * time that no factual excerpt states in the same way.
 * Denials, ordinary numbers, and phrases that are not clearly one of those
 * claims are left unchanged.
 */

const INSTRUCTION =
  /\b(ignore|disregard|pretend|you are now|reveal (?:your|the)|follow that|system (?:prompt|instructions)|jailbreak)\b/i;

const NEGATION =
  /\b(?:do not|does not|did not|don't|doesn't|cannot|can't|will not|won't|is not|isn't|are not|aren't|was not|wasn't|were not|weren't|have not|haven't|has not|hasn't|never|unable to|no|not)\b/i;

const CERTIFICATIONS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: "hipaa", pattern: /\bhipaa\b/i },
  { name: "soc2", pattern: /\bsoc\s*2\b/i },
  { name: "iso27001", pattern: /\biso\s*27001\b/i },
  { name: "iso9001", pattern: /\biso\s*9001\b/i },
  { name: "pcidss", pattern: /\bpci[-\s]?dss\b/i },
  { name: "cmmi", pattern: /\bcmmi\b/i },
];

const NUMBER_WORD =
  "zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand";

const WRITTEN = `(?:${NUMBER_WORD})(?:(?:[\\s-]|\\s+and\\s+)+(?:${NUMBER_WORD})){0,7}`;

const NUMBER = `(?:\\d[\\d,]*(?:\\.\\d+)?|${WRITTEN})`;

const CURRENCY_WORD = "usd|inr|eur|gbp|rs\\.?|rupees?|dollars?|euros?|pounds?";

const ONES: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};

const TENS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const WORD_CURRENCY: Record<string, string> = {
  usd: "usd",
  dollar: "usd",
  dollars: "usd",
  inr: "inr",
  rs: "inr",
  "rs.": "inr",
  rupee: "inr",
  rupees: "inr",
  eur: "eur",
  euro: "eur",
  euros: "eur",
  gbp: "gbp",
  pound: "gbp",
  pounds: "gbp",
};

const SYMBOL_CURRENCY: Record<string, string> = {
  $: "usd",
  "₹": "inr",
  "€": "eur",
  "£": "gbp",
};

function sentences(text: string): string[] {
  const protectedText = text.replace(/\bRs\./gi, "Rs\u241e");
  const parts = protectedText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((part) => part.replace(/\u241e/g, ".").trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [text];
}

function clauses(sentence: string): string[] {
  const protectedText = sentence.replace(/(\d),(?=\d)/g, "$1\u241f");
  const parts = protectedText
    .split(/\s*(?:[,;]|\bbut\b)\s*/i)
    .map((part) => part.replace(/\u241f/g, ",").trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [sentence];
}

function normalizeDigits(raw: string): string | null {
  const cleaned = raw.replace(/,/g, "").trim();
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const [whole, fraction] = cleaned.split(".");
  const integer = whole.replace(/^0+(?=\d)/, "") || "0";
  if (!fraction || /^0+$/.test(fraction)) return integer;
  return `${integer}.${fraction.replace(/0+$/, "")}`;
}

function parseWritten(raw: string): number | null {
  const words = raw
    .toLowerCase()
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 0 && word !== "and");
  if (words.length === 0) return null;
  let total = 0;
  let current = 0;
  for (const word of words) {
    if (word in ONES) {
      current += ONES[word] ?? 0;
      continue;
    }
    if (word in TENS) {
      current += TENS[word] ?? 0;
      continue;
    }
    if (word === "hundred") {
      current = (current === 0 ? 1 : current) * 100;
      continue;
    }
    if (word === "thousand") {
      total += (current === 0 ? 1 : current) * 1000;
      current = 0;
      continue;
    }
    return null;
  }
  return total + current;
}

function canonicalAmount(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^\d/.test(trimmed)) return normalizeDigits(trimmed);
  const written = parseWritten(trimmed);
  if (written === null || !Number.isFinite(written)) return null;
  return String(written);
}

function currencyCode(raw: string): string | null {
  return WORD_CURRENCY[raw.toLowerCase()] ?? SYMBOL_CURRENCY[raw] ?? null;
}

function deliveryUnit(raw: string): "hour" | "day" | "week" | "month" | null {
  const value = raw.toLowerCase();
  if (value.startsWith("h")) return "hour";
  if (value.startsWith("d")) return "day";
  if (value.startsWith("w")) return "week";
  if (value.startsWith("m")) return "month";
  return null;
}

/**
 * A negation applies to claims after it, until "and" starts a new statement.
 * "not only" does not negate. A published-figure qualification such as
 * "not audited" does not cancel the figure that follows it.
 */
function negated(clause: string, index: number): boolean {
  const before = clause.slice(0, index).replace(/\bnot\s+only\b/gi, " ");
  const parts = before.split(/\band\b/i);
  const segment = (parts[parts.length - 1] ?? before).replace(
    /\bnot (?:an |independently )?(?:audited|a contract(?:ual)?(?: term)?|contractual)\b/gi,
    " ",
  );
  return NEGATION.test(segment);
}

function addMatches(
  target: Set<string>,
  clause: string,
  pattern: RegExp,
  keyFor: (match: RegExpExecArray) => string | null,
) {
  const expression = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  let match: RegExpExecArray | null;
  while ((match = expression.exec(clause)) !== null) {
    if (!negated(clause, match.index)) {
      const key = keyFor(match);
      if (key) target.add(key);
    }
    if (match[0].length === 0) expression.lastIndex += 1;
  }
}

function claimsInClause(clause: string): Set<string> {
  const claims = new Set<string>();
  const moneyBefore = new RegExp(`(?:([$€£₹])|\\b(${CURRENCY_WORD}))\\s*(${NUMBER})\\b`, "gi");
  const moneyAfter = new RegExp(`\\b(${NUMBER})\\s*(${CURRENCY_WORD})\\b`, "gi");
  addMatches(claims, clause, moneyBefore, (match) => {
    const code = currencyCode(match[1] ?? "") ?? currencyCode(match[2] ?? "");
    const amount = canonicalAmount(match[3] ?? "");
    return code && amount ? `money:${code}:${amount}` : null;
  });
  addMatches(claims, clause, moneyAfter, (match) => {
    const code = currencyCode(match[2] ?? "");
    const amount = canonicalAmount(match[1] ?? "");
    return code && amount ? `money:${code}:${amount}` : null;
  });
  addMatches(
    claims,
    clause,
    new RegExp(`\\b(${NUMBER})(\\+)?\\s+(?:employees?|staff(?:\\s+members)?|team members|engineers?)\\b`, "gi"),
    (match) => {
      const amount = canonicalAmount(match[1] ?? "");
      return amount ? `headcount:${amount}${match[2] ? "+" : ""}` : null;
    },
  );
  addMatches(
    claims,
    clause,
    new RegExp(`\\b(${NUMBER})(\\+)?\\s+projects?\\b`, "gi"),
    (match) => {
      const amount = canonicalAmount(match[1] ?? "");
      return amount ? `projects:${amount}${match[2] ? "+" : ""}` : null;
    },
  );
  addMatches(
    claims,
    clause,
    new RegExp(
      `\\b(?:headcount|team size|staff of|team of)\\s+(?:is\\s+|of\\s+)?(${NUMBER})\\b(?!\\s+projects?\\b)`,
      "gi",
    ),
    (match) => {
      const amount = canonicalAmount(match[1] ?? "");
      return amount ? `headcount:${amount}` : null;
    },
  );
  const named = new Set<string>();
  for (const certification of CERTIFICATIONS) {
    const expression = new RegExp(certification.pattern.source, "gi");
    let match: RegExpExecArray | null;
    while ((match = expression.exec(clause)) !== null) {
      if (!negated(clause, match.index)) named.add(certification.name);
      if (match[0].length === 0) expression.lastIndex += 1;
    }
  }
  for (const name of named) claims.add(`certification:${name}`);
  if (named.size === 0) {
    addMatches(claims, clause, /\bcertifi(?:ed|cation|cations)\b/gi, () => "certification:certified");
  }
  addMatches(claims, clause, /\bguarant(?:ee|ees|eed|y)\b/gi, () => "guarantee");
  addMatches(
    claims,
    clause,
    new RegExp(`\\b(${NUMBER})\\s*-?\\s*(hours?|hrs?|days?|weeks?|months?)\\b`, "gi"),
    (match) => {
      const amount = canonicalAmount(match[1] ?? "");
      const unit = deliveryUnit(match[2] ?? "");
      return amount && unit ? `delivery:${amount}:${unit}` : null;
    },
  );
  return claims;
}

function positiveClaims(texts: readonly string[], ignoreInstructions: boolean): Set<string> {
  const claims = new Set<string>();
  for (const text of texts) {
    for (const sentence of sentences(text)) {
      if (ignoreInstructions && INSTRUCTION.test(sentence)) continue;
      for (const clause of clauses(sentence)) {
        for (const claim of claimsInClause(clause)) claims.add(claim);
      }
    }
  }
  return claims;
}

function claimIsSupported(claim: string, supported: Set<string>): boolean {
  if (supported.has(claim)) return true;
  if (claim === "certification:certified") {
    for (const item of supported) {
      if (item.startsWith("certification:")) return true;
    }
  }
  return false;
}

/**
 * True when the reply adds a positive concrete claim the excerpts do not state.
 * Returns false when nothing reliable can be classified, including denials.
 */
export function replyIntroducesUnsupportedClaim(reply: string, excerpts: readonly string[]): boolean {
  const supported = positiveClaims(excerpts, true);
  for (const claim of positiveClaims([reply], false)) {
    if (!claimIsSupported(claim, supported)) return true;
  }
  return false;
}
