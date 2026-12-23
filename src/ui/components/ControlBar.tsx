import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { RoomMode } from "../../crypto/room";
import type { RoomSession } from "../session";
import { type Layout, saveSettings, settings } from "../settings";
import { Icon, type IconName } from "./Icons";
import { FITS } from "./VideoGrid";

function Control(props: {
  icon: IconName;
  label: string;
  onClick: () => void;
  pressed?: boolean;
  tone?: "off" | "danger" | "on" | undefined;
  badge?: number;
  testid?: string;
}): JSX.Element {
  return (
    <button
      type="button"
      class={`control${props.tone ? ` control-${props.tone}` : ""}`}
      aria-label={props.label}
      aria-pressed={props.pressed}
      title={props.label}
      onClick={props.onClick}
      data-testid={props.testid}
    >
      <Icon name={props.icon} size={22} />
      {!!props.badge && <span class="badge tabular">{props.badge > 99 ? "99+" : props.badge}</span>}
    </button>
  );
}

const LAYOUTS: { value: Layout; label: string; hint: string }[] = [
  { value: "auto", label: "Auto", hint: "Large when someone shares or you pin" },
  { value: "grid", label: "Grid", hint: "Everyone the same size" },
  { value: "spotlight", label: "Spotlight", hint: "One in large, the rest beside" },
];

function MenuItem(props: {
  label: string;
  hint: string;
  checked: boolean;
  onPick: () => void;
  testid: string;
}): JSX.Element {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={props.checked}
      class="menu-item"
      onClick={props.onPick}
      data-testid={props.testid}
    >
      <span class="menu-check" aria-hidden="true">
        {props.checked && <Icon name="check" size={16} />}
      </span>
      <span>
        <span class="menu-label">{props.label}</span>
        <span class="menu-hint">{props.hint}</span>
      </span>
    </button>
  );
}

/**
 * Grid, Spotlight or Auto: how this device lays out the call; and how camera
 * videos sit in their tiles.
 */
function LayoutMenu(): JSX.Element {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** Closes from the keyboard or a choice: the focus goes back to the button, not to the page. */
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!(e.target instanceof Node && root.current?.contains(e.target))) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      close();
    };
    addEventListener("pointerdown", away);
    addEventListener("keydown", key);
    return () => {
      removeEventListener("pointerdown", away);
      removeEventListener("keydown", key);
    };
  }, [open]);
  const { layout, videoFit } = settings.value;
  return (
    <div class="layout-menu" ref={root}>
      <button
        ref={button}
        type="button"
        class="control"
        aria-label="Layout"
        title="Layout"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        data-testid="layout"
      >
        <Icon name="layout" size={22} />
      </button>
      {open && (
        <div class="menu" role="menu" aria-label="Layout">
          {LAYOUTS.map((l) => (
            <MenuItem
              key={l.value}
              label={l.label}
              hint={l.hint}
              checked={layout === l.value}
              onPick={() => {
                saveSettings({ ...settings.value, layout: l.value });
                close();
              }}
              testid={`layout-${l.value}`}
            />
          ))}
          <fieldset class="menu-group">
            <legend class="menu-heading">Camera picture</legend>
            {(Object.keys(FITS) as (keyof typeof FITS)[]).map((f) => (
              <MenuItem
                key={f}
                label={FITS[f].label}
                hint={FITS[f].hint}
                checked={videoFit === f}
                onPick={() => {
                  saveSettings({ ...settings.value, videoFit: f });
                  close();
                }}
                testid={`fit-${f}`}
              />
            ))}
          </fieldset>
        </div>
      )}
    </div>
  );
}

export type SidePanel = "chat" | "files" | null;

export function ControlBar(props: {
  session: RoomSession;
  mode: RoomMode;
  side: SidePanel;
  onSide: (side: SidePanel) => void;
  onRecord: () => void;
  onLeave: () => void;
}): JSX.Element {
  const s = props.session;
  const m = s.media;
  const canScreen = typeof navigator.mediaDevices?.getDisplayMedia === "function";
  const canRecord = typeof MediaRecorder !== "undefined";
  const recording = s.recording.value !== "idle";
  const input = useRef<HTMLInputElement>(null);
  const toggle = (panel: Exclude<SidePanel, null>) =>
    props.onSide(props.side === panel ? null : panel);
  return (
    <nav class="controls" aria-label={props.mode === "files" ? "Room controls" : "Call controls"}>
      {props.mode === "call" ? (
        <>
          <Control
            icon={m.micOn ? "mic" : "micOff"}
            label={m.micOn ? "Mute microphone" : "Unmute microphone"}
            pressed={m.micOn}
            tone={m.micOn ? "on" : "off"}
            onClick={() => void s.toggleMic()}
            testid="toggle-mic"
          />
          <Control
            icon={m.camOn ? "cam" : "camOff"}
            label={m.camOn ? "Turn camera off" : "Turn camera on"}
            pressed={m.camOn}
            tone={m.camOn ? "on" : "off"}
            onClick={() => void s.toggleCam()}
            testid="toggle-cam"
          />
          {canScreen && (
            <Control
              icon="screen"
              label={m.screenOn ? "Stop sharing screen" : "Share screen"}
              pressed={m.screenOn}
              tone={m.screenOn ? "on" : undefined}
              onClick={() => void s.toggleScreen()}
              testid="toggle-screen"
            />
          )}
          <LayoutMenu />
          {canRecord && (
            <Control
              icon="record"
              label={recording ? "Stop recording" : "Start recording"}
              pressed={recording}
              tone={recording ? "danger" : undefined}
              onClick={props.onRecord}
              testid="toggle-record"
            />
          )}
          <Control
            icon="file"
            label={props.side === "files" ? "Hide files" : "Show files"}
            pressed={props.side === "files"}
            badge={s.pendingFiles.value}
            onClick={() => toggle("files")}
            testid="toggle-files"
          />
        </>
      ) : (
        <>
          <input
            ref={input}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const files = e.currentTarget.files;
              if (files?.length) void s.offerFiles([...files]);
              e.currentTarget.value = "";
            }}
          />
          <Control
            icon="attach"
            label="Send files"
            onClick={() => input.current?.click()}
            testid="add-files"
          />
        </>
      )}
      <Control
        icon="chat"
        label={props.side === "chat" ? "Hide chat" : "Show chat"}
        pressed={props.side === "chat"}
        badge={s.unread.value}
        onClick={() => toggle("chat")}
        testid="toggle-chat"
      />
      <Control
        icon="leave"
        label="Leave room"
        tone="danger"
        onClick={props.onLeave}
        testid="leave"
      />
    </nav>
  );
}
