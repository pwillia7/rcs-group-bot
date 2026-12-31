// Picture links from the chat: public https only, at every hop, and never more than 20 MB read.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchPicture, isPrivateAddress } from "../agent/lib/fetch-picture";

const DNS: Record<string, string[]> = { "pics.example": ["93.184.216.34"], "inside.example": ["93.184.216.34", "10.0.0.5"], "meta.example": ["169.254.169.254"] };
const io = (answers: Record<string, () => Response>) => {
  const seen: string[] = [];
  return { seen, addresses: async (h: string) => DNS[h] ?? [], fetch: (async (u: URL) => (seen.push(String(u)), answers[String(u)]())) as unknown as typeof fetch };
};
const png = (body: BodyInit = "x") => new Response(body, { headers: { "content-type": "image/png" } });
const to = (location: string) => new Response(null, { status: 302, headers: { location } });

test("a picture, also behind a redirect to another public host", async () => {
  const net = io({ "https://pics.example/a": () => to("/b.png"), "https://pics.example/b.png": () => png("hello") });
  const got = await fetchPicture("https://pics.example/a", net);
  assert.equal(new TextDecoder().decode(got.bytes), "hello");
  assert.equal(got.mimeType, "image/png");
});

test("private addresses are never asked, by name, by number or through a redirect", async () => {
  const net = io({ "https://pics.example/a": () => to("https://meta.example/latest"), "https://pics.example/h": () => to("http://pics.example/x") });
  for (const u of ["https://inside.example/x", "https://meta.example/x", "https://127.0.0.1/x", "https://[::1]/x", "https://[::ffff:10.0.0.1]/x", "https://nowhere.example/x"])
    await assert.rejects(fetchPicture(u, net), /public address/, u);
  assert.deepEqual(net.seen, []);
  await assert.rejects(fetchPicture("https://pics.example/a", net), /public address/);
  await assert.rejects(fetchPicture("https://pics.example/h", net), /only https/);
  await assert.rejects(fetchPicture("http://pics.example/a", net), /only https/);
  assert.deepEqual(net.seen, ["https://pics.example/a", "https://pics.example/h"]);
});

test("the download stops at the limit; loops and other files are refused", async () => {
  let sent = 0;
  const endless = () => png(new ReadableStream({ pull: (c) => (sent++, c.enqueue(new Uint8Array(1024 * 1024))) }));
  const net = io({ "https://pics.example/big": endless, "https://pics.example/loop": () => to("/loop"), "https://pics.example/page": () => new Response("<html>", { headers: { "content-type": "text/html" } }) });
  await assert.rejects(fetchPicture("https://pics.example/big", net), /over 20 MB/);
  assert.ok(sent < 30, `read ${sent} MB`);
  await assert.rejects(fetchPicture("https://pics.example/loop", net), /too many times/);
  await assert.rejects(fetchPicture("https://pics.example/page", net), /isn't a picture/);
});

test("address ranges", () => {
  for (const ip of ["10.1.2.3", "192.168.1.1", "172.20.0.1", "100.100.1.1", "::1", "fd00::1", "fe80::1", "::ffff:192.168.0.1", "::ffff:c0a8:1", "junk"]) assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.ok(!isPrivateAddress(ip), ip);
});
