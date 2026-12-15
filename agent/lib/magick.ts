// ImageMagick in the bot's sandbox (agent/sandbox.ts installs it, with the
// meme fonts, into the snapshot). Used by the imagemagick and make_meme tools:
// they fetch the input pictures here, write them into a fresh folder in the
// sandbox, run `magick`, and read the result back.
//
// The sandbox is Ubuntu's ImageMagick 6: `magick` there is an alias for
// `convert` (sandbox.ts), so commands use IM6 syntax.

import type { SandboxSession } from "eve/sandbox";

// ImageMagick (Ubuntu's IM6) and the meme fonts for the imagemagick and
// make_meme tools. `magick` is IM7's name; here it runs IM6's
// `convert`, so the bot's commands work either way. Anton stands in for
// Impact (whose font file can't be redistributed); Titillium Web Black is
// memegen.link's default.
const FONT_DIR = "/usr/local/share/fonts/meme";
const FONT_URLS = [
  "https://github.com/google/fonts/raw/main/ofl/anton/Anton-Regular.ttf",
  "https://github.com/google/fonts/raw/main/ofl/titilliumweb/TitilliumWeb-Black.ttf",
];
export const INSTALL_IMAGEMAGICK = [
  "sudo apt-get update -qq",
  "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq imagemagick fonts-dejavu-core",
  `sudo mkdir -p ${FONT_DIR}`,
  ...FONT_URLS.map((url) => `sudo curl -fsSL -o ${FONT_DIR}/${url.split("/").pop()} ${url}`),
  "sudo fc-cache -f",
  "{ command -v magick >/dev/null || sudo ln -s \"$(command -v convert)\" /usr/local/bin/magick; }",
  "magick -version | head -1",
].join(" && ");

/** Fonts installed by INSTALL_IMAGEMAGICK. */
export const FONTS = {
  /** Impact's open-licence lookalike: the classic meme font. */
  impact: `${FONT_DIR}/Anton-Regular.ttf`,
  /** memegen.link's default ("thick"). */
  thick: `${FONT_DIR}/TitilliumWeb-Black.ttf`,
  /** Everything else (comic, notosans...), and text Anton has no glyphs for. */
  plain: "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
} as const;

export type Input = { bytes: Uint8Array; mimeType: string };

const UA = "Mozilla/5.0 (compatible; rcs-group-bot-images/1.0)";
const MAX_INPUT_BYTES = 20 * 1024 * 1024;

/** Download an https picture (a meme template, a link someone gave). */
export async function fetchPicture(url: string): Promise<Input> {
  if (!url.startsWith("https://")) throw new Error("only https picture links work");
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const mimeType = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  if (!mimeType.startsWith("image/")) throw new Error(`${url} isn't a picture (${mimeType || "no type"})`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_INPUT_BYTES) throw new Error(`${url} is over 20 MB`);
  return { bytes, mimeType };
}

export function extFor(mimeType: string): string {
  if (mimeType.includes("png")) return "png";
  if (mimeType.includes("gif")) return "gif";
  if (mimeType.includes("webp")) return "webp";
  return "jpg";
}

/** Quote one argument for the sandbox's shell. */
export function sh(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Text for `caption:`/`label:`: ImageMagick reads `%` as a format escape and a
 * leading `@` as "read the text from this file".
 */
export function imText(text: string): string {
  const t = text.replace(/\\/g, "\\\\").replace(/%/g, "%%");
  return t.startsWith("@") ? `\\${t}` : t;
}

export type Workdir = { dir: string; names: string[] };

/** A fresh folder in the sandbox holding the inputs as in1.<ext>, in2.<ext>... */
export async function stage(sandbox: SandboxSession, id: string, inputs: Input[]): Promise<Workdir> {
  const dir = `im/${id.replace(/[^\w-]/g, "").slice(0, 40) || "job"}`;
  await sandbox.run({ command: `rm -rf ${dir} && mkdir -p ${dir}` });
  const names = inputs.map((input, i) => `in${i + 1}.${extFor(input.mimeType)}`);
  for (const [i, input] of inputs.entries()) await sandbox.writeBinaryFile({ path: `${dir}/${names[i]}`, content: input.bytes });
  return { dir, names };
}

/**
 * Copy sandbox files (photos someone sent: eve saves them under
 * /workspace/.eve/attachments/) into the folder as in<N>.<ext>, after `first`
 * already-staged inputs.
 */
export async function stageFiles(sandbox: SandboxSession, dir: string, paths: string[], first = 0): Promise<{ names: string[] } | { error: string }> {
  const names: string[] = [];
  for (const [i, path] of paths.entries()) {
    const ext = (path.match(/\.(jpe?g|png|gif|webp|heic|bmp|tiff?)$/i)?.[1] ?? "jpg").toLowerCase();
    const name = `in${first + i + 1}.${ext}`;
    const r = await run(sandbox, dir, `cp ${sh(path)} ${name}`);
    if (!r.ok) return { error: `no file ${path} in the sandbox` };
    names.push(name);
  }
  return { names };
}

export type RunResult = { ok: true; stdout: string } | { ok: false; error: string };

/**
 * Run a command in the work folder. A group's sandbox made before the
 * snapshot had ImageMagick is resumed as it was (eve: "Existing sessions keep
 * their sandbox"), so the first "command not found" there installs it, about
 * a minute once per sandbox, and runs the command again.
 */
export async function run(sandbox: SandboxSession, dir: string, command: string, seconds = 90): Promise<RunResult> {
  let result = await sandbox.run({ command, workingDirectory: dir, signal: AbortSignal.timeout(seconds * 1000) });
  if (result.exitCode === 127 && /\b(magick|convert|identify): (command )?not found/.test(result.stderr)) {
    console.log("[magick] not in this sandbox yet: installing");
    const install = await sandbox.run({ command: INSTALL_IMAGEMAGICK, signal: AbortSignal.timeout(240_000) });
    if (install.exitCode !== 0) return { ok: false, error: `installing ImageMagick failed: ${(install.stderr || install.stdout).trim().slice(-800)}` };
    result = await sandbox.run({ command, workingDirectory: dir, signal: AbortSignal.timeout(seconds * 1000) });
  }
  if (result.exitCode !== 0) return { ok: false, error: (result.stderr || result.stdout || `exit ${result.exitCode}`).trim().slice(0, 1500) };
  return { ok: true, stdout: result.stdout.trim() };
}

const OUTPUTS = ["out.png", "out.jpg", "out.gif", "out.webp"];
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** The picture a command wrote (out.png, out.jpg, out.gif or out.webp). */
export async function readOutput(sandbox: SandboxSession, dir: string): Promise<(Input & { name: string }) | null> {
  for (const name of OUTPUTS) {
    const bytes = await sandbox.readBinaryFile({ path: `${dir}/${name}` });
    if (bytes?.length) return { name, bytes, mimeType: MIME[name.split(".")[1]] };
  }
  return null;
}

/** Width and height of a staged picture (the first frame of a GIF). */
export async function size(sandbox: SandboxSession, dir: string, name: string): Promise<{ width: number; height: number } | null> {
  const r = await run(sandbox, dir, `identify -format '%w %h\\n' ${sh(`${name}[0]`)}`);
  if (!r.ok) return null;
  const [width, height] = r.stdout.split(/\s+/).map(Number);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** One text box on a meme, in pixels of the picture. */
export type TextBox = {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  font: string;
  color: "white" | "black";
  align: "center" | "left" | "right";
  angle: number;
};

/**
 * `convert` arguments drawing `boxes` on `base` and writing `out`. Each box is
 * the text auto-sized to fit (caption:), drawn twice: outlined, then filled,
 * so the outline doesn't eat into thin letters.
 */
export function captionArgs(base: string, boxes: TextBox[], out: string, picture: { width: number; height: number }): string {
  const parts = [sh(base)];
  const stroke = Math.max(2, Math.round(picture.width / 220));
  for (const b of boxes) {
    if (!b.text.trim()) continue;
    const w = Math.max(8, Math.round(b.width));
    const h = Math.max(8, Math.round(b.height));
    const gravity = b.align === "left" ? "West" : b.align === "right" ? "East" : "Center";
    const outline = b.color === "white" ? "black" : "white";
    const text = sh(`caption:${imText(b.text)}`);
    const layer = (fill: string, strokeColor: string, width: number) =>
      `\\( -size ${w}x${h} -background none -font ${sh(b.font)} -fill ${fill} -stroke ${strokeColor} -strokewidth ${width} -interline-spacing ${-Math.round(h * 0.05)} -gravity ${gravity} ${text} \\)`;
    // Outline layer under fill layer, flattened, then (if tilted) rotated about its centre.
    const rotate = b.angle ? ` -background none -rotate ${-b.angle}` : "";
    parts.push(`\\( ${layer(outline, outline, stroke * 2)} ${layer(b.color, "none", 0)} -background none -layers flatten${rotate} \\)`);
    // Placed by its centre, relative to the picture's centre.
    const dx = Math.round(b.x + b.width / 2 - picture.width / 2);
    const dy = Math.round(b.y + b.height / 2 - picture.height / 2);
    parts.push(`-gravity Center -geometry ${dx >= 0 ? "+" : ""}${dx}${dy >= 0 ? "+" : ""}${dy} -composite`);
  }
  parts.push(sh(out));
  return parts.join(" ");
}
