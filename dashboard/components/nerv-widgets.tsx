"use client";

// NERV-UI countdowns to what's coming up; they need the browser's clock.

import { SegmentDisplay } from "@mdrbx/nerv-ui";
import { useEffect, useState } from "react";

function useNow(everyMs = 1000) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}

/** Seconds until the next hh:00 wall-clock time in a time zone. */
function secondsUntilHour(hour: number, timeZone: string, now: number) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const sinceMidnight = get("hour") * 3600 + get("minute") * 60 + get("second");
  return (((hour * 3600 - sinceMidnight) % 86400) + 86400) % 86400 || 86400;
}

/** Seven-segment countdowns to the next reminder and the daily quote post. */
export function Countdowns({ nextReminder, quoteHour, timeZone }: { nextReminder?: { at: number; text: string }; quoteHour?: number; timeZone: string }) {
  const now = useNow(60_000);
  if (now == null) return <div className="countdowns" />;
  const items: { key: string; seconds: number; label: string; sub: string }[] = [];
  if (nextReminder && nextReminder.at - now < 100 * 3600_000) {
    items.push({
      key: `r${nextReminder.at}`,
      seconds: Math.max(0, Math.round((nextReminder.at - now) / 1000)),
      label: "Next reminder",
      sub: nextReminder.text,
    });
  }
  if (quoteHour != null) {
    items.push({
      key: `q${quoteHour}`,
      seconds: secondsUntilHour(quoteHour, timeZone, now),
      label: "Daily quote",
      sub: `${quoteHour % 12 || 12} ${quoteHour < 12 ? "AM" : "PM"} every day`,
    });
  }
  if (!items.length) return null;
  return (
    <div className="countdowns">
      {items.map((i) => (
        <div
          key={i.key}
          className="countdown"
          role="timer"
          aria-label={`${i.label} in ${Math.floor(i.seconds / 3600)} h ${Math.floor((i.seconds % 3600) / 60)} min`}
        >
          <div aria-hidden="true">
            <SegmentDisplay
              value={i.seconds}
              countdown
              format="H:MM:SS"
              label={i.label}
              subLabel={i.sub.length > 40 ? `${i.sub.slice(0, 39)}…` : i.sub}
              size="md"
              color="orange"
            />
          </div>
        </div>
      ))}
    </div>
  );
}
