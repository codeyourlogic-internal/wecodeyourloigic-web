export function idempotencyKeyForAttempt(
  current: { key: string; fingerprint: string } | null,
  fingerprint: string,
  createKey: () => string,
): { key: string; fingerprint: string } {
  if (current && current.fingerprint === fingerprint) return current;
  return { key: createKey(), fingerprint };
}
