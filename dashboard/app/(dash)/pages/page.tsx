import type { Metadata } from "next";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead } from "@/components/page-head";
import { readPages } from "@/lib/data/pages";
import { dayTime } from "@/lib/time";

import { PageList } from "./pages";

export const metadata: Metadata = { title: "Pages" };

export default function Page() {
  return (
    <>
      <PageHead title="Pages" summary="Every app and document the bot has made for the chat, last changed first. Each opens in a new tab." />
      <Suspense fallback={<Loading lines={8} />}>
        <Gate next="/pages">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

async function Content() {
  const pages = await readPages();
  if (!pages.length) return <p className="empty">No pages yet. They show up here as soon as the bot makes one.</p>;
  return (
    <PageList
      pages={pages.map((p) => ({ id: p.id, title: p.title, url: p.url, kind: p.html ? "App" : "Document", by: p.by, made: dayTime(p.createdAt), changed: p.updatedAt - p.createdAt > 60_000 ? dayTime(p.updatedAt) : undefined }))}
    />
  );
}
