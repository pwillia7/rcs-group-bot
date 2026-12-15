import { installAgentBrowser } from "@eve/agent-browser/sandbox";
import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";

import { INSTALL_IMAGEMAGICK } from "./lib/magick";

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
