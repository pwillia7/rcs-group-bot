// Runs after `eve build` (package.json "build"). On production builds it
// uploads what the bot is made of to the private Blob store as
// dashboard/manifest.json, for the dashboard (dashboard/ in this repo):
// its instructions (the static part of the system prompt), tools, skills,
// schedules, subagents, and the last 30 days of commits on main. Then it asks
// the dashboard to refresh. A failure here never fails the build.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { put } from "@vercel/blob";

const ROOT = process.cwd();
const AGENT = join(ROOT, "agent");
const REPO = process.env.GITHUB_REPO ?? (process.env.VERCEL_GIT_REPO_OWNER ? `${process.env.VERCEL_GIT_REPO_OWNER}/${process.env.VERCEL_GIT_REPO_SLUG}` : "");

async function commits() {
  const token = process.env.EVE_SELF_MODIFICATION_GITHUB_TOKEN;
  if (!token || !REPO) return [];
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const out = [];
  for (let page = 1; page <= 3; page++) {
    const q = new URLSearchParams({ sha: "main", since, per_page: "100", page: String(page) });
    const res = await fetch(`https://api.github.com/repos/${REPO}/commits?${q}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
    const raw = await res.json();
    for (const c of raw) {
      if (c.parents.length > 1) continue;
      const [subject, ...rest] = c.commit.message.split("\n");
      const body = rest.filter((l) => !/^(co-authored-by|signed-off-by):/i.test(l.trim())).join("\n").trim();
      out.push({ sha: c.sha.slice(0, 7), at: c.commit.committer?.date ?? c.commit.author?.date ?? "", subject: subject.trim(), body });
    }
    if (raw.length < 100) break;
  }
  return out;
}

async function main() {
  if (process.env.VERCEL_ENV !== "production") return console.log("[dashboard-manifest] not a production build, skipping");
  if (!process.env.BLOB_READ_WRITE_TOKEN) return console.warn("[dashboard-manifest] no BLOB_READ_WRITE_TOKEN, skipping");
  const summary = JSON.parse(readFileSync(join(ROOT, ".eve/agent-summary.json"), "utf8"));
  const manifest = {
    builtAt: Date.now(),
    commit: { sha: (process.env.VERCEL_GIT_COMMIT_SHA ?? "").slice(0, 7), message: process.env.VERCEL_GIT_COMMIT_MESSAGE ?? "" },
    instructions: summary.instructions.map((i) => ({ path: i.logicalPath, content: i.content })),
    // eve's own tools (bash, read_file, browser...) are listed too; `ours` marks the ones in agent/tools.
    tools: summary.tools
      .map((t) => ({ name: t.name, description: t.description ?? "", ours: existsSync(join(AGENT, t.logicalPath ?? "-")) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    skills: summary.skills.map((s) => {
      const file = join(AGENT, s.logicalPath ?? "-");
      return { name: s.name, description: s.description ?? "", body: existsSync(file) ? readFileSync(file, "utf8") : "" };
    }),
    schedules: summary.schedules.map((s) => ({ name: s.name, cron: s.cron, timezone: s.timezone ?? "UTC" })),
    subagents: summary.subagents.map((s) => ({ name: s.name, description: s.description ?? "" })),
    changelog: await commits().catch((error) => (console.warn("[dashboard-manifest] commits failed", error), [])),
  };
  await put("dashboard/manifest.json", JSON.stringify(manifest), { access: "private", contentType: "application/json", allowOverwrite: true });
  console.log(`[dashboard-manifest] uploaded: ${manifest.tools.length} tools, ${manifest.skills.length} skills, ${manifest.changelog.length} commits`);

  const url = process.env.DASHBOARD_URL;
  const secret = process.env.DASHBOARD_REVALIDATE_SECRET;
  if (url && secret) {
    const res = await fetch(new URL("/api/revalidate", url), {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ tags: ["bot-manifest"] }),
      signal: AbortSignal.timeout(10_000),
    });
    console.log(`[dashboard-manifest] dashboard refresh: HTTP ${res.status}`);
  }
}

main().catch((error) => console.warn("[dashboard-manifest] failed (build continues)", error));
