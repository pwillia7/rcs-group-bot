import { PhaseStatusStack } from "@mdrbx/nerv-ui";

import type { Status } from "@/lib/data/status";
import { dayTime, time } from "@/lib/time";

const ago = (ms: number, now: number) => {
  const m = Math.round((now - ms) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};

type Row = { name: string; cls: "ok" | "warn" | "bad" | "idle"; word: string; detail: string };

/** One row per part of the bot, shared by the full list and the glance stack. */
function statusRows(s: Status): Row[] {
  const beatAge = s.connector.heartbeat ? s.at - s.connector.heartbeat : Infinity;
  const phone =
    s.connector.state !== "ok"
      ? { cls: "bad" as const, word: s.connector.state.replace(/-/g, " "), detail: s.connector.reason ?? "The connection to the phone needs attention." }
      : beatAge > 5 * 60_000
        ? {
            cls: "bad" as const,
            word: "silent",
            detail: `No heartbeat from the connector since ${s.connector.heartbeat ? ago(s.connector.heartbeat, s.at) : "ever"}.`,
          }
        : { cls: "ok" as const, word: "connected", detail: `Linked to the phone; last heartbeat ${ago(s.connector.heartbeat!, s.at)}.` };
  const brain =
    s.mode === "claude"
      ? { cls: "warn" as const, word: "Claude", detail: "Set to always use Claude (AI Gateway)." }
      : s.mode === "qwen"
        ? { cls: "ok" as const, word: "Qwen", detail: "Set to always use Qwen." }
        : s.qwenStandIn
          ? {
              cls: "warn" as const,
              word: "Claude standing in",
              detail:
                s.standInWhy === "down"
                  ? "Qwen didn't answer a health check, so Claude takes messages for 2 minutes before trying again."
                  : "Qwen was slow to answer, so Claude takes messages for a few minutes.",
            }
          : {
              cls: "ok" as const,
              word: "auto",
              detail: `Qwen when it's up, Claude otherwise. Last reply came from ${s.lastBackend === "claude" ? "Claude" : "Qwen"}.`,
            };
  return [
    { name: "Phone link", ...phone },
    { name: "Model", ...brain },
    {
      name: "Chat today",
      cls: s.today.messages ? ("ok" as const) : ("idle" as const),
      word: `${s.today.messages} message${s.today.messages === 1 ? "" : "s"}`,
      detail: s.today.last ? `Last from ${s.today.last.from} at ${time(s.today.last.ts)}.` : "Quiet so far.",
    },
  ];
}

/** One line per part of the bot: a colored dot plus the word, never color alone. */
export function StatusPanel({ s }: { s: Status }) {
  const rows = statusRows(s);
  return (
    <ul className="status">
      {rows.map((r) => (
        <li key={r.name}>
          <span className="status-name">{r.name}</span>
          <span className={`state ${r.cls}`}>{r.word}</span>
          <span className="status-detail">{r.detail}</span>
        </li>
      ))}
    </ul>
  );
}

const PHASE = { ok: "ok", warn: "warning", bad: "danger", idle: "inactive" } as const;

/** The same rows as a NERV phase stack: the overview's quick look. */
export function StatusGlance({ s }: { s: Status }) {
  const rows = statusRows(s);
  return (
    <div className="glance">
      <div aria-hidden="true">
        <PhaseStatusStack title="Systems" color="orange" phases={rows.map((r) => ({ label: r.name, status: PHASE[r.cls], value: r.word.toUpperCase() }))} />
      </div>
      <ul className="sr-only">
        {rows.map((r) => (
          <li key={r.name}>
            {r.name}: {r.word}. {r.detail}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Upcoming({ s }: { s: Status }) {
  return (
    <>
      {s.reminders.length ? (
        <ul className="list">
          {s.reminders.map((r) => (
            <li key={r.id}>
              <p>
                <b className="mono" style={{ color: "var(--data)" }}>
                  {dayTime(r.dueAt)}
                </b>{" "}
                {r.text}{" "}
                <span className="dim">
                  ({r.by}
                  {r.repeat !== "none" ? `, ${r.repeat}` : ""})
                </span>
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="dim">No reminders set.</p>
      )}
    </>
  );
}

/** Long jobs the bot does at night, with each one's last report. */
export function OvernightJobs({ s }: { s: Status }) {
  if (!s.overnight.length) return <p className="dim">Nothing queued for overnight.</p>;
  return (
    <ul className="list">
      {s.overnight.map((j) => (
        <li key={j.id}>
          <p style={{ paddingLeft: 0 }}>
            <b>{j.title}</b> <span className="dim">({j.by}, {dayTime(j.addedAt)})</span>
          </p>
          <p style={{ paddingLeft: 0, marginTop: 6 }}>
            <span className={`state ${j.cls}`}>{j.word}</span> <span className="dim">{j.detail}</span>
          </p>
          {j.report && (
            <details className="more">
              <summary>Last report</summary>
              <p style={{ whiteSpace: "pre-wrap" }}>{j.report}</p>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}

export function OpenPolls({ s }: { s: Status }) {
  if (!s.polls.length) return <p className="dim">No open polls.</p>;
  return (
    <ul className="list">
      {s.polls.map((p) => {
        const total = Object.values(p.votes).reduce((a, b) => a + b, 0);
        return (
          <li key={p.id}>
            <p style={{ paddingLeft: 0 }}>
              <b>{p.question}</b>{" "}
              <span className="dim">
                ({total} vote{total === 1 ? "" : "s"})
              </span>
            </p>
            <ul className="tally" style={{ marginTop: 8 }}>
              {p.options.map((o) => (
                <li key={o.letter}>
                  <span>
                    {o.letter}. {o.label}
                  </span>
                  <b>{p.votes[o.letter] ?? 0}</b>
                </li>
              ))}
            </ul>
          </li>
        );
      })}
    </ul>
  );
}
