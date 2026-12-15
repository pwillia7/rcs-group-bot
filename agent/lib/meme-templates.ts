// Finding a meme's blank picture, and where its text goes, for make_meme.
//
// 1. memegen.link's ~200 templates: blank picture from its API, text boxes
//    from the template's config.yml in its GitHub repo (anchor and scale as
//    fractions of the picture), so drake/db/gru get text in the right panels.
// 2. imgflip's 100 most-captioned templates (keyless API): blank picture and
//    box count, no positions (top/bottom, or spread down the picture).
// 3. Anything else: imgflip's own meme search (no key), whose first result
//    page carries the original picture.

const MEMEGEN = "https://api.memegen.link";
const MEMEGEN_CONFIG = "https://raw.githubusercontent.com/jacebrowning/memegen/main/templates";
const IMGFLIP = "https://api.imgflip.com/get_memes";
const UA = "Mozilla/5.0 (compatible; rcs-group-bot-meme-lookup/1.0)";

/** A text slot as fractions of the picture (memegen's config.yml). */
export type Slot = {
  x: number;
  y: number;
  width: number;
  height: number;
  font?: string;
  color?: "white" | "black";
  align?: "center" | "left" | "right";
  upper?: boolean;
  angle?: number;
};

export type Template = {
  /** Where it came from, for the reply and the log. */
  source: "memegen" | "imgflip" | "web";
  id: string;
  name: string;
  image: string;
  /** Text slots in order; empty = top/bottom. */
  slots: Slot[];
  /** How many text lines it takes, if known. */
  lines?: number;
  /** memegen's example text (what each slot is for). */
  example?: string[];
  page?: string;
};

type MemegenTemplate = { id: string; name: string; lines?: number; blank?: string; keywords?: string[]; example?: { text?: string[] }; source?: string };
type ImgflipMeme = { id: string; name: string; url: string; box_count: number };

const normal = (s: string) =>
  s
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/^the\s+|\s+(meme|template)s?$/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function wordsMatch(hay: string, q: string): boolean {
  const h = normal(hay);
  const words = normal(q).split(" ").filter(Boolean);
  return words.length > 0 && words.every((w) => h.includes(w));
}

export async function memegenTemplates(): Promise<MemegenTemplate[]> {
  const res = await fetch(`${MEMEGEN}/templates`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`memegen HTTP ${res.status}`);
  return (await res.json()) as MemegenTemplate[];
}

async function imgflipTemplates(): Promise<ImgflipMeme[]> {
  const res = await fetch(IMGFLIP, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`imgflip HTTP ${res.status}`);
  const body = (await res.json()) as { success?: boolean; data?: { memes?: ImgflipMeme[] } };
  return body.data?.memes ?? [];
}

/** The `text:` list of a memegen config.yml (flat key: value entries). */
export function parseSlots(yaml: string): Slot[] {
  const slots: Slot[] = [];
  let inText = false;
  let cur: Record<string, string> | null = null;
  const flush = () => {
    if (!cur) return;
    const n = (k: string, d: number) => (cur![k] != null && !Number.isNaN(Number(cur![k])) ? Number(cur![k]) : d);
    const color = cur.color?.toLowerCase();
    slots.push({
      x: n("anchor_x", 0),
      y: n("anchor_y", 0),
      width: n("scale_x", 1),
      height: n("scale_y", 0.2),
      font: cur.font,
      color: color === "black" ? "black" : "white",
      align: cur.align === "left" || cur.align === "right" ? cur.align : "center",
      upper: (cur.style ?? "upper") === "upper",
      angle: n("angle", 0),
    });
    cur = null;
  };
  for (const raw of yaml.split(/\r?\n/)) {
    if (/^\S/.test(raw)) {
      flush();
      inText = /^text:\s*$/.test(raw);
      continue;
    }
    if (!inText) continue;
    const m = raw.match(/^\s*(-\s+)?([a-z_]+):\s*(.*?)\s*$/);
    if (!m) continue;
    if (m[1]) {
      flush();
      cur = {};
    }
    if (cur) cur[m[2]] = m[3].replace(/^["']|["']$/g, "");
  }
  flush();
  return slots;
}

/**
 * The template's own picture from the repo: the API's blank carries a
 * "Memegen.link" watermark. Falls back to the API's blank.
 */
async function memegenPicture(id: string, blank: string): Promise<string> {
  for (const ext of ["png", "jpg", "gif", "jpeg"]) {
    const url = `${MEMEGEN_CONFIG}/${encodeURIComponent(id)}/default.${ext}`;
    try {
      const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(8_000) });
      if (res.ok) return url;
    } catch {
      // try the next extension
    }
  }
  return blank;
}

async function memegenSlots(id: string): Promise<Slot[]> {
  try {
    const res = await fetch(`${MEMEGEN_CONFIG}/${encodeURIComponent(id)}/config.yml`, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? parseSlots(await res.text()) : [];
  } catch {
    return [];
  }
}

export function ogImage(html: string): string | undefined {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/property=["']og:image["']/i.test(tag)) continue;
    const url = tag.match(/content=["']([^"']+)["']/i)?.[1]?.replace(/&amp;/g, "&");
    // Skip site logos (KYM's search and listing pages use its logo).
    if (url?.startsWith("https://") && !/\/assets\/|logo/i.test(url)) return url;
  }
  // imgflip template pages (/meme/...) have no og:image; their first picture is the template.
  const flip = html.match(/(?:https:)?\/\/i\.imgflip\.com\/[0-9a-z]+\.(?:jpg|png)/i)?.[0];
  return flip ? (flip.startsWith("//") ? `https:${flip}` : flip) : undefined;
}

async function isImage(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel();
    return res.ok && (res.headers.get("content-type") ?? "").startsWith("image/");
  } catch {
    return false;
  }
}

/** The meme's own picture from imgflip's search: the first result's page. */
async function findOnWeb(name: string): Promise<Template | { error: string }> {
  try {
    const res = await fetch(`https://imgflip.com/memesearch?q=${encodeURIComponent(name)}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { error: `imgflip search failed (HTTP ${res.status})` };
    // Best name match first; imgflip's own order isn't always the meme asked for.
    const words = normal(name).split(" ").filter(Boolean);
    const score = (path: string) => words.filter((w) => normal(path.split("/").pop()!.replace(/-/g, " ")).includes(w)).length;
    const pages = [...new Set([...(await res.text()).matchAll(/href="(\/meme\/\d+\/[^"]+)"/g)].map((m) => m[1]))]
      .filter((p) => score(p) > 0)
      .sort((a, b) => score(b) - score(a))
      .slice(0, 3);
    for (const path of pages) {
      const page = `https://imgflip.com${path}`;
      const html = await fetch(page, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10_000) }).then((r) => (r.ok ? r.text() : ""));
      const image = html && ogImage(html);
      if (image && (await isImage(image))) return { source: "web", id: page, name: path.split("/").pop()!.replace(/-/g, " "), image, slots: [], page };
    }
  } catch (error) {
    return { error: `imgflip search failed (${error instanceof Error ? error.message : String(error)})` };
  }
  return { error: `couldn't find the "${name}" meme on imgflip` };
}

/** Find a meme's blank picture by name, from the most to the least exact source. */
export async function findTemplate(name: string): Promise<Template | { error: string }> {
  const q = normal(name);
  try {
    const all = await memegenTemplates();
    const hit =
      all.find((t) => t.id === q.replace(/ /g, "") || normal(t.name) === q || normal(t.id) === q) ??
      all.find((t) => wordsMatch(`${t.id} ${t.name}`, q)) ??
      all.find((t) => wordsMatch(`${t.id} ${t.name} ${(t.keywords ?? []).join(" ")}`, q));
    if (hit?.blank)
      return {
        source: "memegen",
        id: hit.id,
        name: hit.name,
        image: await memegenPicture(hit.id, hit.blank),
        slots: await memegenSlots(hit.id),
        lines: hit.lines,
        example: hit.example?.text,
        page: hit.source,
      };
  } catch (error) {
    console.warn("[meme] memegen templates unavailable", error);
  }
  try {
    const flip = await imgflipTemplates();
    const hit = flip.find((m) => normal(m.name) === q) ?? flip.find((m) => wordsMatch(m.name, q));
    if (hit) return { source: "imgflip", id: hit.id, name: hit.name, image: hit.url, slots: [], lines: hit.box_count };
  } catch (error) {
    console.warn("[meme] imgflip templates unavailable", error);
  }
  return findOnWeb(name);
}

/** Templates matching `q` (memegen, then imgflip), one line each, for make_meme's search. */
export async function searchTemplates(q: string): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  try {
    for (const t of await memegenTemplates()) {
      if (q.trim() && !wordsMatch(`${t.id} ${t.name} ${(t.keywords ?? []).join(" ")}`, q)) continue;
      seen.add(normal(t.name));
      const ex = t.example?.text?.filter(Boolean);
      out.push(`${t.name} (${t.lines ?? 2} lines${ex?.length ? `, e.g. ${ex.map((x) => JSON.stringify(x)).join(" / ")}` : ""})`);
    }
  } catch {
    // fall through to imgflip
  }
  try {
    for (const m of await imgflipTemplates()) {
      if ((q.trim() && !wordsMatch(m.name, q)) || seen.has(normal(m.name))) continue;
      out.push(`${m.name} (${m.box_count} lines)`);
    }
  } catch {
    // nothing more
  }
  return out;
}
