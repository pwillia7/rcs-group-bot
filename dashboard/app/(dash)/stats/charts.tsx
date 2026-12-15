"use client";

import { BarChart, Gauge, PieChart } from "@mdrbx/nerv-ui";

type Bar = { label: string; value: number };

/**
 * NERV-UI's bar chart, plus the numbers as a visually hidden table so screen
 * readers (and anyone who wants exact values) get them too.
 */
export function Bars({
  bars,
  label,
  color,
  direction = "vertical",
}: {
  bars: Bar[];
  label: string;
  color: "cyan" | "orange" | "green";
  direction?: "vertical" | "horizontal";
}) {
  return (
    <figure className="chart" aria-label={label}>
      <div aria-hidden="true">
        <BarChart bars={bars} color={color} direction={direction} showValues showGrid height={direction === "vertical" ? 220 : undefined} />
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <tbody>
          {bars.map((b) => (
            <tr key={b.label}>
              <th scope="row">{b.label}</th>
              <td>{b.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

type Slice = { label: string; value: number };

/** NERV-UI donut of shares, with the same hidden table for screen readers. */
export function Donut({ slices, label }: { slices: Slice[]; label: string }) {
  const total = slices.reduce((n, s) => n + s.value, 0) || 1;
  return (
    <figure className="chart donut" aria-label={label}>
      <div aria-hidden="true">
        <PieChart slices={slices} donut showLegend showLabels color="mixed" size={220} />
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <tbody>
          {slices.map((s) => (
            <tr key={s.label}>
              <th scope="row">{s.label}</th>
              <td>
                {s.value} ({Math.round((s.value / total) * 100)}%)
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/** NERV-UI ring gauge for one percentage. */
export function Ring({ value, label, color = "cyan" }: { value: number; label: string; color?: "cyan" | "green" | "orange" }) {
  return (
    <figure className="chart ring" aria-label={`${label}: ${Math.round(value)}%`}>
      <div aria-hidden="true">
        <Gauge value={Math.round(value)} label={label} unit="%" variant="ring" color={color} size={160} />
      </div>
    </figure>
  );
}
