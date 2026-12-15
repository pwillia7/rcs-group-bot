"use client";

import { useEffect, useState } from "react";

/**
 * On phones the rail is a top bar, and the section links sit behind a Menu
 * button. On wider screens the button is hidden and this wrapper has
 * `display: contents`, so the rail lays out as before. Picking a link,
 * pressing Escape or tapping the button again closes it.
 */
export function RailMenu({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);
  return (
    <>
      <button type="button" className="menu-toggle" aria-expanded={open} aria-controls="rail-menu" onClick={() => setOpen((o) => !o)}>
        {open ? "Close" : "Menu"}
      </button>
      <div
        id="rail-menu"
        className="rail-menu"
        data-open={open || undefined}
        onClick={(e) => (e.target as HTMLElement).closest("a, button[type=submit]") && setOpen(false)}
      >
        {children}
      </div>
    </>
  );
}
