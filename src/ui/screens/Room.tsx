import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { RoomMode } from "../../crypto/room";
import { ChatPanel } from "../components/ChatPanel";
import { ConnectionSheet } from "../components/ConnectionSheet";
import { ControlBar, type SidePanel } from "../components/ControlBar";
import { FilesPanel } from "../components/FilesPanel";
import { hueOf, initials } from "../components/format";
import { Icon } from "../components/Icons";
import { LeaveSheet } from "../components/LeaveSheet";
import { RecordingSheet } from "../components/RecordingSheet";
import { SettingsSheet } from "../components/SettingsSheet";
import { ShareSheet } from "../components/ShareSheet";
import { Sheet } from "../components/Sheet";
import { Stage } from "../components/Spotlight";
import { Toasts } from "../components/Toast";
import { VerifySheet } from "../components/VerifySheet";
import { browserOnline, connectionSummary, LINK_LABEL } from "../connection";
import { dropped } from "../drop";
import type { MemberView, RecordingFiles, RoomSession } from "../session";
import { keepAwake } from "../wake";

/** "Ada", "Ada and Bob", "Ada, Bob and Cy". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function wideScreen(): boolean {
  return typeof matchMedia === "function" && matchMedia("(min-width: 900px)").matches;
}

export function Room(props: {
  session: RoomSession;
  link: string;
  mode: RoomMode;
  inviteOnEntry: boolean;
  onLeave: () => void;
  /** Another room's link was opened while in this one. */
  otherRoom?: { onOpen: () => void; onDismiss: () => void } | null;
}): JSX.Element {
  const s = props.session;
  s.tick.value;
  const files = props.mode === "files";
  // A files room keeps the Files view uncluttered: chat is one button away.
  const [side, setSide] = useState<SidePanel>(() => (!files && wideScreen() ? "chat" : null));
  const [share, setShare] = useState(false);
  const [people, setPeople] = useState(false);
  const [connection, setConnection] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [verify, setVerify] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [recordingFiles, setRecordingFiles] = useState<RecordingFiles | null>(null);
  // Where to go once the recording's files were offered (home, or another room).
  const [leaveAfterRecording, setLeaveAfterRecording] = useState<(() => void) | null>(null);
  // Where to go if the user leaves files behind.
  const [confirmLeave, setConfirmLeave] = useState<(() => void) | null>(null);
  // The tile in large, `${peerId}:camera` or `${peerId}:screen`: yours alone, never sent.
  const [pinned, setPinned] = useState<string | null>(null);

  const members = s.members();
  const others = members.filter((m) => !m.self);
  // A files room never shows the call stage, even if someone else has a camera on.
  const inCall = !files && members.some((m) => m.media.audio || m.media.video || m.media.screen);
  const netOnline = browserOnline.value;
  const summary = connectionSummary({
    online: netOnline,
    transports: s.transports,
    others,
    links: s.links,
  });
  const count = others.length === 0 ? "Waiting for others" : `${others.length + 1} in the room`;
  const online = s.transports.filter((t) => t.state === "online").map((t) => t.name);
  const e2eeMedia = inCall && s.mediaE2ee();
  const recorders = members.filter((m) => m.media.recording).map((m) => m.nick);
  const hint = s.connectivityHint;
  const unfinished = s.unfinished();
  const unsavedRecording = recordingFiles ? null : s.unsavedRecordings()[0];
  const transferring = unfinished.receiving.length + unfinished.sending.length > 0;

  const toggleRecording = async () => {
    if (s.recording.value === "idle") {
      return s.startRecording();
    }
    const done = await s.stopRecording();
    if (done) showRecording(done);
  };

  const showRecording = (done: RecordingFiles) => setRecordingFiles(done);

  /** Goes, unless files would be lost: then asks first. */
  const leaveFiles = (then: () => void) => {
    const u = s.files.unfinished();
    if (u.receiving.length + u.sending.length + u.unsaved.length > 0) setConfirmLeave(() => then);
    else then();
  };

  // Leaving while recording stops it first. Every recording not saved is offered before going, one
  // after the other: `offered` holds those the user has already seen and chosen to leave.
  const leave = async (
    then: () => void = props.onLeave,
    offered: readonly RecordingFiles[] = [],
  ) => {
    const last = s.recording.value !== "idle" ? await s.stopRecording() : null;
    // One that could not be written is shown too: leaving is no reason not to say it.
    const failed = last && !last.video && !last.audio ? last : undefined;
    const done = failed ?? s.unsavedRecordings().find((f) => !offered.includes(f));
    if (done) {
      showRecording(done);
      setLeaveAfterRecording(() => () => {
        setRecordingFiles(null);
        setLeaveAfterRecording(null);
        void leave(then, [...offered, done]);
      });
      return;
    }
    leaveFiles(then);
  };

  useEffect(() => {
    const leave = () => void s.leave();
    // Closing the tab, a reload, the Back button of the browser: the browser asks for us.
    const ask = (e: BeforeUnloadEvent) => {
      const u = s.unfinished();
      if (u.recording || u.receiving.length + u.sending.length + u.unsaved.length > 0)
        e.preventDefault();
    };
    // Brought back by the back/forward cache after we left: open the link again.
    const back = (e: PageTransitionEvent) => {
      if (e.persisted) location.reload();
    };
    addEventListener("beforeunload", ask);
    addEventListener("pagehide", leave);
    addEventListener("pageshow", back);
    return () => {
      removeEventListener("beforeunload", ask);
      removeEventListener("pagehide", leave);
      removeEventListener("pageshow", back);
    };
  }, [s]);

  // A phone that turns its screen off cuts the call, or the transfer.
  useEffect(() => (inCall || transferring ? keepAwake() : undefined), [inCall, transferring]);

  // Drop files anywhere in the room to share them.
  useEffect(() => {
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;
    const over = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragging(true);
    };
    const leave = (e: DragEvent) => {
      if (e.relatedTarget === null) setDragging(false);
    };
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragging(false);
      const { files, folders } = e.dataTransfer
        ? dropped(e.dataTransfer)
        : { files: [], folders: [] };
      if (folders.length)
        s.toast(`Folders can't be sent: compress ${folders.join(", ")} first.`, "warn");
      if (files.length) {
        void s.offerFiles(files);
        if (props.mode === "call") setSide("files");
      }
    };
    addEventListener("dragover", over);
    addEventListener("dragleave", leave);
    addEventListener("drop", drop);
    return () => {
      removeEventListener("dragover", over);
      removeEventListener("dragleave", leave);
      removeEventListener("drop", drop);
    };
  }, [s, props.mode]);

  // Escape puts a pinned tile back, unless something else (a sheet, a menu) took the key.
  useEffect(() => {
    if (!pinned) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("dialog[open]"))
        setPinned(null);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, [pinned]);

  // Only the creator should be prompted to invite people. Someone following
  // a link is waiting for the sender and must not have their file view covered.
  useEffect(() => {
    if (!props.inviteOnEntry) return;
    const t = setTimeout(() => {
      if (s.room.members.size === 0) setShare(true);
    }, 1200);
    return () => clearTimeout(t);
  }, [s, props.inviteOnEntry]);

  return (
    <div
      class={`room room-${props.mode}${side ? " chat-open" : ""}${dragging ? " dragging" : ""}`}
      data-testid="room"
      data-mode={props.mode}
      data-peer-id={s.peerId}
      data-key-id={String(s.room.keys.keyId)}
      data-members={String(others.length)}
      data-links={String(s.room.readyIds().length)}
      data-mic-device={s.media.activeDeviceId("audio")}
      data-noise-reduction={String(s.media.denoising)}
      data-cam-device={s.media.activeDeviceId("video")}
    >
      <header class="room-head">
        <div class="room-id" title={`Room ${s.badgeNames.join(" · ")}`}>
          <span class="room-badge" role="img" aria-label={`Room ${s.badgeNames.join(", ")}`}>
            {s.badge.join("")}
          </span>
          <button
            type="button"
            class="status"
            onClick={() => setConnection(true)}
            aria-label={`${count} · ${summary.label}`}
            data-state={summary.tone}
            data-testid="status"
          >
            <span class={`dot dot-${summary.tone}`} aria-hidden="true" />
            <span class="tabular">
              {count}
              <span class="hide-sm"> · {summary.label}</span>
            </span>
          </button>
          {files && (
            <span
              class="chip chip-ok hide-sm"
              title="A room for sending files: no camera or microphone"
            >
              <Icon name="file" size={14} />
              Files
            </span>
          )}
          {recorders.length > 0 && (
            <span
              class="chip chip-rec"
              role="img"
              aria-label={`${joinNames(recorders)} ${recorders.length > 1 ? "are" : "is"} recording`}
              title={`${joinNames(recorders)} ${recorders.length > 1 ? "are" : "is"} recording`}
              data-testid="rec-indicator"
            >
              <span class="rec-dot" aria-hidden="true" />
              REC
            </span>
          )}
          {e2eeMedia && (
            <span
              class="chip chip-ok"
              role="img"
              aria-label="E2EE media"
              data-testid="e2ee-badge"
              title="Audio and video frames are encrypted end to end, with post-quantum keys"
            >
              <Icon name="shield" size={14} />
              {/* The shield alone on a phone, where the words push the bar into the buttons. */}
              <span class="hide-sm">E2EE media</span>
            </span>
          )}
        </div>
        <div class="room-actions">
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            onClick={() => setShare(true)}
            data-testid="invite"
          >
            <Icon name="share" size={16} />
            <span class="hide-sm">Invite</span>
          </button>
          <button
            type="button"
            class="icon-btn"
            aria-label="People"
            onClick={() => setPeople(true)}
          >
            <Icon name="users" />
          </button>
          <button
            type="button"
            class="icon-btn"
            aria-label="Settings"
            onClick={() => setSettingsOpen(true)}
          >
            <Icon name="settings" />
          </button>
        </div>
      </header>

      {props.otherRoom ? (
        <div class="banner banner-warn" role="status" data-testid="other-room">
          <Icon name="link" size={18} />
          <span>You opened another room link: leave this room to join it.</span>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onClick={() => void leave(props.otherRoom?.onOpen)}
            data-testid="open-other-room"
          >
            Leave and open it
          </button>
          <button
            type="button"
            class="icon-btn"
            aria-label="Stay in this room"
            onClick={props.otherRoom.onDismiss}
          >
            <Icon name="x" size={18} />
          </button>
        </div>
      ) : !netOnline ? (
        <div class="banner banner-bad" role="status" data-testid="offline">
          <Icon name="wifi" size={18} />
          <span>You're offline. The room reconnects when the network comes back.</span>
        </div>
      ) : unsavedRecording ? (
        <div class="banner banner-warn" role="status" data-testid="recording-unsaved">
          <Icon name="record" size={18} />
          <span>
            {unsavedRecording.downloaded
              ? "Check that your recording was saved: it is lost here when you leave the room."
              : "A recording is not saved yet: it is lost when you leave the room."}
          </span>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            onClick={() => showRecording(unsavedRecording)}
          >
            {unsavedRecording.downloaded ? "Check it" : "Save it"}
          </button>
        </div>
      ) : (
        hint && (
          <div class="banner banner-warn" role="status" data-testid="connectivity-hint">
            <Icon name="alert" size={18} />
            <span>{hint.text}</span>
            {hint.settings && (
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                onClick={() => setSettingsOpen(true)}
              >
                Settings
              </button>
            )}
          </div>
        )
      )}

      <main class="stage">
        {files ? (
          <FilesPanel session={s} variant="main" onInvite={() => setShare(true)} />
        ) : inCall || others.length > 0 ? (
          // Everyone in the room is on the stage, microphone and camera on or not.
          <Stage session={s} members={members} pinned={pinned} onPin={setPinned} />
        ) : (
          <div class="empty-stage">
            <div class="pulse" aria-hidden="true">
              <Icon name="wifi" size={28} />
            </div>
            <h2>Waiting for others to join</h2>
            <p class="muted">
              Share the link. People who open it connect to you directly.
              {online.length === 0 &&
                s.transports.length > 0 &&
                " Still reaching the rendezvous relays…"}
            </p>
            <button type="button" class="btn btn-primary" onClick={() => setShare(true)}>
              <Icon name="share" size={18} />
              Invite people
            </button>
          </div>
        )}
      </main>

      <aside class="side" aria-hidden={!side}>
        {side === "chat" && <ChatPanel session={s} onClose={() => setSide(null)} />}
        {side === "files" && (
          <FilesPanel session={s} variant="side" onClose={() => setSide(null)} />
        )}
      </aside>

      <ControlBar
        session={s}
        mode={props.mode}
        side={side}
        onSide={setSide}
        onRecord={() => void toggleRecording()}
        onLeave={() => void leave()}
      />

      {dragging && (
        <div class="drop-overlay" aria-hidden="true">
          <Icon name="attach" size={32} />
          <span>Drop to share with the room</span>
        </div>
      )}

      <ShareSheet
        open={share}
        onClose={() => setShare(false)}
        link={props.link}
        hasPassphrase={!!s.params.passphrase}
        session={s}
      />
      <SettingsSheet
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        inRoom
        session={s}
      />
      <VerifySheet peerId={verify} session={s} onClose={() => setVerify(null)} />
      <Sheet open={people} onClose={() => setPeople(false)} title="People" testid="people-sheet">
        <PeopleList
          members={members}
          onVerify={(id) => {
            setPeople(false);
            setVerify(id);
          }}
        />
      </Sheet>
      <ConnectionSheet
        open={connection}
        onClose={() => setConnection(false)}
        session={s}
        others={others}
        online={netOnline}
        summary={summary}
      />
      <RecordingSheet
        files={recordingFiles}
        onClose={() => {
          setRecordingFiles(null);
          setLeaveAfterRecording(null);
        }}
        onDownload={(f) => s.markRecordingDownloaded(f)}
        onSaved={(f) => s.markRecordingSaved(f)}
        onLeave={leaveAfterRecording ?? undefined}
      />
      <LeaveSheet
        open={!!confirmLeave}
        unfinished={unfinished}
        onStay={() => setConfirmLeave(null)}
        onLeave={() => {
          setConfirmLeave(null);
          confirmLeave?.();
        }}
      />
      <Toasts toasts={s.toasts} />
    </div>
  );
}

function PeopleList(props: { members: MemberView[]; onVerify: (id: string) => void }): JSX.Element {
  return (
    <ul class="people">
      {props.members.map((m) => (
        <li key={m.peerId} class="person" data-testid="person">
          <span class="avatar" style={{ "--hue": String(hueOf(m.peerId)) }} aria-hidden="true">
            {initials(m.nick)}
          </span>
          <span class="person-main">
            <span class="person-name">
              {m.nick}
              {m.self && <span class="muted"> (you)</span>}
            </span>
            <span class="person-meta">
              {m.self
                ? "This device"
                : m.blocked
                  ? "Verification failed · disconnected"
                  : m.link
                    ? `${LINK_LABEL[m.link] ?? m.link}${m.rtt !== null && m.link === "connected" ? ` · ${m.rtt} ms` : ""}${m.relayed ? " · via TURN" : ""}`
                    : "Reached through the mesh"}
            </span>
          </span>
          {!m.self && m.link === "connected" && (
            <button
              type="button"
              class={`btn btn-sm ${m.verified ? "btn-verified" : "btn-secondary"}`}
              onClick={() => props.onVerify(m.peerId)}
              data-testid="verify"
            >
              <Icon name={m.verified ? "check" : "shield"} size={16} />
              {m.verified ? "Verified" : "Verify"}
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}
