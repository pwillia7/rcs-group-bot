"use client";

import { useActionState } from "react";

import { signIn } from "./actions";

export function SignInForm({ next }: { next: string }) {
  const [state, action, pending] = useActionState(signIn, {});
  return (
    <form action={action} className="signin">
      <label htmlFor="passcode">Passcode</label>
      <p className="hint">Ask the group for it.</p>
      <input type="hidden" name="next" value={next} />
      <div className="row">
        <input id="passcode" name="passcode" type="password" autoComplete="current-password" required autoFocus className="field" />
        <button type="submit" className="btn primary" disabled={pending}>
          {pending ? "Checking…" : "Open"}
        </button>
      </div>
      {state.error && (
        <p className="error" role="alert">
          {state.error}
        </p>
      )}
    </form>
  );
}
