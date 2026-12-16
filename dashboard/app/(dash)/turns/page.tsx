import type { Metadata } from "next";
import { Suspense } from "react";

import { Ring } from "@/app/(dash)/stats/charts";
import { Gate, Loading } from "@/components/gate";
import { PageHead, Section } from "@/components/page-head";
import { readTurns, type TurnLog } from "@/lib/data/turns";
import { dayTime } from "@/lib/time";

export const metadata: Metadata = { title: "Turns" };

export default function Page() {
  return (
    <>
      <PageHead title="Turns" summary="Every time the bot answered: which model, how long it took, the tools it used and the tokens it spent. The last 200." />
      <Suspense fallback={<Loading lines={10} />}>
        <Gate next="/turns">
          <Content />
        </Gate>
      </Suspense>
    </>
  );
}

const model = (id: string) => (/qwen/i.test(id) ? "Qwen" : id.replace(/^anthropic\//, "").replace(/^claude-/, ""));
const secs = (ms: number) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s` : `${(ms / 1000).toFixed(1)}s`);
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

function tools(names: string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(", ");
}

const answeredBy = (a: { qwen: number; claude: number }) =>
  [a.qwen ? `Qwen${a.qwen > 1 ? ` ×${a.qwen}` : ""}` : "", a.claude ? `Claude${a.claude > 1 ? ` ×${a.claude}` : ""}` : ""].filter(Boolean).join(" + ") || "—";

async function Content() {
  const turns = await readTurns();
  if (!turns.length) return <p className="empty">No turns logged yet. They start with the next deploy.</p>;
  const day = turns.filter((t) => t.at > Date.now() - 86_400_000);
  // answered counts real fallbacks; models alone also lists compaction's Claude summary.
  const usedClaude = (t: TurnLog) => (t.answered ? t.answered.claude > 0 : t.models.some((m) => !/qwen/i.test(m)));
  const claude = day.filter(usedClaude);
  const cost = day.reduce((a, t) => a + (t.costUsd ?? 0), 0);
  const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);
  const firstTokens = day.map((t) => t.firstTokenMs).filter((x): x is number => x != null);
  return (
    <>
      <Section title="Last 24 hours">
        <div className="figures-with-ring">
          {day.length > 0 && <Ring value={((day.length - claude.length) / day.length) * 100} label="On the home PC" color="green" />}
          <div className="figures">
            <div className="figure">
              <b>{day.length}</b>
              <span>turns</span>
            </div>
            <div className="figure">
              <b>{claude.length}</b>
              <span>used Claude</span>
            </div>
            <div className="figure">
              <b>{secs(median(day.map((t) => t.ms)))}</b>
              <span>median time</span>
            </div>
            {firstTokens.length > 0 && (
              <div className="figure">
                <b>{secs(median(firstTokens))}</b>
                <span>median Qwen first token</span>
              </div>
            )}
            <div className="figure">
              <b>{day.filter((t) => t.outcome !== "completed").length}</b>
              <span>failed or cancelled</span>
            </div>
            <div className="figure">
              <b>${cost.toFixed(2)}</b>
              <span>reported model cost</span>
            </div>
          </div>
        </div>
      </Section>
      <Section title="Turns">
        <div className="table-wrap">
          <table className="turns">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Asked</th>
                <th scope="col">Model</th>
                <th scope="col">Time</th>
                <th scope="col">Tools</th>
                <th scope="col" className="num">
                  Tokens in / out
                </th>
              </tr>
            </thead>
            <tbody>
              {turns.map((t: TurnLog) => (
                <tr key={t.turnId} className={t.outcome !== "completed" ? "failed" : undefined}>
                  <td className="mono nowrap">{dayTime(t.at)}</td>
                  <td className="prompt">
                    {t.channel === "schedule" ? <span className="dim">[schedule] </span> : null}
                    {t.prompt || <span className="dim">(no text)</span>}
                    {t.outcome !== "completed" && <span className="state bad"> {t.outcome}</span>}
                  </td>
                  <td className="nowrap">
                    {t.answered ? answeredBy(t.answered) : t.models.map(model).join(" → ") || "—"}
                    {t.claudeWhy?.length ? <span className="dim block">{t.claudeWhy.join("; ")}</span> : null}
                  </td>
                  <td className="mono nowrap">
                    {secs(t.ms)}
                    {t.firstTokenMs != null || (t.queuedMs ?? 0) >= 1000 ? (
                      <span className="dim block">
                        {[t.firstTokenMs != null ? `1st token ${secs(t.firstTokenMs)}` : "", (t.queuedMs ?? 0) >= 1000 ? `queued ${secs(t.queuedMs!)}` : ""]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    ) : null}
                  </td>
                  <td className="tools">{tools(t.tools) || <span className="dim">—</span>}</td>
                  <td className="mono num nowrap">
                    {k(t.tokens.input)} / {k(t.tokens.output)}
                    {t.modelCalls && t.modelCalls > 1 ? <span className="dim block">{t.modelCalls} calls</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
    </>
  );
}
