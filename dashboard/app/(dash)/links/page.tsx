import type { Metadata } from "next";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead } from "@/components/page-head";
import { readJournal } from "@/lib/data/journal";
import { dayTime } from "@/lib/time";

import { LinkList, type LinkView } from "./links";

export const metadata: Metadata = { title: "Links" };

export default function Page() {
  return (
    <>
      <PageHead title="Links" summary="Every link anyone shared in the chat, newest first, with who shared it and what they said." />
      <Suspense fallback={<Loading lines={8} />}>
        <Gate next="/links">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

async function Content() {
  const links: LinkView[] = (await readJournal())
    .flatMap((e) => e.links.map((l) => ({ ...l, day: e.day })))
    .sort((a, b) => b.ts - a.ts)
    .map((l) => ({ url: l.url, from: l.from, when: dayTime(l.ts), day: l.day, context: l.context }));
  if (!links.length) return <p className="empty">No links yet. They show up the morning after someone shares one.</p>;
  return <LinkList links={links} />;
}
