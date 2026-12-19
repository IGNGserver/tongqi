const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JSON_SECRET_RE = /("(?:token|password|authorization|secret|apiKey)"\s*:\s*")([^"]+)(")/gi;
const QUERY_SECRET_RE = /([?&](?:token|password|auth|secret|key)=)([^&#\s]+)/gi;
const LONG_TOKEN_RE = /\b(?:tq_[a-z]+_[A-Za-z0-9_-]{16,}|[A-Fa-f0-9]{48,})\b/g;

export function redactSensitive(text: string, knownSecrets: readonly string[] = []): string {
  let out = text
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(JSON_SECRET_RE, "$1[REDACTED]$3")
    .replace(QUERY_SECRET_RE, "$1[REDACTED]")
    .replace(LONG_TOKEN_RE, "[REDACTED]");

  for (const secret of knownSecrets) {
    if (secret && secret.length >= 8 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

export function assertUrlHasNoSecrets(url: string): void {
  if (QUERY_SECRET_RE.test(url)) {
    QUERY_SECRET_RE.lastIndex = 0;
    throw new Error("Blocked unsafe credential in URL");
  }
  QUERY_SECRET_RE.lastIndex = 0;
}
