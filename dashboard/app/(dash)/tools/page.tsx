import type { Metadata } from "next";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { readManifest } from "@/lib/data/manifest";

export const metadata: Metadata = { title: "Tools" };

export default function Page() {
  return (
    <>
      <PageHead title="Tools" summary="Everything the bot can do, in its own descriptions: what it reads when it decides which tool to use." />
      <Suspense fallback={<Loading lines={8} />}>
        <Gate next="/tools">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

/** First paragraph as the summary; the rest behind "more". */
function Description({ text }: { text: string }) {
  const [first, ...rest] = text.split(/\n+/);
  return (
    <>
      <p>{first}</p>
      {rest.length > 0 && (
        <details className="more">
          <summary>More</summary>
          {rest.map((p, i) => (
            <p key={i}>{p}</p>
          ))}
        </details>
      )}
    </>
  );
}

/** "0 15 * * *" in a time zone → "every day at 15:00 (America/Chicago)"; anything else as-is. */
function when(cron: string, tz: string): string {
  const [min, hour, dom, mon, dow] = cron.split(" ");
  if (cron === "* * * * *") return "every minute";
  if (/^\*\/\d+$/.test(min) && hour === "*") return `every ${min.slice(2)} minutes`;
  if (/^\d+$/.test(min) && hour === "*") return `every hour at :${min.padStart(2, "0")}`;
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*" && dow === "*") return `every day at ${hour}:${min.padStart(2, "0")} (${tz})`;
  return `${cron} (${tz})`;
}

async function Content() {
  const m = await readManifest();
  if (!m) return <p className="empty">Nothing yet: this fills in after the bot&apos;s next deploy.</p>;
  const ours = m.tools.filter((t) => t.ours);
  const builtIn = m.tools.filter((t) => !t.ours);
  return (
    <>
      <Section title={`Its own tools (${ours.length})`}>
        <ul className="defs">
          {ours.map((t) => (
            <li key={t.name}>
              <code>{t.name}</code>
              <div>
                <Description text={t.description} />
              </div>
            </li>
          ))}
        </ul>
      </Section>
      <Section title={`Helpers (${m.subagents.length})`}>
        <p className="dim">Other agents the bot hands a job to.</p>
        <ul className="defs">
          {m.subagents.map((s) => (
            <li key={s.name}>
              <code>{s.name}</code>
              <div>
                <Description text={s.description} />
              </div>
            </li>
          ))}
        </ul>
      </Section>
      <Section title={`On a schedule (${m.schedules.length})`}>
        <ul className="defs">
          {m.schedules.map((s) => (
            <li key={s.name}>
              <code>{s.name}</code>
              <p>{when(s.cron, s.timezone)}</p>
            </li>
          ))}
        </ul>
      </Section>
      <Section title={`Built in (${builtIn.length})`}>
        <details>
          <summary className="dim">Files, shell, browser and other tools that come with the agent framework</summary>
          <ul className="defs">
            {builtIn.map((t) => (
              <li key={t.name}>
                <code>{t.name}</code>
                <div>
                  <Description text={t.description} />
                </div>
              </li>
            ))}
          </ul>
        </details>
      </Section>
    </>
  );
}
