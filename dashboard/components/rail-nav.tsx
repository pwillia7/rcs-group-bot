"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { NAV } from "@/lib/nav";

const isCurrent = (path: string, href: string) => (href === "/" ? path === "/" : path === href || path.startsWith(`${href}/`));

/** The section links; marks the current one. Client-side only for the current-page highlight. */
export function RailNav() {
  const path = usePathname();
  return <Links current={(href) => isCurrent(path, href)} />;
}

/** Same links with nothing marked: the prerendered fallback while RailNav loads. */
export function RailLinks() {
  return <Links current={() => false} />;
}

function Links({ current }: { current: (href: string) => boolean }) {
  return (
    <ul>
      {NAV.map((item, i) => (
        <li key={item.href}>
          <Link href={item.href} aria-current={current(item.href) ? "page" : undefined}>
            <span>{String(i).padStart(2, "0")}</span>
            {item.label}
          </Link>
        </li>
      ))}
    </ul>
  );
}
