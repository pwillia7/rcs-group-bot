// The bot's overnight queue (its agent/lib/overnight.ts): long jobs it works on
// between 1 and 6 AM. Pure, so the tests can use it.

export type Job = {
  id: string;
  title: string;
  by: string;
  addedAt: number;
  status: "waiting" | "paused" | "done";
  rounds: number;
  report?: string;
  why?: "blocked" | "stuck" | "nights";
};
export type JobRow = Job & { cls: "ok" | "warn" | "idle"; word: string; detail: string };

const WHY = {
  blocked: "Needs an answer from the group before it can go on.",
  stuck: "Two rounds in a row got nowhere, so it stopped.",
  nights: "Two nights without finishing. Someone has to say whether to go on.",
} as const;

/** Oldest first. `running`: the round under way, "overnight:<job>:<round>". */
export function jobRows(jobs: Job[], running: string | null): JobRow[] {
  const [, now] = running?.match(/^overnight:([^:]+):\d+$/) ?? [];
  return [...jobs]
    .sort((a, b) => a.addedAt - b.addedAt)
    .map((j) => {
      const rounds = `${j.rounds} round${j.rounds === 1 ? "" : "s"} so far.`;
      if (j.id === now) return { ...j, cls: "ok", word: "working", detail: `Round ${j.rounds} is running.` };
      if (j.status === "done") return { ...j, cls: "ok", word: "done", detail: "Goes out in the 8 AM summary." };
      if (j.status === "paused") return { ...j, cls: "warn", word: "paused", detail: WHY[j.why ?? "stuck"] };
      return { ...j, cls: "idle", word: "queued", detail: j.rounds ? `${rounds} Goes on between 1 and 6 AM.` : "Starts between 1 and 6 AM." };
    });
}
