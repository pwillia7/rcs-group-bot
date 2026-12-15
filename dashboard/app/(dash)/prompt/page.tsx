import type { Metadata } from "next";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { readManifest } from "@/lib/data/manifest";
import { Markdown } from "@/lib/markdown";
import { dayTime } from "@/lib/time";

export const metadata: Metadata = { title: "Prompt" };

const NAMES: Record<string, string> = {
  "instructions.md": "Main instructions",
  "instructions/group.md": "The group",
  "instructions/browser.md": "Browser",
};

export default function Page() {
  return (
    <>
      <PageHead
        title="Prompt"
        summary="What the bot is told before every message, read-only. Each turn also gets its notes (see Memory), the tool and skill lists (see Tools), and the recent chat."
      />
      <Suspense fallback={<Loading lines={6} />}>
        <Gate next="/prompt">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

const stripFrontmatter = (s: string) => s.replace(/^---\n[\s\S]*?\n---\n/, "");

async function Content() {
  const m = await readManifest();
  if (!m) return <p className="empty">Nothing yet: this fills in after the bot&apos;s next deploy.</p>;
  return (
    <>
      <p className="dim" style={{ marginBottom: 32 }}>
        As of the deploy on {dayTime(m.builtAt)}
        {m.commit.sha && (
          <>
            {" "}
            (<code>{m.commit.sha}</code> {m.commit.message.split("\n")[0]})
          </>
        )}
        .
      </p>
      {m.instructions.map((i) => (
        <Section key={i.path} title={NAMES[i.path] ?? i.path}>
          <Markdown text={i.content} />
        </Section>
      ))}
      <Section title="Skills">
        <p className="dim">Longer how-tos the bot opens only when a request needs one.</p>
        <ul className="list">
          {m.skills.map((s) => (
            <li key={s.name}>
              <details>
                <summary>
                  <code>{s.name}</code>
                  <span>{s.description}</span>
                </summary>
                <Markdown text={stripFrontmatter(s.body)} />
              </details>
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}
