import { createHmac } from "node:crypto";
import { readTrustedClientIp } from "@/lib/security/client-ip";
import {
  mongoRateLimitStore,
  rateLimitFailureFields,
  type RateLimitStore,
  type RateScope,
} from "@/lib/security/rate-limit-store";

export const RATE_LIMIT_IP_SECRET = "RATE_LIMIT_IP_SECRET";

export const DEFAULT_CHAT_IP_LIMIT = 30;
export const DEFAULT_CHAT_IP_WINDOW_MS = 60_000;
export const DEFAULT_CHAT_SESSION_LIMIT = 12;
export const DEFAULT_CHAT_SESSION_WINDOW_MS = 60_000;
export const DEFAULT_LEAD_IP_LIMIT = 8;
export const DEFAULT_LEAD_IP_WINDOW_MS = 3_600_000;
export const DEFAULT_LEAD_SESSION_LIMIT = 4;
export const DEFAULT_LEAD_SESSION_WINDOW_MS = 3_600_000;

const MISSING_IP = "missing-trusted-ip";
const MIN_SECRET_LENGTH = 16;

export type { RateScope } from "@/lib/security/rate-limit-store";

export type RateWindow = {
  limit: number;
  windowMs: number;
};

export type RateLimitConfig = {
  chatIp: RateWindow;
  chatSession: RateWindow;
  leadIp: RateWindow;
  leadSession: RateWindow;
};

export type RateGate = "ok" | "limited" | "unavailable";

type Bucket = {
  windowStart: number;
  count: number;
};

export type MemoryRateLimitStore = RateLimitStore & {
  subjects(): string[];
};

type EnvSource = Record<string, string | undefined>;

let testStore: RateLimitStore | undefined;
let testSecret: string | undefined;
let testConfig: RateLimitConfig | null | undefined;
let testNow: (() => number) | undefined;

export function hashRateSubject(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value).digest("hex");
}

const RATE_LIMIT_WINDOWS: ReadonlyArray<readonly [string, string, RateWindow]> = [
  ["CHAT_RATE_LIMIT_IP_MAX", "CHAT_RATE_LIMIT_IP_WINDOW_SECONDS", { limit: DEFAULT_CHAT_IP_LIMIT, windowMs: DEFAULT_CHAT_IP_WINDOW_MS }],
  ["CHAT_RATE_LIMIT_SESSION_MAX", "CHAT_RATE_LIMIT_SESSION_WINDOW_SECONDS", { limit: DEFAULT_CHAT_SESSION_LIMIT, windowMs: DEFAULT_CHAT_SESSION_WINDOW_MS }],
  ["LEAD_RATE_LIMIT_IP_MAX", "LEAD_RATE_LIMIT_IP_WINDOW_SECONDS", { limit: DEFAULT_LEAD_IP_LIMIT, windowMs: DEFAULT_LEAD_IP_WINDOW_MS }],
  ["LEAD_RATE_LIMIT_SESSION_MAX", "LEAD_RATE_LIMIT_SESSION_WINDOW_SECONDS", { limit: DEFAULT_LEAD_SESSION_LIMIT, windowMs: DEFAULT_LEAD_SESSION_WINDOW_MS }],
];

function numericOverrideInvalid(raw: string | undefined, max: number): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  const value = Number(trimmed);
  return !Number.isInteger(value) || value < 1 || value > max;
}

/** Names of present overrides that fail the existing numeric rules. Values are never included. */
export function invalidRateLimitVariableNames(env: EnvSource = process.env): string[] {
  const names: string[] = [];
  for (const [limitName, windowName] of RATE_LIMIT_WINDOWS) {
    if (numericOverrideInvalid(env[limitName], 100_000)) names.push(limitName);
    if (numericOverrideInvalid(env[windowName], 86_400)) names.push(windowName);
  }
  return names;
}

function readWindow(env: EnvSource, limitName: string, windowName: string, fallback: RateWindow): RateWindow | null {
  const limitRaw = env[limitName]?.trim();
  const windowRaw = env[windowName]?.trim();
  const limit = limitRaw ? Number(limitRaw) : fallback.limit;
  const windowSeconds = windowRaw ? Number(windowRaw) : fallback.windowMs / 1000;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100_000) return null;
  if (!Number.isInteger(windowSeconds) || windowSeconds < 1 || windowSeconds > 86_400) return null;
  return { limit, windowMs: windowSeconds * 1000 };
}

export function readRateLimitConfig(env: EnvSource = process.env): RateLimitConfig | null {
  const [chatIpNames, chatSessionNames, leadIpNames, leadSessionNames] = RATE_LIMIT_WINDOWS;
  const chatIp = readWindow(env, chatIpNames[0], chatIpNames[1], chatIpNames[2]);
  const chatSession = readWindow(env, chatSessionNames[0], chatSessionNames[1], chatSessionNames[2]);
  const leadIp = readWindow(env, leadIpNames[0], leadIpNames[1], leadIpNames[2]);
  const leadSession = readWindow(env, leadSessionNames[0], leadSessionNames[1], leadSessionNames[2]);
  if (!chatIp || !chatSession || !leadIp || !leadSession) return null;
  return { chatIp, chatSession, leadIp, leadSession };
}

export function setRateLimitStoreForTests(store: RateLimitStore | null): void {
  testStore = store ?? undefined;
}

export function setRateLimitSecretForTests(secret: string | null): void {
  testSecret = secret === null ? undefined : secret;
}

/** `null` forces a missing config so the gate fails closed. Reset returns to environment defaults. */
export function setRateLimitConfigForTests(config: RateLimitConfig | null): void {
  testConfig = config;
}

export function setRateLimitNowForTests(now: (() => number) | null): void {
  testNow = now ?? undefined;
}

export function resetRateLimitForTests(): void {
  testStore = undefined;
  testSecret = undefined;
  testConfig = undefined;
  testNow = undefined;
}

/** High ceilings for existing HTTP tests. Production uses MongoDB and the defaults above. */
export function usePermissiveRateLimitForTests(): void {
  setRateLimitSecretForTests("test-rate-limit-secret-value");
  setRateLimitStoreForTests(createMemoryRateLimitStore());
  setRateLimitConfigForTests({
    chatIp: { limit: 1_000_000, windowMs: 60_000 },
    chatSession: { limit: 1_000_000, windowMs: 60_000 },
    leadIp: { limit: 1_000_000, windowMs: 3_600_000 },
    leadSession: { limit: 1_000_000, windowMs: 3_600_000 },
  });
}

export function createMemoryRateLimitStore(): MemoryRateLimitStore {
  const buckets = new Map<string, Bucket>();
  let chain: Promise<void> = Promise.resolve();
  return {
    subjects() {
      return [...buckets.keys()];
    },
    consume(input) {
      const run = async () => {
        const windowStart = Math.floor(input.now / input.windowMs) * input.windowMs;
        const key = `${input.scope}:${input.subject}`;
        const current = buckets.get(key);
        const count = current && current.windowStart === windowStart ? current.count + 1 : 1;
        buckets.set(key, { windowStart, count });
        return { allowed: count <= input.limit };
      };
      const result = chain.then(run, run);
      chain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}

function currentSecret(): string {
  if (testSecret !== undefined) return testSecret;
  return process.env.RATE_LIMIT_IP_SECRET?.trim() ?? "";
}

function currentConfig(): RateLimitConfig | null {
  if (testConfig !== undefined) return testConfig;
  return readRateLimitConfig();
}

function currentStore(): RateLimitStore {
  return testStore ?? mongoRateLimitStore;
}

async function consumeBoth(
  request: Request,
  sessionId: string,
  ipScope: RateScope,
  sessionScope: RateScope,
  ipWindow: RateWindow,
  sessionWindow: RateWindow,
  now: number,
): Promise<RateGate> {
  const secret = currentSecret();
  if (secret.length < MIN_SECRET_LENGTH) return "unavailable";
  const store = currentStore();
  const ip = readTrustedClientIp(request) ?? MISSING_IP;
  const ipDecision = await store.consume({
    scope: ipScope,
    subject: hashRateSubject(`${ipScope}:${ip}`, secret),
    limit: ipWindow.limit,
    windowMs: ipWindow.windowMs,
    now,
  });
  if (!ipDecision.allowed) return "limited";
  const sessionDecision = await store.consume({
    scope: sessionScope,
    subject: hashRateSubject(`${sessionScope}:${sessionId}`, secret),
    limit: sessionWindow.limit,
    windowMs: sessionWindow.windowMs,
    now,
  });
  if (!sessionDecision.allowed) return "limited";
  return "ok";
}

function logChatDebug(details: Record<string, string | number | boolean | string[] | null>): void {
  console.error(`[chat-debug] ${JSON.stringify(details)}`);
}

export async function enforceChatRateLimit(request: Request, sessionId: string): Promise<RateGate> {
  try {
    const config = currentConfig();
    if (!config) {
      logChatDebug({
        reason: "rate-limit-config",
        variables: invalidRateLimitVariableNames(),
      });
      return "unavailable";
    }
    const secret = currentSecret();
    if (secret.length < MIN_SECRET_LENGTH) {
      logChatDebug({
        reason: "secret-too-short",
        variable: RATE_LIMIT_IP_SECRET,
        configured: secret.length > 0,
        trimmedLength: secret.length,
      });
      return "unavailable";
    }
    return await consumeBoth(
      request,
      sessionId,
      "chat-ip",
      "chat-session",
      config.chatIp,
      config.chatSession,
      testNow ? testNow() : Date.now(),
    );
  } catch (error) {
    logRateLimitFailure("chat", error);
    return "unavailable";
  }
}

export async function enforceLeadRateLimit(request: Request, sessionId: string): Promise<RateGate> {
  try {
    const config = currentConfig();
    if (!config) return "unavailable";
    return await consumeBoth(
      request,
      sessionId,
      "lead-ip",
      "lead-session",
      config.leadIp,
      config.leadSession,
      testNow ? testNow() : Date.now(),
    );
  } catch (error) {
    logRateLimitFailure("leads", error);
    return "unavailable";
  }
}

function logRateLimitFailure(event: "chat" | "leads", error: unknown): void {
  const fields = rateLimitFailureFields(error);
  console.error(
    `[chat-debug] ${JSON.stringify({
      event,
      component: "rate-limit",
      operation: fields.operation,
      name: fields.name,
      code: fields.code,
      codeName: fields.codeName,
      message: fields.message,
    })}`,
  );
}
