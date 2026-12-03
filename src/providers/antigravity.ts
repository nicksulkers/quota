import type { AccountUsage, Meter } from "../types";
import { errorMessage, titleCase } from "../util";

/**
 * Reads quota directly from the Antigravity CLI (`agy usage --json`, added in
 * agy 1.5.22). `agy` manages its own OS keyring auth and token refresh, so
 * quota never touches credentials directly.
 */

interface UsageBucket {
  id?: string;
  name?: string;
  description?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface UsageGroup {
  name: string;
  description?: string;
  buckets?: UsageBucket[];
}

interface UsageOutput {
  status?: string;
  error?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: UsageGroup[];
    };
  };
}

const HOUR = 3_600_000;

function windowMs(window?: string): number | undefined {
  if (!window) return undefined;
  if (window === "weekly") return 7 * 24 * HOUR;
  if (window === "daily") return 24 * HOUR;
  const h = window.match(/^(\d+)h$/i);
  if (h) return Number(h[1]) * HOUR;
  const d = window.match(/^(\d+)d$/i);
  if (d) return Number(d[1]) * 24 * HOUR;
  const m = window.match(/^(\d+)m$/i);
  if (m) return Number(m[1]) * 60_000;
  return undefined;
}

function shortGroup(name: string): string {
  return name
    .replace(/\s+models$/i, "")
    .replace(/\s+and\s+/i, " & ")
    .trim();
}

function windowLabel(window?: string, name?: string): string {
  if (window === "5h") return "5h";
  if (window === "weekly") return "Weekly";
  if (window) return titleCase(window);
  return name?.replace(/\s*Limit\s*Remaining$/i, "").trim() || "Limit";
}

function parseResetTime(s?: string): Date | undefined {
  if (!s) return undefined;
  const d = new Date(s);
  // agy returns 1970-01-01T00:00:00Z for buckets whose window hasn't started yet.
  return Number.isFinite(d.getTime()) && d.getTime() > 0 ? d : undefined;
}

export function parseAntigravityUsage(raw: string): { meters: Meter[]; error?: string } {
  const start = raw.indexOf("{");
  if (start < 0) throw new Error("Unexpected output from `agy usage --json`");
  const data = JSON.parse(raw.slice(start)) as UsageOutput;
  if (data.status && data.status !== "SUCCESS") {
    return { meters: [], error: data.error || `agy usage failed (${data.status})` };
  }

  const meters: Meter[] = [];
  for (const group of data.command?.data?.groups ?? []) {
    const prefix = shortGroup(group.name);
    const sorted = [...(group.buckets ?? [])].sort((a, b) => {
      const am = windowMs(a.window) ?? Number.MAX_SAFE_INTEGER;
      const bm = windowMs(b.window) ?? Number.MAX_SAFE_INTEGER;
      return am - bm;
    });
    for (const bucket of sorted) {
      const percent =
        typeof bucket.remaining_fraction === "number"
          ? Math.min(100, Math.max(0, (1 - bucket.remaining_fraction) * 100))
          : null;
      const resetsAt = parseResetTime(bucket.reset_time);
      const ms = windowMs(bucket.window);
      const windowStart = resetsAt && ms ? new Date(resetsAt.getTime() - ms) : undefined;
      const label = prefix ? `${prefix} · ${windowLabel(bucket.window, bucket.name)}` : windowLabel(bucket.window, bucket.name);
      meters.push({ label, percent, resetsAt, windowStart });
    }
  }
  return { meters };
}

function extractCliError(out: string, err: string, code: number): string {
  const start = out.indexOf("{");
  if (start >= 0) {
    try {
      const parsed = JSON.parse(out.slice(start)) as UsageOutput;
      if (parsed.error) return parsed.error;
    } catch {}
  }
  const combined = `${err}\n${out}`.trim();
  if (/sign in|authentication required/i.test(combined)) {
    return "Not logged in. Run `agy` to sign in.";
  }
  if (/unknown (sub)?command|flag provided but not defined/i.test(combined)) {
    return "Installed `agy` does not support `agy usage --json`. Run `agy update`.";
  }
  const line = combined.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  return line ? line.replace(/^Error:\s*/i, "") : `agy exited ${code}`;
}

export async function fetchAntigravity(label = "Antigravity"): Promise<AccountUsage> {
  const result: AccountUsage = {
    provider: "antigravity",
    name: label,
    meters: [],
    notes: [],
    source: "agy usage --json",
  };

  let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    proc = Bun.spawn(["agy", "usage", "--json"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    timer = setTimeout(() => {
      timedOut = true;
      proc?.kill();
    }, 20_000);
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      result.error = "agy usage timed out after 20s";
      return result;
    }
    if (code !== 0) {
      result.error = extractCliError(out, err, code);
      return result;
    }
    const parsed = parseAntigravityUsage(out);
    result.meters = parsed.meters;
    if (parsed.error) result.error = parsed.error;
  } catch (e) {
    const msg = errorMessage(e);
    result.error = /ENOENT|not found|executable/i.test(msg) ? "`agy` CLI not found on PATH" : msg;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return result;
}
