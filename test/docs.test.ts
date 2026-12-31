import assert from "node:assert/strict";
import { test } from "node:test";

process.env.KV_REST_API_URL = "http://redis.test";
process.env.KV_REST_API_TOKEN = "t";
process.env.VERCEL_PROJECT_PRODUCTION_URL = "bot.example.com";

import channel from "../agent/channels/docs";
import { applyEdits, createDoc, docPage, docUrl, isDocId, listDocs, readDoc, updateDoc, type Doc } from "../agent/lib/docs";
import { cleanHtml, innerPage, readCheck } from "../agent/lib/pages";
import { toRcsText } from "../agent/lib/rcs-format";

/** Upstash's REST API for the few commands documents use. */
const values = new Map<string, string>();
const lists = new Map<string, string[]>();
const hashes = new Map<string, Record<string, any>>();
const run = ([cmd, key, ...a]: any[]): unknown => {
  const list = lists.get(key) ?? [];
  switch (String(cmd).toLowerCase()) {
    case "get": return values.get(key) ?? null;
    case "set": return values.set(key, a[0]) && "OK";
    case "lrange": return list.slice(0, Number(a[1]) + 1);
    case "lrem": return lists.set(key, list.filter((x) => x !== (typeof a[1] === "string" ? a[1] : JSON.stringify(a[1])))) && 1;
    case "hset": return hashes.set(key, { ...hashes.get(key), [a[0]]: JSON.parse(a[1]) }) && 1;
    case "lpush": return lists.set(key, [a[0], ...list]) && 1;
    default: return 1;
  }
};
globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
  const body = JSON.parse(String(init.body));
  const b64 = (v: unknown): unknown => (typeof v === "string" && v !== "OK" ? Buffer.from(v).toString("base64") : Array.isArray(v) ? v.map(b64) : v);
  const encoded = new Headers(init.headers).get("upstash-encoding") === "base64";
  const one = (c: any[]) => ({ result: encoded ? b64(run(c)) : run(c) });
  return Response.json(Array.isArray(body[0]) ? body.map(one) : one(body));
}) as typeof fetch;

const doc = (content: string, title = "T"): Doc => ({ id: "a".repeat(24), conv: "c", title, content, createdAt: 0, updatedAt: 0 });

test("a document is written, changed at the same link and listed once; another chat can't change it", async () => {
  const a = await createDoc("chat-a", "Trip", "# Day 1");
  assert.ok(isDocId(a.id));
  const b = await createDoc("chat-a", "Chili", "beans");
  assert.equal((await updateDoc("chat-a", a.id, { content: "# Day 2" }))?.title, "Trip");
  assert.equal((await readDoc(a.id))?.content, "# Day 2");
  assert.deepEqual((await listDocs("chat-a")).map((d) => d.id), [a.id, b.id]);
  assert.equal(await updateDoc("chat-b", a.id, { content: "x" }), null);
  assert.equal(await readDoc("../outbox"), null);
});

test("every page is in the chat's index, with who asked and its link but not its text", async () => {
  const ids: string[] = [];
  for (let i = 0; i < 25; i++) ids.push((await createDoc("chat-i", `Page ${i}`, "<p>secret</p>", true, "Sam", 1000)).id);
  await updateDoc("chat-i", ids[0]!, { title: "Renamed" }, 2000);
  const index = hashes.get("gm:doc-index:chat-i")!;
  assert.equal(Object.keys(index).length, 25, "the short list keeps 20");
  assert.deepEqual(index[ids[0]!], { id: ids[0], title: "Renamed", html: true, by: "Sam", createdAt: 1000, updatedAt: 2000, url: `https://bot.example.com/doc/${ids[0]}` });
});

test("the link survives the reply's formatting", () => {
  const url = docUrl("0123456789abcdef01234567")!;
  assert.equal(url, "https://bot.example.com/doc/0123456789abcdef01234567");
  assert.equal(toRcsText(`Here: ${url}`), `Here: ${url}`);
});

test("the page renders Markdown and nothing that runs or loads", () => {
  const html = docPage(doc('## Plan\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) ![p](https://e.com/p.png)', '"><script>t</script>'));
  assert.match(html, /<h2>Plan<\/h2>/);
  assert.match(html, /<td>1<\/td>/);
  assert.doesNotMatch(html, /<script|<img|href="javascript/);
});

test("GET /doc/:id: page, plain text, 404", async () => {
  const made = await createDoc("chat-a", "Trip", "**hi**");
  const route = (channel as any).routes.find((r: any) => r.path === "/doc/:id");
  const get = (id: string, q = "") => route.handler(new Request(`https://bot.example.com/doc/${id}${q}`), { params: { id } }) as Promise<Response>;
  const page = await get(made.id);
  assert.match(await page.text(), /<strong>hi<\/strong>/);
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
  const raw = await get(made.id, "?raw");
  assert.equal(await raw.text(), "**hi**");
  assert.match(raw.headers.get("content-type")!, /text\/plain/);
  assert.equal((await get("b".repeat(24))).status, 404);
});

test("an interactive page runs only inside its frame, sealed", async () => {
  const made = await createDoc("chat-a", 'Spin <the> "wheel"', "<!DOCTYPE html><html><body><button>Spin</button></body></html>", true);
  await updateDoc("chat-a", made.id, { title: "Wheel" });
  assert.equal((await readDoc(made.id))?.html, true, "an update keeps it a page");
  const route = (channel as any).routes.find((r: any) => r.path === "/doc/:id");
  const get = (q: string, dest?: string) =>
    route.handler(new Request(`https://bot.example.com/doc/${made.id}${q}`, { headers: dest ? { "sec-fetch-dest": dest } : {} }), { params: { id: made.id } }) as Promise<Response>;

  const outer = await get("", "document");
  const html = await outer.text();
  assert.doesNotMatch(html, /<button|<script|allow-same-origin|allow-top-navigation|allow-popups/);
  assert.match(html, /<iframe[^>]+sandbox="allow-scripts/);
  assert.match(outer.headers.get("content-security-policy")!, /frame-src 'self'/);

  const inner = await get("?run", "iframe");
  assert.match(await inner.text(), /<button>Spin/);
  const csp = inner.headers.get("content-security-policy")!;
  assert.match(csp, /default-src 'none'.*form-action 'none'.*sandbox allow-scripts/);
  assert.doesNotMatch(csp, /https?:|\*|allow-same-origin/);

  for (const dest of ["document", undefined]) assert.equal((await get("?run", dest)).headers.get("location"), `/doc/${made.id}`);
  const markdown = await createDoc("chat-a", "Doc", "<b>x</b>");
  const plain = (await route.handler(new Request(`https://bot.example.com/doc/${markdown.id}?run`, { headers: { "sec-fetch-dest": "iframe" } }), { params: { id: markdown.id } })) as Response;
  assert.match(await plain.text(), /&lt;b&gt;x/, "a Markdown document never runs as HTML");
});

test("edits apply once each or not at all", () => {
  assert.deepEqual(applyEdits("a b c", [{ old: "b", new: "$&x" }, { old: "c", new: "" }]), { content: "a $&x " });
  assert.match((applyEdits("a a", [{ old: "a", new: "b" }]) as { error: string }).error, /2 times/);
  assert.match((applyEdits("a", [{ old: "z", new: "b" }]) as { error: string }).error, /0 times/);
});

test("a fenced page is unwrapped, and the served one has a single doctype", () => {
  assert.equal(cleanHtml("```html\n<p>hi</p>\n```"), "<p>hi</p>");
  assert.equal(innerPage("<!doctype html>\n<p>hi</p>").match(/<!doctype/gi)?.length, 1);
});

test("the browser check reports errors, a blank page and sideways scrolling; anything unreadable is null", () => {
  const out = (errors: string[], console_: { type: string; text: string }[], seen: object) =>
    ["", { errors: errors.map((text) => ({ text })) }, { messages: console_ }, { result: JSON.stringify(seen) }]
      .map((d) => (d ? JSON.stringify({ success: true, data: d }) : ""))
      .join("\n@@page-check@@\n");
  assert.deepEqual(readCheck(out([], [{ type: "log", text: "x" }], { text: 5, things: 1, wide: 0 })), []);
  const bad = readCheck(out(["ReferenceError: a is not defined\n at file:///w/page-check-1.html:3:1"], [{ type: "error", text: "Blocked script-src-elem: https://cdn.x/y.js" }], { text: 0, things: 0, wide: 60 }))!;
  assert.equal(bad.length, 4);
  assert.match(bad[0], /a is not defined at page:3:1/);
  assert.equal(readCheck("nope"), null);
});
