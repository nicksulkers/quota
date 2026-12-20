import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AccountUsage, ClaudeAccountConfig, Meter } from "../types";
import { HOME, errorMessage, expandHome, money, run, titleCase } from "../util";

/**
 * Claude Code has no non-interactive usage command (`claude -p /usage` is sent
 * to the model as a prompt), so limits come from the same OAuth endpoint the
 * CLI's /usage screen calls. Identity and plan come from `claude auth status`.
 */

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const DEFAULT_DIR = join(HOME, ".claude");
const CACHE_DIR = join(tmpdir(), "quota-claude-cache");
const FRESH_CACHE_MS = 60_000;
const MAX_STALE_CACHE_MS = 6 * 3_600_000;

interface CachedUsage {
  fetchedAt: number;
  usage: UsageResponse;
}

interface OAuthCreds {
  accessToken?: string;
  expiresAt?: number;
  subscriptionType?: string;
  rateLimitTier?: string;
}

interface AuthStatus {
  loggedIn?: boolean;
  email?: string;
  orgName?: string;
  subscriptionType?: string;
}

interface Money { amount_minor: number; currency: string; exponent: number }

interface Limit {
  kind: string;
  percent: number;
  resets_at?: string | null;
  scope?: { model?: { display_name?: string | null } | null; surface?: unknown } | null;
}

interface Window { utilization: number; resets_at?: string | null }

interface UsageResponse {
  limits?: Limit[] | null;
  five_hour?: Window | null;
  seven_day?: Window | null;
  seven_day_opus?: Window | null;
  seven_day_sonnet?: Window | null;
  spend?: {
    used?: Money | null;
    limit?: Money | null;
    enabled?: boolean;
    disabled_reason?: string | null;
    percent?: number;
  } | null;
}

async function readCreds(dir: string): Promise<OAuthCreds | undefined> {
  const file = Bun.file(join(dir, ".credentials.json"));
  if (!(await file.exists())) return undefined;
  return (await file.json())?.claudeAiOauth;
}

async function authStatus(dir: string): Promise<AuthStatus | undefined> {
  // The default account must run without CLAUDE_CONFIG_DIR: with it set, the CLI
  // looks for .claude.json inside the dir instead of at ~/.claude.json.
  const env = { ...process.env };
  if (resolve(dir) === resolve(DEFAULT_DIR)) delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = dir;
  try {
    const out = await run(["claude", "auth", "status", "--json"], { env, timeoutMs: 15_000 });
    return JSON.parse(out.slice(out.indexOf("{")));
  } catch {
    return undefined; // identity is nice to have; usage still works without it
  }
}

function planName(sub?: string, tier?: string): string | undefined {
  if (!sub) return undefined;
  const mult = tier?.match(/_(\d+x)$/)?.[1];
  return titleCase(sub) + (mult ? ` ${mult}` : "");
}

function limitLabel(l: Limit): string {
  if (l.kind === "session") return "Session (5h)";
  if (l.kind === "weekly_all") return "Weekly";
  if (l.kind === "weekly_scoped") {
    const model = l.scope?.model?.display_name;
    const surface = l.scope?.surface;
    const name = model ?? (typeof surface === "string" ? surface : (surface as any)?.display_name);
    return name ? `Weekly · ${name}` : "Weekly (scoped)";
  }
  return titleCase(l.kind);
}

const date = (s?: string | null) => (s ? new Date(s) : undefined);

const HOUR = 3_600_000;
const SESSION_MS = 5 * HOUR;
const WEEK_MS = 7 * 24 * HOUR;

/** The API doesn't send window lengths, but they're fixed per kind. */
function windowMs(kind: string): number | undefined {
  if (kind === "session") return SESSION_MS;
  if (kind.startsWith("weekly")) return WEEK_MS;
  return undefined;
}

function meter(label: string, percent: number, resets: string | null | undefined, ms: number | undefined): Meter {
  const resetsAt = date(resets);
  const windowStart = resetsAt && ms ? new Date(resetsAt.getTime() - ms) : undefined;
  return { label, percent, resetsAt, windowStart };
}

function meters(u: UsageResponse): Meter[] {
  if (u.limits?.length) {
    return u.limits.map((l) => meter(limitLabel(l), l.percent, l.resets_at, windowMs(l.kind)));
  }
  // Older response shape.
  const legacy: [keyof UsageResponse, string, number][] = [
    ["five_hour", "Session (5h)", SESSION_MS],
    ["seven_day", "Weekly", WEEK_MS],
    ["seven_day_opus", "Weekly · Opus", WEEK_MS],
    ["seven_day_sonnet", "Weekly · Sonnet", WEEK_MS],
  ];
  return legacy.flatMap(([key, label, ms]) => {
    const w = u[key] as Window | null | undefined;
    return w ? [meter(label, w.utilization, w.resets_at, ms)] : [];
  });
}

const amount = (m: Money) => money(m.amount_minor / 10 ** m.exponent, m.currency);

function cachePath(dir: string): string {
  const hash = createHash("sha256").update(resolve(dir)).digest("hex").slice(0, 16);
  return join(CACHE_DIR, `${hash}.json`);
}

async function readCache(dir: string): Promise<CachedUsage | undefined> {
  try {
    const file = Bun.file(cachePath(dir));
    if (!(await file.exists())) return undefined;
    const parsed = (await file.json()) as Partial<CachedUsage>;
    if (typeof parsed.fetchedAt !== "number" || !parsed.usage) return undefined;
    return { fetchedAt: parsed.fetchedAt, usage: parsed.usage };
  } catch {
    return undefined;
  }
}

async function writeCache(dir: string, usage: UsageResponse): Promise<void> {
  try {
    await mkdir(CACHE_DIR, { recursive: true });
    await Bun.write(cachePath(dir), JSON.stringify({ fetchedAt: Date.now(), usage }));
  } catch {
    // Cache is best-effort only.
  }
}

function anyWindowResetSince(usage: UsageResponse, fetchedAt: number, now: number): boolean {
  const timestamps: (string | null | undefined)[] = usage.limits?.length
    ? usage.limits.map((l) => l.resets_at)
    : [usage.five_hour?.resets_at, usage.seven_day?.resets_at, usage.seven_day_opus?.resets_at, usage.seven_day_sonnet?.resets_at];
  return timestamps.some((ts) => {
    if (!ts) return false;
    const t = Date.parse(ts);
    return Number.isFinite(t) && t > fetchedAt && t <= now;
  });
}

function formatAge(ms: number): string {
  const secs = Math.max(1, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function applyUsage(result: AccountUsage, usage: UsageResponse) {
  result.meters = meters(usage);

  const s = usage.spend;
  if (s?.used && s.limit) {
    const text = `${amount(s.used)} / ${amount(s.limit)}`;
    if (s.enabled) result.meters.push({ label: "Extra usage", percent: s.percent ?? null, detail: text });
    else result.notes.push(`Extra usage off${s.disabled_reason ? ` (${s.disabled_reason.replace(/_/g, " ")})` : ""}: ${text}`);
  }
}

export async function fetchClaude(acct: ClaudeAccountConfig): Promise<AccountUsage> {
  const dir = expandHome(acct.configDir);
  const result: AccountUsage = {
    provider: "claude",
    name: `Claude · ${acct.label ?? dir.replace(HOME, "~")}`,
    meters: [],
    notes: [],
    source: "claude auth status + OAuth usage API",
  };

  const [creds, status, cached] = await Promise.all([
    readCreds(dir).catch(() => undefined),
    authStatus(dir),
    readCache(dir),
  ]);
  result.plan = planName(status?.subscriptionType ?? creds?.subscriptionType, creds?.rateLimitTier);
  result.email = status?.email;

  if (!creds?.accessToken) {
    result.error = `Not logged in (no ${join(dir, ".credentials.json")})`;
    return result;
  }
  if (creds.expiresAt && creds.expiresAt < Date.now()) {
    result.error = "Login expired. Start `claude` with this account once to refresh it.";
    return result;
  }

  const now = Date.now();
  if (cached && now - cached.fetchedAt < FRESH_CACHE_MS && !anyWindowResetSince(cached.usage, cached.fetchedAt, now)) {
    applyUsage(result, cached.usage);
    result.source = `claude auth status + OAuth usage API (cached ${formatAge(now - cached.fetchedAt)} ago)`;
    return result;
  }

  try {
    const res = await fetch(USAGE_URL, {
      headers: { Authorization: `Bearer ${creds.accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) {
      result.error = "Token rejected. Start `claude` with this account once to refresh it.";
      return result;
    }
    if (res.status === 429) {
      if (cached && now - cached.fetchedAt < MAX_STALE_CACHE_MS) {
        const age = formatAge(now - cached.fetchedAt);
        applyUsage(result, cached.usage);
        result.notes.push(`Usage API rate-limited (HTTP 429); showing cached data from ${age} ago`);
        result.source = `claude auth status + OAuth usage API (cached ${age} ago after HTTP 429)`;
        return result;
      }
      result.error = "Rate-limited by Anthropic's usage endpoint (HTTP 429). Try again in a minute.";
      return result;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const usage = (await res.json()) as UsageResponse;
    await writeCache(dir, usage);
    applyUsage(result, usage);
  } catch (e) {
    result.error = errorMessage(e);
  }
  return result;
}
