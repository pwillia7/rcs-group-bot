// The dashboard site (dashboard/ in this repo) caches each kind of data until
// told it changed. Call this after a change it shows: POST DASHBOARD_URL/api/revalidate
// with DASHBOARD_REVALIDATE_SECRET and the tags (dashboard/lib/data/tags.ts).
// Unset DASHBOARD_URL = no dashboard, and this does nothing.
// Never throws, never waits more than 10 s: a failure only delays the page.

export type DashboardTag = "journal" | "status" | "docs";

export async function refreshDashboard(...tags: DashboardTag[]): Promise<void> {
  const url = process.env.DASHBOARD_URL;
  const secret = process.env.DASHBOARD_REVALIDATE_SECRET;
  if (!url || !secret || !tags.length) return;
  await fetch(new URL("/api/revalidate", url), {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ tags }),
    signal: AbortSignal.timeout(10_000),
  })
    .then((res) => {
      if (!res.ok) console.warn(`[dashboard] refresh ${tags.join(",")}: HTTP ${res.status}`);
    })
    .catch((error) => console.warn(`[dashboard] refresh ${tags.join(",")} failed`, error));
}
