import Link from "next/link";
import { Suspense } from "react";

import { RailLinks, RailNav } from "@/components/rail-nav";

import { signOut } from "../signin/actions";

// The frame around every dashboard page. Static: it's in every page's
// prerendered shell, so navigation between sections is instant.
export default function DashLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="frame-shell">
      <aside className="rail">
        <Link href="/" className="brand">
          bot
          <small>the group chat&apos;s bot</small>
        </Link>
        <nav aria-label="Sections">
          <Suspense fallback={<RailLinks />}>
            <RailNav />
          </Suspense>
        </nav>
        <div className="foot">
          <form action={signOut}>
            <button type="submit" className="btn quiet">
              Sign out
            </button>
          </form>
        </div>
      </aside>
      <main className="content">{children}</main>
    </div>
  );
}
