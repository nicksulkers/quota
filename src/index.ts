#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { CONFIG_PATH, loadConfig } from "./config";
import { fetchAntigravity } from "./providers/antigravity";
import { fetchClaude } from "./providers/claude";
import { fetchCodex } from "./providers/codex";
import { fetchCursor } from "./providers/cursor";
import { computePace } from "./pace";
import { render } from "./render";
import type { AccountUsage } from "./types";

const VERSION = "0.1.0";

const HELP = `quota ${VERSION} - usage and limits for your Claude, Codex, Cursor and Antigravity subscriptions

Usage: quota [filter...] [options]

Filters match a provider (claude, codex, cursor, antigravity/agy) or part of an
account label, e.g. \`quota work\` or \`quota codex agy\`.

Options:
  --json        Print raw results as JSON
  --plain       No color, ASCII bars (also used automatically when piped)
  --no-color    Keep unicode bars, drop color
  --no-email    Hide account emails
  -v, --verbose Show where each number came from
  -h, --help    Show this help
  --version     Show version

Config: ${CONFIG_PATH}
  {
    "claude": [
      { "label": "Work",     "configDir": "~/.claude" },
      { "label": "Personal", "configDir": "~/.claude_personal" }
    ],
    "codex": [
      { "label": "Work",     "configDir": "~/.codex_work" },
      { "label": "Personal", "configDir": "~/.codex" }
    ],
    "cursor":      { "label": "Cursor" },
    "antigravity": { "label": "Antigravity" }
  }
  Set a provider to false to skip it. Without "claude", every ~/.claude* dir
  that has a login is picked up automatically.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: "boolean" },
    plain: { type: "boolean" },
    "no-color": { type: "boolean" },
    "no-email": { type: "boolean" },
    verbose: { type: "boolean", short: "v" },
    help: { type: "boolean", short: "h" },
    version: { type: "boolean" },
  },
});

if (values.help) {
  console.log(HELP);
  process.exit(0);
}
if (values.version) {
  console.log(VERSION);
  process.exit(0);
}

const cfg = await loadConfig();
const filters = positionals.map((p) => p.toLowerCase());

type Job = { provider: string; aliases?: string[]; label: string; run: () => Promise<AccountUsage> };
const jobs: Job[] = [];
for (const acct of cfg.claude || []) {
  jobs.push({ provider: "claude", label: acct.label ?? acct.configDir, run: () => fetchClaude(acct) });
}
if (cfg.codex !== false) {
  const accounts = Array.isArray(cfg.codex) ? cfg.codex : [cfg.codex ?? { label: "Codex" }];
  for (const acct of accounts) {
    const label = acct.label ?? acct.configDir ?? "Codex";
    jobs.push({ provider: "codex", label, run: () => fetchCodex(acct) });
  }
}
if (cfg.cursor !== false) {
  const label = cfg.cursor?.label ?? "Cursor";
  jobs.push({ provider: "cursor", label, run: () => fetchCursor(label) });
}
if (cfg.antigravity !== false) {
  const label = cfg.antigravity?.label ?? "Antigravity";
  jobs.push({ provider: "antigravity", aliases: ["agy"], label, run: () => fetchAntigravity(label) });
}

const selected = filters.length
  ? jobs.filter((j) => filters.some((f) => j.provider === f || j.aliases?.includes(f) || j.label.toLowerCase().includes(f)))
  : jobs;
if (!selected.length) {
  console.error(`No accounts match: ${positionals.join(" ")}`);
  process.exit(2);
}

const tty = process.stdout.isTTY && !values.json;
if (tty) process.stderr.write("Fetching usage…\r");
const results = await Promise.all(selected.map((j) => j.run()));
if (tty) process.stderr.write("\x1b[2K\r");

const now = new Date();
for (const r of results) for (const m of r.meters) m.pace = computePace(m, now);

if (values.json) {
  console.log(JSON.stringify(results, null, 2));
} else {
  const plain = values.plain || !process.stdout.isTTY;
  console.log(
    render(results, {
      color: !plain && !values["no-color"] && !process.env.NO_COLOR,
      unicode: !plain,
      showEmail: !values["no-email"],
      verbose: !!values.verbose,
    }),
  );
}
process.exit(results.some((r) => r.error) ? 1 : 0);
