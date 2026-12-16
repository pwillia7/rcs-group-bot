"use client";

import { useActionState } from "react";

import { Section } from "@/components/page-head";

import { adminSignIn, adminSignOut, clearStandIn, setMode, type Result } from "./actions";

function Said({ r }: { r: Result }) {
  if (r.error)
    return (
      <p className="state bad" role="alert">
        {r.error}
      </p>
    );
  if (r.ok)
    return (
      <p className="state ok" role="status">
        {r.ok}
      </p>
    );
  return null;
}

export function AdminSignIn() {
  const [r, act, pending] = useActionState(adminSignIn, {});
  return (
    <form action={act} className="row">
      <label className="sr-only" htmlFor="admin-pass">
        Admin passcode
      </label>
      <input
        id="admin-pass"
        name="passcode"
        type="password"
        className="field"
        placeholder="Admin passcode"
        autoComplete="one-time-code"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        required
      />
      <button className="btn primary" disabled={pending}>
        {pending ? "Checking…" : "Sign in"}
      </button>
      <Said r={r} />
    </form>
  );
}

const MODES = [
  { value: "auto", label: "Auto", hint: "Qwen when it's up, Claude otherwise." },
  { value: "qwen", label: "Qwen only", hint: "Always Qwen, even when it's slow." },
  { value: "claude", label: "Claude only", hint: "Always Claude through the AI Gateway (costs money per message)." },
];

export function Controls({ mode, standIn }: { mode: string; standIn: boolean }) {
  const [m, modeAct, modePending] = useActionState(setMode, {});
  const [c, clearAct, clearPending] = useActionState(clearStandIn, {});
  return (
    <>
      <Section title="Model">
        <form action={modeAct}>
          <fieldset className="choices">
            <legend className="sr-only">Which model answers</legend>
            {MODES.map((o) => (
              <label key={o.value}>
                <input type="radio" name="mode" value={o.value} defaultChecked={mode === o.value} />
                <span>
                  <b>{o.label}</b> <span className="dim">{o.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <div className="row">
            <button className="btn primary" disabled={modePending}>
              Save
            </button>
            <Said r={m} />
          </div>
        </form>
      </Section>
      <Section title="Claude standing in">
        <p className="dim">{standIn ? "On: Qwen was slow or didn't answer, so Claude takes messages for a few minutes." : "Off."}</p>
        <form action={clearAct} className="row">
          <button className="btn" disabled={!standIn || clearPending}>
            Try Qwen again now
          </button>
          <Said r={c} />
        </form>
      </Section>
      <form action={adminSignOut}>
        <button className="btn">Sign out of admin</button>
      </form>
    </>
  );
}
