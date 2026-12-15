import { installAgentBrowser } from "@eve/agent-browser/sandbox";
import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";

// ImageMagick (Ubuntu's IM6) and the meme fonts for the imagemagick and
// make_meme tools (lib/magick.ts). `magick` is IM7's name; here it runs IM6's
// `convert`, so the bot's commands work either way. Anton stands in for
// Impact (whose font file can't be redistributed); Titillium Web Black is
// memegen.link's default.
const FONT_DIR = "/usr/local/share/fonts/meme";
const FONTS = [
  "https://github.com/google/fonts/raw/main/ofl/anton/Anton-Regular.ttf",
  "https://github.com/google/fonts/raw/main/ofl/titilliumweb/TitilliumWeb-Black.ttf",
];
export const INSTALL_IMAGEMAGICK = [
  "sudo apt-get update -qq",
  "sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq imagemagick fonts-dejavu-core",
  `sudo mkdir -p ${FONT_DIR}`,
  ...FONTS.map((url) => `sudo curl -fsSL -o ${FONT_DIR}/${url.split("/").pop()} ${url}`),
  "sudo fc-cache -f",
  "{ command -v magick >/dev/null || sudo ln -s \"$(command -v convert)\" /usr/local/bin/magick; }",
  "magick -version | head -1",
].join(" && ");

// Prepared template: Chromium + agent-browser and ImageMagick are installed
// once at deploy time (snapshot), so a group's first call doesn't wait on a download.
export const environment = VercelSandbox.environment({
  prepare: async (sandbox) => {
    await installAgentBrowser(sandbox);
    const result = await sandbox.run({ command: INSTALL_IMAGEMAGICK });
    if (result.exitCode !== 0) throw new Error(`installing ImageMagick failed: ${result.stderr || result.stdout}`);
  },
});

export default defineSandbox(() => environment.open());
