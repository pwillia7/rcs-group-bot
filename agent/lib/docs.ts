import { randomBytes } from "node:crypto";

import MarkdownIt from "markdown-it";

import { refreshDashboard } from "./dashboard";
import { framePage } from "./pages";
import { keys, redis } from "./redis";

// Documents the bot writes for the group (tools/document.ts), served as web
// pages by channels/docs.ts. Kept in our own Redis instead of a paste site:
// they can be edited, and they go away. A page needs no sign-in, so its link
// is the only lock: ids are random, and pages ask not to be indexed.

export type Doc = { id: string; conv: string; title: string; content: string; /** `content` is an interactive page (lib/pages.ts), not Markdown. */ html?: boolean; /** Chat name of whoever asked for it. */ by?: string; createdAt: number; updatedAt: number };
export type DocRef = Pick<Doc, "id" | "title" | "updatedAt">;

/** What the dashboard's Pages lists. */
export type DocEntry = Omit<Doc, "conv" | "content"> & { url: string };
export const docEntry = ({ conv: _conv, content: _content, ...rest }: Doc): DocEntry => ({ ...rest, url: docUrl(rest.id) ?? "" });

export const MAX_DOC_CHARS = 60_000;
/** Counted from the last change. */
export const DOC_TTL_DAYS = 365;
const DOC_TTL_S = DOC_TTL_DAYS * 24 * 3600;
const LISTED = 20;

/** Letters and digits only: toRcsText would eat underscores in a link. */
export const isDocId = (id: string) => /^[0-9a-f]{24}$/.test(id);

/** Its public address. The deployment's own URL needs a Vercel login; the production domain doesn't. */
export function docUrl(id: string): string | undefined {
  const base = process.env.DOCS_URL ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : undefined);
  return base ? new URL(`/doc/${id}`, base).href : undefined;
}

export async function readDoc(id: string): Promise<Doc | null> {
  return isDocId(id) ? redis().get<Doc>(keys.doc(id)) : null;
}

/** This chat's documents, last changed first. */
export async function listDocs(conv: string): Promise<DocRef[]> {
  const refs = await redis().lrange<DocRef>(keys.docs(conv), 0, LISTED - 1);
  return refs;
}

async function store(doc: Doc): Promise<Doc> {
  const r = redis();
  const key = keys.docs(doc.conv);
  const old = (await r.lrange<DocRef>(key, 0, LISTED - 1)).filter((d) => d.id === doc.id);
  const p = r.pipeline().set(keys.doc(doc.id), doc, { ex: DOC_TTL_S });
  for (const d of old) p.lrem(key, 0, d);
  const ref: DocRef = { id: doc.id, title: doc.title, updatedAt: doc.updatedAt };
  await p.lpush(key, ref).ltrim(key, 0, LISTED - 1).expire(key, DOC_TTL_S).hset(keys.docIndex(doc.conv), { [doc.id]: JSON.stringify(docEntry(doc)) }).exec();
  await refreshDashboard("docs");
  return doc;
}

export async function createDoc(conv: string, title: string, content: string, html = false, by = "", now = Date.now()): Promise<Doc> {
  return store({ id: randomBytes(12).toString("hex"), conv, title, content, ...(html ? { html } : {}), ...(by ? { by } : {}), createdAt: now, updatedAt: now });
}

/** Change a document at the same link. Null when this chat has no such document. */
export async function updateDoc(conv: string, id: string, change: { title?: string; content?: string }, now = Date.now()): Promise<Doc | null> {
  const doc = await readDoc(id);
  if (!doc || doc.conv !== conv) return null;
  return store({ ...doc, title: change.title ?? doc.title, content: change.content ?? doc.content, updatedAt: now });
}

// html: false shows raw HTML as text, and markdown-it refuses javascript: links.
// Pictures are off: loading one would tell its host who opened the page.
const md = new MarkdownIt({ html: false, linkify: true, breaks: true }).disable("image");

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const CSS = `:root{color-scheme:light dark}
body{margin:0 auto;max-width:42rem;padding:1.5rem 1.1rem 4rem;font:1.05rem/1.6 system-ui,sans-serif;overflow-wrap:break-word;color:light-dark(#1d1d1f,#e8e8ea);background:light-dark(#fff,#161618)}
h1,h2,h3{line-height:1.25;margin:1.8em 0 .5em}h1{font-size:1.7rem}h2{font-size:1.3rem}h3{font-size:1.1rem}header h1{margin:0}
header{margin-bottom:1.5rem;padding-bottom:1rem;border-bottom:1px solid light-dark(#ddd,#3a3a3e)}
small{color:light-dark(#666,#a0a0a6)}a{color:light-dark(#0b57d0,#8ab4f8)}li{margin:.25em 0}
pre,code{font-family:ui-monospace,monospace;font-size:.9em;background:light-dark(#f2f2f4,#26262a);border-radius:.3rem}code{padding:.1em .3em}pre{padding:.8rem;overflow-x:auto}pre code{padding:0}
blockquote{margin:1em 0;padding-left:1em;border-left:3px solid light-dark(#ccc,#4a4a50)}
table{display:block;overflow-x:auto;border-collapse:collapse}th,td{padding:.4em .7em;border:1px solid light-dark(#ddd,#3a3a3e);text-align:left}`;

/** `content` with each `old` swapped for its `new`, or why not: every `old` must be there exactly once. */
export function applyEdits(content: string, edits: { old: string; new: string }[]): { content: string } | { error: string } {
  for (const [i, e] of edits.entries()) {
    const n = content.split(e.old).length - 1;
    if (n !== 1) return { error: `edit ${i + 1}: its \`old\` text is in the document ${n} times; it must be there exactly once, copied exactly` };
    content = content.replace(e.old, () => e.new);
  }
  return { content };
}

export function docPage(doc: Doc): string {
  if (doc.html) return framePage(escape(doc.title));
  const when = new Intl.DateTimeFormat("en-US", { timeZone: process.env.BOT_TIMEZONE ?? "America/New_York", dateStyle: "medium", timeStyle: "short" }).format(doc.updatedAt);
  const title = escape(doc.title);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta property="og:title" content="${title}"><title>${title}</title><style>${CSS}</style></head>
<body><header><h1>${title}</h1><small>Updated ${when} · <a href="?raw">Plain text</a></small></header>
<main>${md.render(doc.content)}</main></body></html>`;
}
