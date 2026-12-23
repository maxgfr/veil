import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Icon } from "./Icons";

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Refused (an in-app browser, a permission): the older way often still works.
    return copyBySelection(text);
  }
}

function copyBySelection(text: string): boolean {
  const focused = document.activeElement;
  const box = document.createElement("textarea");
  box.value = text;
  box.readOnly = true;
  box.className = "copy-source";
  // Everything outside an open dialog is inert, and cannot be selected.
  (document.querySelector("dialog[open]") ?? document.body).append(box);
  box.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    box.remove();
    if (focused instanceof HTMLElement) focused.focus();
  }
}

const COPY_LABEL = { idle: "Copy", copied: "Copied", failed: "Couldn't copy" } as const;

/**
 * "Copy", then "Copied" for a moment once the clipboard has it. When the browser refuses, it says
 * so and selects the text beside it, ready for the keyboard or the phone's own menu.
 */
export function CopyButton(props: {
  text: string;
  class?: string;
  /** Id of what is copied, when "Copy" alone would be ambiguous (a row in a list). */
  describedby?: string;
  testid?: string;
}): JSX.Element {
  const [state, setState] = useState<keyof typeof COPY_LABEL>("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), state === "copied" ? 1800 : 6000);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <button
      type="button"
      class={props.class ?? "btn btn-secondary"}
      aria-describedby={props.describedby}
      data-testid={props.testid}
      onClick={async (e) => {
        const beside = e.currentTarget
          .closest(".copy-row")
          ?.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
        const ok = await copyText(props.text);
        setState(ok ? "copied" : "failed");
        if (!ok) beside?.select();
      }}
    >
      <Icon name={state === "copied" ? "check" : state === "failed" ? "alert" : "copy"} size={18} />
      {COPY_LABEL[state]}
    </button>
  );
}
