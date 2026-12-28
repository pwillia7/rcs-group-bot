import { installAgentBrowser } from "@eve/agent-browser/sandbox";
import type { SandboxSession } from "eve/sandbox";

// Interactive pages (tools/document.ts `html: true`): one HTML file the bot
// wrote, with its own CSS and JavaScript. Anyone can talk the bot into writing
// one and it's served from the bot's own domain, so it runs sealed:
//   - in an iframe without allow-same-origin: no cookies, storage or DOM of ours;
//   - its CSP loads and sends nothing (connect, img, form-action);
//   - the frame around it only allows our own address (frame-src 'self'), so it
//     can't carry what someone typed to another site by navigating there. Only
//     a frame can be held to that, so the inner page is never served on its own.

const SOURCES = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "worker-src blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "webrtc 'block'",
].join("; ");

/** allow-forms: without it a form's submit handler never runs; form-action still stops real submits. */
const SEAL = "allow-scripts allow-forms allow-modals";
export const INNER_CSP = `${SOURCES}; frame-ancestors 'self'; sandbox ${SEAL}`;
export const FRAME_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// localStorage throws in a sealed page, which would stop the whole script over
// a saved high score: a stand-in that lasts until the page is reloaded.
const STORAGE = `for(const n of ["localStorage","sessionStorage"]){const m=new Map();Object.defineProperty(window,n,{configurable:true,value:{getItem:k=>m.get(String(k))??null,setItem:(k,v)=>void m.set(String(k),String(v)),removeItem:k=>void m.delete(String(k)),clear:()=>m.clear(),key:i=>[...m.keys()][i]??null,get length(){return m.size}}})}`;

// For the check only: a blocked load says so, and a dialog doesn't stop the browser.
const REPORT = `addEventListener("securitypolicyviolation",e=>console.error("Blocked "+e.effectiveDirective+": "+e.blockedURI));addEventListener("unhandledrejection",e=>console.error("Unhandled rejection: "+(e.reason&&e.reason.message||e.reason)));window.alert=()=>{};window.confirm=()=>true;window.prompt=()=>null;`;

/** The HTML without a Markdown fence around it, which models like to add. */
export const cleanHtml = (html: string) => html.trim().replace(/^```\w*[ \t]*\n([\s\S]*?)\n```$/, "$1").trim();

/** The page as served in its frame. */
export function innerPage(html: string, check = false): string {
  const body = html.replace(/^\s*<!doctype[^>]*>/i, "");
  // A <meta> policy can't seal or frame, so the check's copy gets only the sources.
  const head = check ? `<meta http-equiv="Content-Security-Policy" content="${SOURCES.replace("; webrtc 'block'", "")}"><script>${STORAGE}${REPORT}</script>` : `<script>${STORAGE}</script>`;
  return `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${head}${body}`;
}

/** The public page: the frame, and a line saying who made it. `title` is already escaped. */
export function framePage(title: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta property="og:title" content="${title}"><title>${title}</title>
<style>:root{color-scheme:light dark}body{margin:0;height:100vh;height:100dvh;display:flex;flex-direction:column}iframe{flex:1;width:100%;border:0;background:#fff}
footer{padding:.4rem .8rem;font:.8rem/1.4 system-ui,sans-serif;color:light-dark(#555,#aaa);background:light-dark(#f4f4f6,#1c1c1f)}a{color:inherit}</style></head>
<body><iframe title="${title}" sandbox="${SEAL}" src="?run"></iframe>
<footer>Made by a group chat's bot · <a href="?raw">View code</a></footer></body></html>`;
}

const MARK = "@@page-check@@";
const MAX_PROBLEMS = 6;
const PROBE = `JSON.stringify({text:document.body.innerText.trim().length,things:document.querySelectorAll("canvas,svg,img,button,input,video").length,wide:document.documentElement.scrollWidth-innerWidth})`;

/** What the browser printed for errors, console and PROBE, as problems to fix. Null when it isn't readable. */
export function readCheck(stdout: string): string[] | null {
  const [, errors, console_, probe] = stdout.split(MARK);
  try {
    const parse = (s: string) => JSON.parse(s.trim()) as { success: boolean; data: any };
    const e = parse(errors), c = parse(console_), p = parse(probe);
    if (!e.success || !c.success || !p.success) return null;
    const line = (s: string) => s.replace(/file:\/\/\S*?\/([\w-]+\.html)/g, "page").replace(/\s+/g, " ").slice(0, 300);
    const out = [
      ...(e.data.errors as { text: string }[]).map((x) => line(x.text)),
      ...(c.data.messages as { type: string; text: string }[]).filter((m) => m.type === "error").map((m) => line(m.text)),
    ];
    const seen = JSON.parse(p.data.result) as { text: number; things: number; wide: number };
    if (!seen.text && !seen.things) out.push("The page is blank.");
    if (seen.wide > 4) out.push(`It's ${seen.wide} px too wide for a phone (390 px), so it scrolls sideways.`);
    return [...new Set(out)].slice(0, MAX_PROBLEMS);
  } catch {
    return null;
  }
}

/** The check's shell script; `file` is relative to the sandbox's folder. */
export const checkCommand = (file: string) =>
  [
    `ab() { timeout 20 agent-browser --session page-check "$@"; }`,
    `ab open about:blank >/dev/null && ab set viewport 390 844 >/dev/null && ab open "file://$PWD/${file}" >/dev/null`,
    `opened=$?`,
    `sleep 1.5`,
    ...["errors", "console", `eval '${PROBE}'`].map((c) => `echo '${MARK}'; ab ${c} --json`),
    `ab close >/dev/null 2>&1; rm -f "${file}"; exit $opened`,
  ].join("\n");

/**
 * Opens a copy of the page in the sandbox's browser at phone size and returns
 * what's wrong with it, or null when it couldn't be checked. Loading only:
 * nothing is clicked.
 */
export async function checkPage(sandbox: SandboxSession, id: string, html: string): Promise<string[] | null> {
  try {
    if ((await sandbox.run({ command: "command -v agent-browser" })).exitCode !== 0) {
      // A sandbox from before the browser was in the template.
      await installAgentBrowser(sandbox, { abortSignal: AbortSignal.timeout(180_000) });
    }
    const file = `page-check-${id}.html`;
    await sandbox.writeBinaryFile({ path: file, content: new TextEncoder().encode(innerPage(html, true)) });
    const r = await sandbox.run({ command: checkCommand(file), signal: AbortSignal.timeout(90_000) });
    const problems = r.exitCode === 0 ? readCheck(r.stdout) : null;
    if (!problems) console.warn(`[pages] check of ${id} unreadable (exit ${r.exitCode}): ${(r.stderr || r.stdout).slice(0, 300)}`);
    return problems;
  } catch (error) {
    console.warn(`[pages] check of ${id} failed`, error);
    return null;
  }
}
