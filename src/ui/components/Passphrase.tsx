/** The room passphrase, hidden until asked: a typo opens another, empty room and nothing says so. */
import type { JSX } from "preact";
import { useState } from "preact/hooks";

export function Passphrase(props: {
  label: string;
  placeholder: string;
  value: string;
  onInput: (value: string) => void;
}): JSX.Element {
  const [shown, setShown] = useState(false);
  return (
    <span class="row">
      <input
        class="input"
        // Two objects, not one `type`: the types of an input are told apart by it, one at a time.
        {...(shown ? ({ type: "text" } as const) : ({ type: "password" } as const))}
        value={props.value}
        // Never autofill a password saved for this origin: it would silently change the room.
        autoComplete="new-password"
        autoCapitalize="none"
        spellcheck={false}
        aria-label={props.label}
        placeholder={props.placeholder}
        onInput={(e) => props.onInput(e.currentTarget.value)}
      />
      <button
        type="button"
        class="btn btn-ghost"
        aria-label={shown ? "Hide passphrase" : "Show passphrase"}
        onClick={() => setShown(!shown)}
      >
        {shown ? "Hide" : "Show"}
      </button>
    </span>
  );
}
