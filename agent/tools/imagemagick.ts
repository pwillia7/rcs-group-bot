import { randomUUID } from "node:crypto";

import { defineTool } from "eve/tools";
import { z } from "zod";

import { fetchPicture } from "../lib/fetch-picture";
import { FONTS, readOutput, run, stage, stageFiles, type Input } from "../lib/magick";
import { postPicture } from "../lib/post-picture";
import { postedNext } from "../lib/waiting";
import { notAtNight } from "../lib/overnight-turn";

// ImageMagick on photos someone sent or picture links, in the sandbox
// (lib/magick.ts): crop, resize, collage, rotate, flip, text, GIFs.

export default defineTool({
  description: [
    "Run ImageMagick on photos someone sent or picture links and post the result: crop, resize, rotate, flip, mirror, grayscale/sepia, blur, borders, collages side by side, text on a picture, a GIF from several pictures, deep-fried. Seconds. For memes use make_meme.",
    "Inputs are saved as in1.<ext>, in2.<ext>... in order (`files` first, then `urls`); the tool's reply names them. `command` is everything after `magick` (ImageMagick 6 syntax) and must write out.jpg, out.png or out.gif. It runs in a shell: quote anything with > < ! ( ) % or spaces, e.g. \"in1.jpg in2.jpg +append -resize '1600x1600>' out.jpg\" or \"in1.jpg -flop out.jpg\" or \"-delay 50 -loop 0 in1.jpg in2.jpg -resize 600x600 out.gif\".",
    `Fonts: ${FONTS.impact} (meme Impact look), ${FONTS.thick}, ${FONTS.plain}.`,
    "With no out file, the command's printed output comes back to you instead (e.g. \"in1.jpg -format '%wx%h' info:\").",
    "The result is posted right away; if that's all they asked for it's your whole reply: call no_reply after. If they also asked for something in words, reply with just that after it.",
  ].join("\n"),
  inputSchema: z.object({
    files: z.array(z.string()).max(8).optional().describe("Photo paths in the sandbox (attached photos: /workspace/.eve/attachments/...), in order."),
    urls: z.array(z.string().url()).max(4).optional().describe("https picture links someone gave, after the files. Never make one up."),
    command: z.string().min(3).max(2000).describe("The arguments after `magick`, writing out.jpg, out.png or out.gif."),
    caption: z.string().max(300).optional().describe("Optional short chat message sent with the result."),
  }),
  async execute({ files = [], urls = [], command, caption }, ctx) {
    const spaceId = ctx.conversation?.space?.id ?? "";
    const conv = spaceId.startsWith("gmessages:") ? spaceId.slice("gmessages:".length) : "";
    if (!conv) return "This only works inside the group chat.";
    const night = notAtNight(ctx);
    if (night) return night;
    const fetched: Input[] = [];
    try {
      for (const url of urls) fetched.push(await fetchPicture(url));
    } catch (error) {
      return `Couldn't load the pictures: ${error instanceof Error ? error.message : String(error)}`;
    }
    try {
      const sandbox = await ctx.getSandbox();
      const { dir } = await stage(sandbox, `magick-${ctx.callId ?? randomUUID()}`, []);
      const local = await stageFiles(sandbox, dir, files);
      if ("error" in local) return local.error;
      const names = [...local.names];
      // Links after the files: in<files+1>...
      for (const [i, input] of fetched.entries()) {
        const name = `in${files.length + i + 1}.${input.mimeType.includes("png") ? "png" : input.mimeType.includes("gif") ? "gif" : "jpg"}`;
        await sandbox.writeBinaryFile({ path: `${dir}/${name}`, content: input.bytes });
        names.push(name);
      }
      const result = await run(sandbox, dir, `magick ${command}`);
      const staged = names.length ? `Inputs: ${names.join(", ")}.` : "No inputs.";
      if (!result.ok) return `ImageMagick failed: ${result.error}\n${staged} Fix the command and try again.`;
      const out = await readOutput(sandbox, dir);
      await sandbox.run({ command: `rm -rf ${dir}` });
      if (!out) return result.stdout ? `Output:\n${result.stdout.slice(0, 3000)}` : `It wrote no out.jpg, out.png or out.gif and printed nothing. ${staged}`;
      if (out.bytes.length > 15 * 1024 * 1024) return "The result is over 15 MB, too big to send: make it smaller (-resize, fewer frames, -colors 128 for a GIF).";
      await postPicture({ conv, bytes: out.bytes, mimeType: out.mimeType, ext: out.name.split(".")[1], caption });
      return `Posted; it appears in the chat in a few seconds. ${postedNext("the picture")}`;
    } catch (error) {
      console.warn("[imagemagick] failed", error);
      return `ImageMagick failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  },
});
