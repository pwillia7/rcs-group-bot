import type { Metadata } from "next";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { readManifest, type Commit } from "@/lib/data/manifest";
import { isoDay, weekday } from "@/lib/time";

export const metadata: Metadata = { title: "Changes" };

export default function Page() {
  return (
    <>
      <PageHead title="Changes" summary="What changed in the bot over the last 30 days: every change on main, newest first." />
      <Suspense fallback={<Loading lines={8} />}>
        <Gate next="/changes">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

async function Content() {
  const m = await readManifest();
  if (!m?.changelog.length) return <p className="empty">Nothing yet: this fills in after the bot&apos;s next deploy.</p>;
  const days = new Map<string, Commit[]>();
  for (const c of m.changelog) days.set(isoDay(c.at), [...(days.get(isoDay(c.at)) ?? []), c]);
  return (
    <>
      {[...days.values()].map((commits) => (
        <Section key={commits[0].at} title={weekday(commits[0].at)}>
          <ul className="list">
            {commits.map((c) => (
              <li key={c.sha}>
                {c.body ? (
                  <details>
                    <summary>
                      <span>{c.subject}</span>
                    </summary>
                    <p className="commit-body">{c.body}</p>
                  </details>
                ) : (
                  <p>{c.subject}</p>
                )}
              </li>
            ))}
          </ul>
        </Section>
      ))}
    </>
  );
}
