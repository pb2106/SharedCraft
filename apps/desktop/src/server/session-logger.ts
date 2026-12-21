import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const SECRET_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  { regex: /sc_[A-Za-z0-9_-]{16,}/g, replacement: "[REDACTED_MEMBER_TOKEN]" },
  { regex: /tkt_[A-Za-z0-9_-]{12,}/g, replacement: "[REDACTED_TICKET]" },
  { regex: /ws_[A-Za-z0-9_-]{16,}/g, replacement: "[REDACTED_SESSION]" },
  { regex: /ya29\.[A-Za-z0-9._-]+/g, replacement: "[REDACTED_GOOGLE_ACCESS_TOKEN]" },
  { regex: /1\/\/[A-Za-z0-9._-]+/g, replacement: "[REDACTED_GOOGLE_REFRESH_TOKEN]" },
  { regex: /(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, replacement: "$1[REDACTED]" },
  {
    regex: /((?:SECRET_KEY|UPSTASH_REDIS_REST_TOKEN|GOOGLE_CLIENT_SECRET|DRIVE_TOKEN_ENCRYPTION_KEY)\s*[=:]\s*)\S+/gi,
    replacement: "$1[REDACTED]",
  },
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const { regex, replacement } of SECRET_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

/**
 * Per-session log writer that automatically redacts all tokens and secrets
 * before persisting to disk or exporting.
 */
export class SessionLogger {
  private readonly logPath: string;
  private initialized = false;

  constructor(logsDir: string, sessionLabel?: string) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safeLabel = (sessionLabel ?? "session").replace(/[^a-zA-Z0-9_-]/g, "_");
    this.logPath = path.join(path.resolve(logsDir), `${safeLabel}-${stamp}.log`);
  }

  getLogPath(): string {
    return this.logPath;
  }

  async log(line: string): Promise<string> {
    if (!this.initialized) {
      await fsp.mkdir(path.dirname(this.logPath), { recursive: true });
      this.initialized = true;
    }
    const clean = `[${new Date().toISOString()}] ${redactSecrets(line)}\n`;
    await fsp.appendFile(this.logPath, clean, { encoding: "utf8", mode: 0o600 });
    return clean;
  }

  async exportTo(destPath: string): Promise<string> {
    const resolvedDest = path.resolve(destPath);
    await fsp.mkdir(path.dirname(resolvedDest), { recursive: true });
    if (!fs.existsSync(this.logPath)) {
      await fsp.writeFile(resolvedDest, "[SharedCraft] No log entries recorded in this session.\n", "utf8");
      return resolvedDest;
    }
    const raw = await fsp.readFile(this.logPath, "utf8");
    // Double-redact on export for defense in depth
    await fsp.writeFile(resolvedDest, redactSecrets(raw), "utf8");
    return resolvedDest;
  }
}
