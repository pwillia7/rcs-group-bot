// Title and description of a shared link, for the Links page. Fetched once per
// URL and cached ("use cache: remote"): for good once a title is found, for a
// few hours when the page didn't answer.

import { cacheLife } from "next/cache";

export type LinkMeta = { title?: string; description?: string; site?: string };

const MAX_BYTES = 256 * 1024; // the <head> is near the top
const TIMEOUT_MS = 5000;

/** Only public http(s) hosts: the URLs come from the chat. */
function fetchable(raw: string): URL | null {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    const h = u.hostname;
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^[\d.]+$/.test(h) || h.includes(":")) return null;
    return u;
  } catch {
    return null;
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/\s+/g, " ")
    .trim();

function meta(html: string, ...names: string[]): string | undefined {
  for (const name of names) {
    const tag = new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*>`, "i").exec(html)?.[0];
    const content = tag && /content=["']([^"']*)["']/i.exec(tag)?.[1];
    if (content) return decode(content);
  }
  return undefined;
}

async function readHead(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (new TextDecoder().decode(value).includes("</head>")) break;
  }
  await reader.cancel().catch(() => {});
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const getJson = async (url: string) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: "application/json" } });
  return res.ok ? res.json() : null;
};
const stripHtml = (html: string) => decode(html.replace(/<[^>]+>/g, " "));

/**
 * Sites that block a plain page fetch (bot checks, consent pages) but have an
 * open API: YouTube oEmbed, Civitai's model API, GitHub's repo API.
 */
async function fromApi(u: URL): Promise<LinkMeta | null> {
  const host = u.hostname.replace(/^www\.|^m\./, "");
  if (host === "youtube.com" || host === "youtu.be" || host === "music.youtube.com") {
    // oEmbed doesn't take Shorts links; the same video as a watch link works.
    const short = /^\/shorts\/([\w-]+)/.exec(u.pathname)?.[1];
    const target = short ? `https://www.youtube.com/watch?v=${short}` : u.href;
    const j = await getJson(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(target)}`);
    return j?.title ? { title: j.title, description: j.author_name ? `YouTube · ${j.author_name}` : undefined, site: "YouTube" } : null;
  }
  if (host === "civitai.com") {
    const id = /\/models\/(\d+)/.exec(u.pathname)?.[1];
    if (!id) return null;
    const j = await getJson(`https://civitai.com/api/v1/models/${id}`);
    if (!j?.name) return null;
    const kind = [j.type, j.modelVersions?.[0]?.baseModel].filter(Boolean).join(" · ");
    const about = j.description ? stripHtml(j.description) : "";
    return { title: j.name, description: [kind, about].filter(Boolean).join(" — ").slice(0, 300), site: "Civitai" };
  }
  if (host === "github.com") {
    const [owner, repo] = u.pathname.split("/").filter(Boolean);
    if (!owner || !repo) return null;
    const j = await getJson(`https://api.github.com/repos/${owner}/${repo}`);
    return j?.full_name ? { title: j.full_name, description: j.description ?? undefined, site: "GitHub" } : null;
  }
  return null;
}

async function fetchLinkMeta(url: string): Promise<LinkMeta> {
  const u = fetchable(url);
  if (!u) return {};
  try {
    const api = await fromApi(u).catch(() => null);
    if (api) return Object.fromEntries(Object.entries(api).filter(([, v]) => v)) as LinkMeta;
    const res = await fetch(u, {
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "user-agent": "Mozilla/5.0 (compatible; link-preview)", accept: "text/html" },
    });
    if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) return {};
    const html = await readHead(res);
    const plain = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1];
    const title = meta(html, "og:title", "twitter:title") ?? (plain ? decode(plain) : undefined);
    const description = meta(html, "og:description", "twitter:description", "description");
    const site = meta(html, "og:site_name");
    return {
      ...(title ? { title: title.slice(0, 200) } : {}),
      ...(description ? { description: description.slice(0, 300) } : {}),
      ...(site ? { site: site.slice(0, 80) } : {}),
    };
  } catch {
    return {};
  }
}

export async function readLinkMeta(url: string): Promise<LinkMeta> {
  "use cache: remote";
  const found = await fetchLinkMeta(url);
  // A found title is kept for good; a page that didn't answer gets another try in a few hours.
  if (found.title) cacheLife("max");
  else cacheLife("hours");
  return found;
}

/** Metadata for many links, a few at a time. */
export async function readLinkMetas(urls: string[], concurrency = 8): Promise<Map<string, LinkMeta>> {
  const out = new Map<string, LinkMeta>();
  const unique = [...new Set(urls)];
  for (let i = 0; i < unique.length; i += concurrency) {
    const batch = unique.slice(i, i + concurrency);
    const metas = await Promise.all(batch.map((u) => readLinkMeta(u)));
    batch.forEach((u, j) => out.set(u, metas[j]));
  }
  return out;
}
