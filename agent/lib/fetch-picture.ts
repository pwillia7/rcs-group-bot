// Downloads a picture from a link someone in the chat (or a web search) gave.
// The link isn't trusted: https only, public addresses only at every redirect,
// and the download stops at the size limit instead of being checked after it.

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import type { Input } from "./magick";

const UA = "Mozilla/5.0 (compatible; rcs-group-bot-images/1.0)";
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const reserved = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const)
  reserved.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) reserved.addSubnet(net, bits, "ipv6");

export function isPrivateAddress(ip: string): boolean {
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)?.[1];
  if (mapped) return isPrivateAddress(mapped);
  const kind = isIP(ip);
  // Not an address, or an IPv4 one hidden in IPv6 hex: don't go there.
  return !kind || /^::ffff:/i.test(ip) || reserved.check(ip, kind === 6 ? "ipv6" : "ipv4");
}

type Io = { fetch: typeof fetch; addresses: (host: string) => Promise<string[]> };
const net: Io = { fetch: (...a) => fetch(...a), addresses: async (host) => (await lookup(host, { all: true })).map((a) => a.address) };

async function assertPublic(url: URL, io: Io): Promise<void> {
  if (url.protocol !== "https:") throw new Error("only https picture links work");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const ips = isIP(host) ? [host] : await io.addresses(host);
  if (!ips.length || ips.some(isPrivateAddress)) throw new Error(`${url.hostname} isn't a public address`);
}

/** Download an https picture (a meme template, a link someone gave). */
export async function fetchPicture(link: string, io: Io = net): Promise<Input> {
  if (!link.startsWith("https://")) throw new Error("only https picture links work");
  let url = new URL(link);
  const signal = AbortSignal.timeout(20_000);
  for (let hop = 0; ; hop++) {
    await assertPublic(url, io);
    const res = await io.fetch(url, { headers: { "User-Agent": UA }, redirect: "manual", signal });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (next) {
      await res.body?.cancel();
      if (hop >= MAX_REDIRECTS) throw new Error(`${link} redirects too many times`);
      url = new URL(next, url);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${link}`);
    const mimeType = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    if (!mimeType.startsWith("image/")) throw new Error(`${link} isn't a picture (${mimeType || "no type"})`);
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of res.body ?? []) {
      size += part.length;
      if (size > MAX_INPUT_BYTES) throw new Error(`${link} is over 20 MB`); // leaving the loop cancels the download
      parts.push(part);
    }
    return { bytes: new Uint8Array(Buffer.concat(parts)), mimeType };
  }
}
