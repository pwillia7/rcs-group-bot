import { redirect } from "next/navigation";

import { signedIn } from "@/lib/site-auth";

/**
 * Renders its children only for a signed-in visitor.
 *
 * The pattern every page uses (Cache Components):
 *
 *   <PageHead … />                          static, prerendered
 *   <Suspense fallback={<Loading />}>
 *     <Gate next="/x"><Section /></Gate>     per request: reads the cookie
 *   </Suspense>
 *
 * `Section` reads data through the cached functions in lib/data, so the
 * request only pays for a cache lookup. Nothing private is in the prerendered
 * shell: the children render after the cookie check, never at build time.
 * proxy.ts checks the cookie too; this is the second lock.
 */
export async function Gate({ next, children }: { next: string; children: React.ReactNode }) {
  if (!(await signedIn())) redirect(`/signin?next=${encodeURIComponent(next)}`);
  return children;
}

export function Loading({ lines = 3 }: { lines?: number }) {
  return (
    <div className="loading" role="status" aria-label="Loading">
      {Array.from({ length: lines }, (_, i) => (
        <i key={i} />
      ))}
    </div>
  );
}
