import { Resolver } from "node:dns/promises";
import { MongoClient } from "mongodb";

/**
 * One process keeps one client. Development also stores it on globalThis so
 * Next.js hot reload does not open a new pool on every file change.
 * The URI is read here and is never returned to the browser.
 */
const globalCache = globalThis as typeof globalThis & {
  __cylChatMongo?: Promise<MongoClient>;
};

let moduleClient: Promise<MongoClient> | undefined;

function requireMongoUri(): string {
  const uri = process.env.MONGODB_URI?.trim() ?? "";
  if (!uri) {
    throw new Error("Missing MongoDB session configuration.");
  }
  return uri;
}

function connect(uri: string): Promise<MongoClient> {
  const client = new MongoClient(uri, {
    maxPoolSize: 1,
    serverSelectionTimeoutMS: 5_000,
    connectTimeoutMS: 5_000,
  });
  return client.connect().catch((error: unknown) => {
    moduleClient = undefined;
    if (process.env.NODE_ENV !== "production") {
      globalCache.__cylChatMongo = undefined;
    }
    throw error;
  });
}

export function getMongoClient(): Promise<MongoClient> {
  const uri = requireMongoUri();
  if (process.env.NODE_ENV !== "production" && globalCache.__cylChatMongo) {
    moduleClient = globalCache.__cylChatMongo;
  }
  if (!moduleClient) {
    moduleClient = connect(uri);
    if (process.env.NODE_ENV !== "production") {
      globalCache.__cylChatMongo = moduleClient;
    }
  }
  return moduleClient;
}

export function requireMongoDbName(): string {
  const name = process.env.MONGODB_DB_NAME?.trim() ?? "";
  if (!name) {
    throw new Error("Missing MongoDB session configuration.");
  }
  return name;
}

const URI_WITH_CREDENTIALS = /mongodb(?:\+srv)?:\/\/[^\s'"]+/gi;

/** Removes connection strings and userinfo so a driver message can be logged. */
export function redactMongoSecrets(value: string): string {
  return value.replace(URI_WITH_CREDENTIALS, "mongodb://<redacted>");
}

export type MongoFailureCategory =
  | "configuration"
  | "dns"
  | "authentication"
  | "ip_access"
  | "network"
  | "server_selection"
  | "unknown";

export type MongoFailureReport = {
  name: string;
  message: string;
  code: string | null;
  cause: string | null;
  topology: string | null;
  servers: string[];
  category: MongoFailureCategory;
};

function textOf(value: unknown): string {
  if (typeof value === "string") return redactMongoSecrets(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function errorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { code: unknown }).code;
  if (typeof code === "number" && Number.isFinite(code)) return String(code);
  if (typeof code === "string" && code.trim() && code !== "undefined") return redactMongoSecrets(code.trim());
  return null;
}

function causeLine(error: unknown): string | null {
  if (!(error instanceof Error) || error.cause == null) return null;
  const cause = error.cause;
  if (cause instanceof Error) {
    const code = errorCode(cause);
    return redactMongoSecrets(`${cause.name}: ${cause.message}${code ? ` (${code})` : ""}`);
  }
  return redactMongoSecrets(String(cause)).slice(0, 300);
}

function topologyDetails(error: unknown): { topology: string | null; servers: string[] } {
  if (typeof error !== "object" || error === null || !("reason" in error)) {
    return { topology: null, servers: [] };
  }
  const reason = (error as { reason: unknown }).reason;
  if (typeof reason !== "object" || reason === null) return { topology: null, servers: [] };
  const topology = "type" in reason ? textOf((reason as { type: unknown }).type) || null : null;
  const servers = "servers" in reason ? (reason as { servers: unknown }).servers : null;
  const lines: string[] = [];
  if (servers instanceof Map) {
    for (const [address, description] of servers) {
      const record = typeof description === "object" && description !== null ? description : {};
      const type = "type" in record ? textOf((record as { type: unknown }).type) : "";
      const serverError = "error" in record ? (record as { error: unknown }).error : null;
      const serverName = serverError instanceof Error ? serverError.name : "";
      const serverMessage = serverError instanceof Error ? redactMongoSecrets(serverError.message) : "";
      lines.push(
        `${textOf(address)} type=${type || "unknown"}${serverName ? ` error=${serverName}: ${serverMessage}` : ""}`,
      );
    }
  }
  return { topology, servers: lines };
}

export function categorizeMongoFailure(text: string): MongoFailureCategory {
  const lower = text.toLowerCase();
  if (lower.includes("missing mongodb session configuration")) return "configuration";
  if (
    lower.includes("whitelist") ||
    lower.includes("ip access") ||
    lower.includes("tlsv1 alert internal error") ||
    lower.includes("ssl alert number 80")
  ) {
    return "ip_access";
  }
  if (lower.includes("authentication failed") || lower.includes("bad auth") || lower.includes("auth failed")) {
    return "authentication";
  }
  if (
    lower.includes("querysrv") ||
    lower.includes("enotfound") ||
    lower.includes("eai_again") ||
    lower.includes("getaddrinfo") ||
    lower.includes("eservfail")
  ) {
    return "dns";
  }
  if (
    lower.includes("etimedout") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("timed out") ||
    lower.includes("ehostunreach")
  ) {
    return "network";
  }
  if (lower.includes("server selection")) return "server_selection";
  return "unknown";
}

/** Safe details for logs. Connection strings and userinfo are removed. */
export function describeMongoFailure(error: unknown): MongoFailureReport {
  const name = error instanceof Error ? error.name : "NonError";
  const message = error instanceof Error ? redactMongoSecrets(error.message) : "No error message";
  const { topology, servers } = topologyDetails(error);
  const cause = causeLine(error);
  const combined = [message, cause ?? "", topology ?? "", ...servers].join("\n");
  return {
    name,
    message,
    code: errorCode(error),
    cause,
    topology,
    servers,
    category: categorizeMongoFailure(combined),
  };
}

export function formatMongoFailure(report: MongoFailureReport): string {
  const lines = [
    `${report.name} category=${report.category} code=${report.code ?? "none"}`,
    `message: ${report.message}`,
  ];
  if (report.cause) lines.push(`cause: ${report.cause}`);
  if (report.topology) lines.push(`topology: ${report.topology}`);
  for (const server of report.servers) lines.push(`server: ${server}`);
  return lines.join("\n");
}

type SrvLookup = { host: string; records: string[] } | { host: string; error: string };

function srvHost(uri: string): string | null {
  const match = uri.match(/^mongodb\+srv:\/\/(?:[^@/?]+@)?([^/?]+)/i);
  const host = match?.[1]?.trim() ?? "";
  return host && !host.includes(":") ? host : null;
}

async function currentPublicIp(): Promise<string | null> {
  try {
    const response = await fetch("https://api.ipify.org?format=json");
    const body = (await response.json()) as { ip?: unknown };
    return typeof body.ip === "string" ? body.ip : null;
  } catch {
    return null;
  }
}

async function lookupSrv(host: string): Promise<SrvLookup> {
  try {
    const records = await new Resolver().resolveSrv(`_mongodb._tcp.${host}`);
    return {
      host,
      records: records.map((record) => `${record.name}:${record.port}`),
    };
  } catch (error) {
    const report = describeMongoFailure(error);
    return { host, error: `${report.name}: ${report.message}` };
  }
}

export type MongoConnectivityDiagnosis = {
  configured: boolean;
  databaseNameConfigured: boolean;
  srv: SrvLookup | null;
  connected: boolean;
  failure: MongoFailureReport | null;
  publicIp: string | null;
};

/**
 * One connectivity check through the shared client. The report contains hosts
 * and driver errors only, never the URI or credentials.
 */
export async function diagnoseMongoConnectivity(): Promise<MongoConnectivityDiagnosis> {
  let uri = "";
  try {
    uri = requireMongoUri();
  } catch (error) {
    return {
      configured: false,
      databaseNameConfigured: false,
      srv: null,
      connected: false,
      failure: describeMongoFailure(error),
      publicIp: null,
    };
  }
  let databaseNameConfigured = false;
  try {
    requireMongoDbName();
    databaseNameConfigured = true;
  } catch {
    databaseNameConfigured = false;
  }
  const host = srvHost(uri);
  const srv = host ? await lookupSrv(host) : null;
  if (srv && "error" in srv) {
    return {
      configured: true,
      databaseNameConfigured,
      srv,
      connected: false,
      failure: {
        name: "SrvResolutionError",
        message: srv.error,
        code: null,
        cause: null,
        topology: null,
        servers: [],
        category: "dns",
      },
      publicIp: await currentPublicIp(),
    };
  }
  try {
    const client = await getMongoClient();
    await client.db(requireMongoDbName()).command({ ping: 1 });
    return { configured: true, databaseNameConfigured, srv, connected: true, failure: null, publicIp: null };
  } catch (error) {
    return {
      configured: true,
      databaseNameConfigured,
      srv,
      connected: false,
      failure: describeMongoFailure(error),
      publicIp: await currentPublicIp(),
    };
  }
}

/** Closes the cached client so a one-off verification process can exit. */
export async function closeMongoClientForTests(): Promise<void> {
  const pending = moduleClient;
  moduleClient = undefined;
  if (process.env.NODE_ENV !== "production") {
    globalCache.__cylChatMongo = undefined;
  }
  if (!pending) return;
  try {
    const client = await pending;
    await client.close();
  } catch {
    // The connection never completed.
  }
}
