"use client";

import { BarChart } from "@mdrbx/nerv-ui";

type Bar = { label: string; value: number };

/**
 * NERV-UI's bar chart, plus the numbers as a visually hidden table so screen
 * readers (and anyone who wants exact values) get them too.
 */
export function Bars({ bars, label, color, direction = "vertical" }: { bars: Bar[]; label: string; color: "cyan" | "orange" | "green"; direction?: "vertical" | "horizontal" }) {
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
