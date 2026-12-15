import type { Metadata } from "next";
import { Suspense } from "react";

import { Gate, Loading } from "@/components/gate";
import { PageHead } from "@/components/page-head";
import { readNotes } from "@/lib/data/memory";
import { dayTime } from "@/lib/time";

export const metadata: Metadata = { title: "Memory" };

export default function Page() {
  return (
    <>
      <PageHead
        title="Memory"
        summary="The bot's long-term notes about the group, read-only. It reads them before every message and edits them when someone asks it to remember something. To change them, ask the bot in the chat."
      />
      <Suspense fallback={<Loading lines={8} />}>
        <Gate next="/memory">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

async function Content() {
  const notes = await readNotes();
  if (!notes?.notes.length) return <p className="empty">No notes yet.</p>;
  return (
    <>
      <p className="dim" style={{ marginBottom: 24 }}>
        {notes.notes.length} notes · last changed {dayTime(notes.updatedAt)} · {notes.chars.toLocaleString()} of 8,000 characters used
      </p>
      <ol className="notes">
        {notes.notes.map((note) => (
          <li key={note.n}>
            <span className="mono">{note.n}</span>
            <p>{note.text}</p>
          </li>
        ))}
      </ol>
    </>
  );
}
