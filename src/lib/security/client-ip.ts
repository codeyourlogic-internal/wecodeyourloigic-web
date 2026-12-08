/**
 * Netlify sets `x-nf-client-connection-ip` at the edge and overwrites any
 * client-supplied value. `x-forwarded-for` is not used: a caller can prepend
 * addresses to that header. This app is deployed on Netlify (`netlify.toml`).
 * When the trusted header is missing, every such request shares one bucket
 * so omitting the header cannot reset the limit.
 */
const TRUSTED_CLIENT_IP = "x-nf-client-connection-ip";

export function readTrustedClientIp(request: Request): string | null {
  const value = request.headers.get(TRUSTED_CLIENT_IP)?.trim() ?? "";
  if (!value || value.length > 64 || /[\s,]/.test(value)) return null;
  if (!/^[0-9a-f:.]+$/i.test(value)) return null;
  return value;
}
