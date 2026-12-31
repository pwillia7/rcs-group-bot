"use client";

import { Input, InputClear, InputGroup } from "@ui-sdk/react/input";
import { SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";

export type PageView = { id: string; title: string; url: string; kind: "App" | "Document"; by?: string; made: string; changed?: string };

export function PageList({ pages }: { pages: PageView[] }) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = q ? pages.filter((p) => `${p.title} ${p.kind} ${p.by ?? ""}`.toLowerCase().includes(q)) : pages;
  const apps = pages.filter((p) => p.kind === "App").length, documents = pages.length - apps;
  return (
    <>
      <div className="toolbar">
        <p className="dim">
          {apps} app{apps === 1 ? "" : "s"}, {documents} document{documents === 1 ? "" : "s"}
        </p>
        <InputGroup className="search">
          <SearchIcon aria-hidden="true" />
          <Input type="search" aria-label="Search pages" placeholder="Search" value={query} onValueChange={(v) => setQuery(v)} />
          <InputClear aria-label="Clear search">
            <XIcon aria-hidden="true" />
          </InputClear>
        </InputGroup>
      </div>
      {!shown.length && <p className="empty">No page matches.</p>}
      <ul className="link-list">
        {shown.map((p) => (
          <li key={p.id}>
            <span className="link-site">{p.kind}</span>
            <a href={p.url} target="_blank" rel="noreferrer" className="link-title">
              {p.title}
            </a>
            <p className="dim">
              {p.by && `${p.by} · `}Made {p.made}
              {p.changed && ` · Changed ${p.changed}`}
            </p>
          </li>
        ))}
      </ul>
    </>
  );
}
