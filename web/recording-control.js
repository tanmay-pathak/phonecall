import { duration, recordingText } from "./call-text.js";
import { h, setText } from "./dom.js";

/** Whether a live call is being recorded. @param {import("./call-controls.js").CallContext} ctx @returns {import("./call-controls.js").Part} */
export function recordingNow({ state }) {
  const el = h("p", { className: "recording-now", role: "status" });
  function update() {
    const on = state.call?.recording.state === "on";
    el.hidden = !state.call || state.over;
    el.dataset.on = String(on);
    setText(el, on ? "Recording this call" : "Not recording");
  }
  return { el, update };
}

/** Plays back a finished call. @param {import("./call-controls.js").CallContext} ctx @returns {import("./call-controls.js").Part} */
export function recordingControl({ state, keepRecording, deleteRecording, playbackFailed }) {
  const note = h("p", { className: "recording-note" });
  const problem = h("p", { className: "problem", role: "alert" });
  const audio = h("audio", { preload: "metadata", hidden: true });
  const play = h("button", { type: "button", className: "recording-play", on: { click: press } }, "Play");
  const seek = h("input", { type: "range", min: "0", step: "1", value: "0", "aria-label": "Position in the recording", on: { input: () => moveTo(Number(seek.value)) } });
  const time = h("p", { className: "recording-time" });
  const download = h("a", { className: "button" }, "Download");
  const keep = h("button", { type: "button", on: { click: keepIt } }, "Keep");
  const remove = h("button", { type: "button", className: "recording-delete", on: { click: ask } }, "Delete");
  const controls = h("div", { className: "recording-controls" }, audio, h("div", { className: "recording-row" }, play, seek, time), h("div", { className: "recording-buttons" }, download, keep, remove));

  const notDeleted = h("p", { className: "problem", role: "alert" });
  const confirm = h("button", { type: "button", className: "danger", on: { click: deleteIt } }, "Delete");
  const cancel = h("button", { type: "button", className: "secondary", on: { click: () => dialog.close() } }, "Cancel");
  const dialog = h(
    "dialog",
    { "aria-labelledby": "delete-title", "aria-describedby": "delete-text" },
    h("h2", { id: "delete-title" }, "Delete this recording?"),
    h("p", { id: "delete-text" }, "You can't play it again after that. The transcript and the report stay."),
    notDeleted,
    h("div", { className: "dialog-buttons" }, cancel, confirm),
  );
  const el = h("section", { className: "playback", "aria-label": "Recording", hidden: true }, h("h2", {}, "Recording"), controls, problem, note, dialog);

  let failed = false;
  // Where to go once the browser knows the file. An iPhone loads nothing before the first tap.
  let position = 0;

  for (const type of ["play", "pause", "ended", "timeupdate"]) audio.addEventListener(type, show);
  audio.addEventListener("loadedmetadata", () => {
    if (position) audio.currentTime = position;
  });
  audio.addEventListener("error", () => {
    if (!audio.hasAttribute("src")) return;
    failed = true;
    show();
    void playbackFailed();
  });

  const seconds = () => (state.call?.recording.state === "saved" ? state.call.recording.seconds : 0);

  function press() {
    if (!failed && !audio.paused) return audio.pause();
    if (failed) {
      failed = false;
      audio.load();
    }
    // Safari only allows this straight from a tap, so nothing may be awaited before it.
    audio.play().catch((err) => {
      if (err.name === "AbortError") return;
      failed = true;
      show();
    });
    show();
  }

  /** @param {number} to */
  function moveTo(to) {
    position = to;
    if (audio.readyState) audio.currentTime = to;
    show();
  }

  async function keepIt() {
    keep.disabled = true;
    setText(problem, "");
    try {
      await keepRecording();
    } catch (err) {
      setText(problem, `Couldn't keep it: ${/** @type {Error} */ (err).message}`);
    }
    keep.disabled = false;
  }

  function ask() {
    setText(notDeleted, "");
    dialog.showModal();
  }

  async function deleteIt() {
    confirm.disabled = true;
    try {
      await deleteRecording();
      dialog.close();
    } catch (err) {
      setText(notDeleted, `Couldn't delete it: ${/** @type {Error} */ (err).message}`);
    }
    confirm.disabled = false;
  }

  function show() {
    if (audio.readyState && !failed) position = audio.currentTime;
    const total = seconds() * 1000;
    setText(play, failed ? "Try again" : audio.paused ? "Play" : "Pause");
    seek.value = String(position);
    const text = `${duration(position * 1000)} / ${duration(total)}`;
    seek.setAttribute("aria-valuetext", text);
    setText(time, text);
    if (failed) setText(problem, "The recording can't be played. The connection may have dropped, or it was deleted.");
    else if (!audio.paused) setText(problem, "");
  }

  function update() {
    const { call } = state;
    const recording = call?.recording;
    el.hidden = !state.over || !recording || recording.state === "off" || recording.state === "on";
    if (!call || !recording || el.hidden) return;
    const saved = recording.state === "saved";
    controls.hidden = !saved;
    setText(note, recordingText(recording, call.answeredAt !== null));
    if (saved && !audio.hasAttribute("src")) {
      const url = `/app/calls/${call.id}/recording`;
      seek.max = String(Math.max(1, Math.floor(recording.seconds)));
      Object.assign(download, { href: url, download: `phonecall-${call.id}.wav` });
      audio.src = url;
    } else if (!saved && audio.hasAttribute("src")) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      failed = false;
      setText(problem, "");
    }
    keep.hidden = saved && recording.deleteAt === null;
    show();
  }
  return { el, update };
}
