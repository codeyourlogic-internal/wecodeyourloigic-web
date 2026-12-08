import nodemailer from "nodemailer";
import type { StoredLead } from "@/lib/leads/types";

export type SmtpConfig = {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  notifyTo: string;
};

type EnvSource = Record<string, string | undefined>;

function clean(value: string | undefined): string {
  return value?.trim() ?? "";
}

function singleLine(value: string): boolean {
  return value.length > 0 && !/[\r\n]/.test(value);
}

/** All six values are required. A partial SMTP setup is treated as not configured. */
export function readSmtpConfig(env: EnvSource): SmtpConfig | null {
  const host = clean(env.SMTP_HOST);
  const portText = clean(env.SMTP_PORT);
  const user = clean(env.SMTP_USER);
  const pass = clean(env.SMTP_PASS);
  const from = clean(env.SMTP_FROM);
  const notifyTo = clean(env.LEAD_NOTIFY_TO);
  if (!host || !portText || !user || !pass || !from || !notifyTo) return null;
  if (!/^\d+$/.test(portText)) return null;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (![host, user, from, notifyTo].every(singleLine)) return null;
  return { host, port, user, pass, from, notifyTo };
}

function messageText(lead: StoredLead): string {
  const phone = lead.phone ?? "";
  return [
    "A new chat lead was saved.",
    `Lead ID: ${lead._id}`,
    `Name: ${lead.name}`,
    `Email: ${lead.email}`,
    `Phone: ${phone}`,
    "Requirement:",
    lead.requirement,
  ].join("\n");
}

export async function deliverLeadEmail(
  lead: StoredLead,
  config: SmtpConfig,
  send: (input: { from: string; to: string; subject: string; text: string }) => Promise<void>,
): Promise<"sent" | "failed"> {
  try {
    await send({
      from: config.from,
      to: config.notifyTo,
      subject: "New CodeYourLogic chat lead",
      text: messageText(lead),
    });
    return "sent";
  } catch (error) {
    const name = error instanceof Error ? error.name : "NonError";
    console.error("[leads] notification failed:", name);
    return "failed";
  }
}

export async function sendLeadNotification(lead: StoredLead, env: EnvSource = process.env): Promise<"sent" | "not_configured" | "failed"> {
  const config = readSmtpConfig(env);
  if (!config) return "not_configured";
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    auth: { user: config.user, pass: config.pass },
  });
  return deliverLeadEmail(lead, config, (message) => transport.sendMail(message).then(() => undefined));
}
