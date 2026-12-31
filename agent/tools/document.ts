import { defineTool } from "eve/tools";
import { z } from "zod";

import { applyEdits, createDoc, docUrl, DOC_TTL_DAYS, listDocs, MAX_DOC_CHARS, readDoc, updateDoc } from "../lib/docs";
import { checkPage, cleanHtml } from "../lib/pages";

/** After an interactive page is saved: what a browser made of it. */
function checked(problems: string[] | null): string {
  if (!problems) return "It couldn't be checked in a browser this time.";
  if (!problems.length) return "Checked in a browser at phone size: it loads without errors (nothing was clicked).";
  return `Checked in a browser, and it has problems:\n${problems.map((p) => `- ${p}`).join("\n")}\nFix them with \`update\` and \`edits\` before you reply. If two tries don't do it, send the link and say what doesn't work.`;
}

export default defineTool({
  description: [
    "Write a document as a web page and get its link, for anything too long or structured for a text: a trip plan, recipe, guide, list, comparison table, story, code. Also reads and changes the ones you made.",
    "With `html: true` it's an interactive page instead: a small game, calculator, animation, quiz, chart or joke site, anything they'd put in a codepen. `content` is then one complete HTML file with its CSS and JavaScript inline. Make it work and look good on a phone, with touch as well as mouse and keyboard. It runs sealed: no libraries, fonts, pictures or data from other sites (draw with CSS, SVG, canvas or emoji), links to other sites don't open, and nothing is shared between people or kept after a reload. It's opened in a browser for you and you get any errors.",
    "`create` needs `title` and `content`. `update` changes one at the same link: `read` it first, then send `edits` for a small change or the whole new `content`. `list` shows this chat's documents.",
    "Anyone with the link can open the page, so never make one that asks for a login or poses as a real company's site, and never put passwords, codes, addresses, phone numbers or financial details in it.",
  ].join("\n"),
  inputSchema: z.object({
    action: z.enum(["create", "update", "read", "list"]),
    id: z.string().max(200).optional().describe("update and read: the document's id, or its link."),
    title: z.string().min(1).max(120).optional().describe("Shown at the top of the page; don't repeat it in `content`."),
    content: z.string().min(1).max(MAX_DOC_CHARS).optional().describe("The whole document in Markdown: headings, lists, tables, links and code blocks all work here. No pictures or HTML. With `html`: the whole HTML file."),
    html: z.boolean().optional().describe("create: true for an interactive page written in HTML, CSS and JavaScript. An update keeps what it was."),
    edits: z
      .array(z.object({ old: z.string().min(1).describe("Text in the document now, copied exactly, long enough to be there only once."), new: z.string() }))
      .min(1)
      .max(20)
      .optional()
      .describe("update: changes to make in order, instead of `content`."),
  }),
  async execute({ action, id, title, content, html, edits }, ctx) {
    const spaceId = ctx.conversation?.space?.id ?? "";
    const conv = spaceId.startsWith("gmessages:") ? spaceId.slice("gmessages:".length) : "";
    if (!conv) return "Documents are only kept for the group chat.";

    if (action === "list") {
      const docs = await listDocs(conv);
      return docs.length ? docs.map((d) => `${d.title}: ${docUrl(d.id) ?? d.id}`).join("\n") : "No documents yet.";
    }
    if (action === "create") {
      if (!title || !content) return "Not saved: `create` needs `title` and `content`.";
      if (!docUrl("x")) return "Not saved: this deployment has no public address (DOCS_URL).";
      const text = html ? cleanHtml(content) : content;
      if (html && !/<\w/.test(text)) return "Not saved: with `html`, `content` must be an HTML file.";
      const doc = await createDoc(conv, title, text, html, String(ctx.session.auth.current?.attributes?.name ?? ""));
      const check = html ? `${checked(await checkPage(await ctx.getSandbox(), doc.id, text))}\n` : "";
      return `${check}Saved. Put this link in your reply, with a few words on what it is; don't repeat the document: ${docUrl(doc.id)}\n(Kept ${DOC_TTL_DAYS} days after its last change.)`;
    }
    const key = id?.match(/[0-9a-f]{24}/)?.[0];
    if (!key) return `\`${action}\` needs the document's \`id\` or link; \`list\` shows them.`;
    if (action === "read") {
      const doc = await readDoc(key);
      return doc?.conv === conv ? `${doc.title}\n${docUrl(key) ?? key}\n\n${doc.content}` : "There's no such document in this chat; `list` shows them.";
    }
    if (!title && !content && !edits) return "Nothing to change: pass `edits`, `content` (the whole new text) or `title`.";
    if (content && edits) return "Not changed: pass `edits` or `content`, not both.";
    const old = await readDoc(key);
    if (old?.conv !== conv) return "There's no such document in this chat; `list` shows them.";
    let text = content && old.html ? cleanHtml(content) : content;
    if (edits) {
      const edited = applyEdits(old.content, edits);
      if ("error" in edited) return `Not changed: ${edited.error}. \`read\` it again.`;
      if (!edited.content.trim() || edited.content.length > MAX_DOC_CHARS) return `Not changed: it would be empty or over ${MAX_DOC_CHARS} characters.`;
      text = edited.content;
    }
    const doc = await updateDoc(conv, key, { title, content: text });
    if (!doc) return "There's no such document in this chat; `list` shows them.";
    const check = doc.html && text ? `${checked(await checkPage(await ctx.getSandbox(), key, text))}\n` : "";
    return `${check}Updated, at the same link: ${docUrl(key) ?? key}`;
  },
});
