import type { Metadata } from "next";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { readStatus } from "@/lib/data/status";
import { adminConfigured, isAdmin } from "@/lib/site-auth";

import { AdminSignIn, Controls } from "./controls";

export const metadata: Metadata = { title: "Admin" };

export default function Page() {
  return (
    <>
      <PageHead title="Admin" summary="Change how the bot runs. Takes the admin passcode, not the group's." />
      <Suspense fallback={<Loading lines={4} />}>
        <Gate next="/admin">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

async function Content() {
  if (!adminConfigured()) return <p className="empty">Admin is off: set ADMIN_PASSCODE (8+ characters) on the dashboard&apos;s Vercel project to turn it on.</p>;
  if (!(await isAdmin()))
    return (
      <Section title="Sign in">
        <AdminSignIn />
      </Section>
    );
  const s = await readStatus();
  return <Controls mode={s.mode} standIn={s.qwenStandIn} />;
}
