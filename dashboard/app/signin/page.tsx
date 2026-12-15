import type { Metadata } from "next";
import { Suspense } from "react";

import { SignInForm } from "./form";

export const metadata: Metadata = { title: "Sign in" };

export default function Page({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  return (
    <main className="content" style={{ position: "relative", zIndex: 1, maxWidth: 560, paddingTop: "18vh" }}>
      <header className="page-head">
        <div>
          <h1>bot</h1>
          <p className="summary">The group chat bot&apos;s dashboard: what it made, what it remembers, how it&apos;s doing.</p>
        </div>
      </header>
      <Suspense>
        <Form searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Form({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const { next } = await searchParams;
  return <SignInForm next={next ?? "/"} />;
}
