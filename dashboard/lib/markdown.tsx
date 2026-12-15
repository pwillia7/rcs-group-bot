// Markdown → HTML for text the bot wrote (its instructions, skills, notes,
// journal). Some of it comes from the chat, so raw HTML is shown as text, links
// only keep http(s) and mailto, and images become links.

import { Marked, type Tokens } from "marked";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const safeHref = (href: string) => (/^(https?:|mailto:)/i.test(href.trim()) ? href.trim() : "");

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return esc(text);
    },
    link({ href, tokens }: Tokens.Link) {
      const text = this.parser.parseInline(tokens);
      const url = safeHref(href);
      return url ? `<a href="${esc(url)}" target="_blank" rel="noreferrer">${text}</a>` : text;
    },
    image({ href, text }: Tokens.Image) {
      const url = safeHref(href);
      return url ? `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(text || url)}</a>` : esc(text);
    },
  },
});

export function markdown(text: string): string {
  return marked.parse(text, { async: false });
}

/** For server components: <Markdown text={…} />. */
export function Markdown({ text, className = "prose" }: { text: string; className?: string }) {
  return <div className={className} dangerouslySetInnerHTML={{ __html: markdown(text) }} />;
}
