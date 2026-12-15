"use client";

import { Input, InputClear, InputGroup } from "@ui-sdk/react/input";
import { SearchIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

export type LinkView = { url: string; from: string; when: string; day: string; context: string };

const site = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

export function LinkList({ links }: { links: LinkView[] }) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = q ? links.filter((l) => `${l.url} ${l.from} ${l.context}`.toLowerCase().includes(q)) : links;
  return (
    <>
      <div className="toolbar">
        <p className="dim">
          {links.length} link{links.length === 1 ? "" : "s"}
        </p>
        <InputGroup className="search">
          <SearchIcon aria-hidden="true" />
          <Input type="search" aria-label="Search links" placeholder="Search" value={query} onValueChange={(v) => setQuery(v)} />
          <InputClear aria-label="Clear search">
            <XIcon aria-hidden="true" />
          </InputClear>
        </InputGroup>
      </div>
      {!shown.length && <p className="empty">No link matches.</p>}
      <ul className="link-list">
        {shown.map((l) => (
          <li key={`${l.day}:${l.url}`}>
            <a href={l.url} target="_blank" rel="noreferrer" className="link-site">
              {site(l.url)}
            </a>
            <a href={l.url} target="_blank" rel="noreferrer" className="link-url mono">
              {l.url}
            </a>
            {l.context && <p>{l.context}</p>}
            <p className="dim">
              {l.from} · <Link href={`/journal/${l.day}`}>{l.when}</Link>
            </p>
          </li>
        ))}
      </ul>
    </>
  );
}
