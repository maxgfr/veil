/** Asked before leaving a room that still has files on their way, or received and maybe not saved. */
import type { JSX } from "preact";
import type { Unfinished } from "../../features/files";
import { Sheet } from "./Sheet";

export function LeaveSheet(props: {
  open: boolean;
  unfinished: Unfinished;
  onStay: () => void;
  onLeave: () => void;
}): JSX.Element {
  const { receiving, sending, unsaved } = props.unfinished;
  const groups = [
    { label: "Still being received", names: receiving },
    { label: "Still being sent", names: sending },
    { label: "Received, but not saved or not checked", names: unsaved },
  ].filter((g) => g.names.length > 0);
  return (
    <Sheet open={props.open} onClose={props.onStay} title="Leave the room?" testid="leave-sheet">
      <div class="stack">
        <p class="muted">
          {groups.length > 0 ? "Leaving now loses these files:" : "Everything is finished."}
        </p>
        {unsaved.length > 0 && (
          <p class="muted small">
            Your browser does not tell this page how a download ended. Those that are in your
            downloads are safe.
          </p>
        )}
        {groups.map((g) => (
          <div key={g.label} class="stack-sm">
            <span class="label">{g.label}</span>
            <ul class="leave-files">
              {g.names.map((n, i) => (
                <li key={`${n}-${i}`} dir="auto">
                  {n}
                </li>
              ))}
            </ul>
          </div>
        ))}
        <div class="row row-end">
          <button
            type="button"
            class="btn btn-danger-ghost"
            onClick={props.onLeave}
            data-testid="leave-anyway"
          >
            {groups.length > 0 ? "Leave anyway" : "Leave"}
          </button>
          <button
            type="button"
            class="btn btn-primary"
            onClick={props.onStay}
            data-testid="leave-stay"
          >
            Stay
          </button>
        </div>
      </div>
    </Sheet>
  );
}
