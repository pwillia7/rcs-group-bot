import { randomUUID } from "node:crypto";

import { defineTool } from "eve/tools";
import { z } from "zod";

import { fetchPicture } from "../lib/fetch-picture";
import { captionArgs, FONTS, readOutput, run, sh, size, stage, stageFiles, type TextBox } from "../lib/magick";
import { findTemplate, searchTemplates, type Slot, type Template } from "../lib/meme-templates";
import { replyEmoji } from "../lib/models";
import { postPicture } from "../lib/post-picture";
import { postedNext } from "../lib/waiting";
import { pushOutbox } from "../lib/redis";
import { notAtNight } from "../lib/overnight-turn";

// Memes drawn with ImageMagick in the sandbox (lib/magick.ts), on a template
// found by name (lib/meme-templates.ts: memegen.link's templates with their
// text boxes, imgflip's popular ones, then imgflip's search), a photo someone
// sent, or a picture link.

/** Text bands when the picture has no known slots: top, bottom, or spread down it. */
export function defaultSlots(n: number): Slot[] {
  if (n <= 1) return [{ x: 0.03, y: 0.02, width: 0.94, height: 0.22 }];
  if (n === 2) return [{ x: 0.03, y: 0.02, width: 0.94, height: 0.22 }, { x: 0.03, y: 0.76, width: 0.94, height: 0.22 }];
  const h = Math.min(0.2, 0.92 / n);
  return Array.from({ length: n }, (_, i) => ({ x: 0.03, y: 0.02 + (i * (0.96 - h)) / (n - 1), width: 0.94, height: h }));
}

/** Anton (Impact's stand-in) has no glyphs past Latin-1: other text gets DejaVu. */
export function fontFor(slot: Slot, source: Template["source"] | "picture", text: string): string {
  if (/[^\u0000-ɏ‘-”…]/.test(text)) return FONTS.plain;
  const f = slot.font ?? (source === "memegen" ? "thick" : "impact");
  return f === "thick" || f === "titilliumweb" ? FONTS.thick : f === "impact" ? FONTS.impact : FONTS.plain;
}

export default defineTool({
  description: [
    "Post a meme to the group chat (a few seconds). Use it for anything they call a meme, image macro or reaction meme, including one about a person or a made-up scene: pick the meme whose joke fits and put the people and the scene in the text.",
    "`meme`: the meme's name (\"drake\", \"distracted boyfriend\", \"this is fine\", \"you don't surf\"). It's found on the web (memegen and imgflip), so any known meme works; don't web_search for it first and don't substitute another.",
    "`lines`: the text, one entry per text box in the meme's order (drake: the thing rejected, the thing preferred; distracted boyfriend: the tempting thing, the boyfriend, the girlfriend). Short lines, no emoji. Not sure how many boxes or their order? Call with `search` first.",
    "No `lines` with `meme` posts the meme's own picture as it is.",
    "A photo someone sent as the meme: `file` with its attached file path (/workspace/.eve/attachments/...) instead of `meme`, with `lines` (1 = top, 2 = top and bottom).",
    "The joke goes in `lines`, drawn on the picture; `caption` is only an optional chat message sent with it.",
    "The meme is posted right away; if that's all they asked for it's your whole reply: call no_reply after. If they also asked for something in words, reply with just that after it.",
  ].join("\n"),
  inputSchema: z.object({
    search: z.string().optional().describe("List memes matching this text with their number of text boxes (empty string lists the popular ones). Nothing is posted."),
    meme: z.string().min(2).max(120).optional().describe("The meme's name, found on the web."),
    file: z.string().optional().describe("Path of a photo in the sandbox (an attached photo) to caption instead of a meme."),
    url: z.string().url().optional().describe("An https picture link someone gave, to caption instead of a meme. Never make one up."),
    lines: z.array(z.string().max(200)).max(8).optional().describe("The text, one entry per text box in order. No emoji (they don't draw)."),
    caption: z.string().max(300).optional().describe("Optional short chat message sent with the meme."),
  }),
  async execute({ search, meme, file, url, lines = [], caption }, ctx) {
    if (search !== undefined) {
      const found = await searchTemplates(search);
      if (!found.length) return `No meme templates match "${search}". Name it in \`meme\` anyway: imgflip's search is tried too.`;
      return found.slice(0, 40).join("\n");
    }
    const spaceId = ctx.conversation?.space?.id ?? "";
    const conv = spaceId.startsWith("gmessages:") ? spaceId.slice("gmessages:".length) : "";
    if (!conv) return "Memes can only be posted inside the group chat.";
    const night = notAtNight(ctx);
    if (night) return night;
    if ([meme, file, url].filter((v) => v !== undefined).length !== 1) return "Give exactly one of `meme`, `file` or `url`.";

    let text = lines;
    let template: Template | null = null;
    const sandbox = await ctx.getSandbox();
    const id = `meme-${ctx.callId ?? randomUUID()}`;
    let staged: { dir: string; name: string };
    try {
      if (file) {
        const { dir } = await stage(sandbox, id, []);
        const got = await stageFiles(sandbox, dir, [file]);
        if ("error" in got) return got.error;
        staged = { dir, name: got.names[0] };
      } else {
        if (meme) {
          const found = await findTemplate(meme);
          if ("error" in found) return `Couldn't make it: ${found.error}. Tell them, or offer a meme that fits instead.`;
          template = found;
          if (!text.length && template.source === "memegen" && template.example?.length) text = template.example;
          if (!text.length) {
            const emoji = await replyEmoji();
            await pushOutbox({ id: `meme:${randomUUID()}`, conversationId: conv, mediaUrl: template.image, text: caption ? `${emoji} ${caption}` : emoji });
            return `Posted the original (${template.name}); it appears in the chat in a few seconds. ${postedNext("the meme")}`;
          }
        }
        const input = await fetchPicture(template ? template.image : url!);
        const { dir, names } = await stage(sandbox, id, [input]);
        staged = { dir, name: names[0] };
      }
    } catch (error) {
      return `Couldn't load the picture: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (!text.some((t) => t.trim())) return "Give the meme's text in `lines`.";

    const slots = template?.slots.length ? template.slots : defaultSlots(text.length);
    if (text.length > slots.length)
      return `${template?.name ?? "That picture"} has ${slots.length} text boxes${template?.example?.length ? ` (e.g. ${template.example.map((x) => JSON.stringify(x)).join(" / ")})` : ""}; you gave ${text.length} lines. Fit the joke into ${slots.length}.`;

    try {
      const { dir, name } = staged;
      // One frame, upright, between 800 and 1200 px.
      const prep = await run(sandbox, dir, `magick ${sh(`${name}[0]`)} -auto-orient -resize '1200x1200>' -resize '800x800<' base.png`);
      if (!prep.ok) return `Couldn't read the picture: ${prep.error}`;
      const pic = await size(sandbox, dir, "base.png");
      if (!pic) return "Couldn't read the picture's size.";
      const boxes: TextBox[] = text.map((t, i) => {
        const s = slots[i];
        const words = s.upper === false ? t : t.toUpperCase();
        return {
          text: words,
          x: s.x * pic.width,
          y: s.y * pic.height,
          width: s.width * pic.width,
          height: s.height * pic.height,
          font: fontFor(s, template?.source ?? "picture", words),
          color: s.color ?? "white",
          align: s.align ?? "center",
          angle: s.angle ?? 0,
        };
      });
      const drawn = await run(sandbox, dir, `magick -quality 90 ${captionArgs("base.png", boxes, "out.jpg", pic)}`);
      if (!drawn.ok) return `Drawing the text failed: ${drawn.error}`;
      const out = await readOutput(sandbox, dir);
      if (!out) return "Drawing the text made no picture.";
      await sandbox.run({ command: `rm -rf ${dir}` });
      await postPicture({ conv, bytes: out.bytes, mimeType: out.mimeType, ext: "jpg", caption });
      console.log(`[make_meme] posted ${template ? `${template.source} ${template.id}` : "a picture"}: ${text.join(" / ")}`);
      return `Posted the meme${template ? ` (${template.name})` : ""}; it appears in the chat in a few seconds. ${postedNext("the meme")}`;
    } catch (error) {
      console.warn("[make_meme] failed", error);
      return `Making the meme failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  },
});
