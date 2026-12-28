import { defineChannel, GET } from "eve/channels";

import { docPage, readDoc } from "../lib/docs";
import { FRAME_CSP, INNER_CSP, innerPage } from "../lib/pages";

// GET /doc/<id>: a document the bot wrote (lib/docs.ts), as a page, or as
// plain text with ?raw. No sign-in: whoever has the link can read it.
// ?run is an interactive page itself, for the frame around it only (lib/pages.ts).

const HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const HTML = "text/html; charset=utf-8";

export default defineChannel({
  routes: [
    GET("/doc/:id", async (request, { params }) => {
      const doc = await readDoc(params.id ?? "");
      if (!doc) return new Response("This document doesn't exist, or it has expired.", { status: 404, headers: HEADERS });
      const query = new URL(request.url).searchParams;
      if (query.has("raw")) return new Response(doc.content, { headers: { ...HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
      if (doc.html && query.has("run")) {
        // Opened on its own it could send people to another site: back to the framed page.
        if (request.headers.get("sec-fetch-dest") !== "iframe") return new Response(null, { status: 302, headers: { ...HEADERS, Location: `/doc/${doc.id}` } });
        return new Response(innerPage(doc.content), { headers: { ...HEADERS, "Content-Type": HTML, "Content-Security-Policy": INNER_CSP } });
      }
      return new Response(docPage(doc), { headers: { ...HEADERS, "Content-Type": HTML, ...(doc.html ? { "Content-Security-Policy": FRAME_CSP } : {}) } });
    }),
  ],
});
