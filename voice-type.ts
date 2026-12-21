#!/usr/bin/env bun

// Records the mic in a small floating terminal that draws waves following the
// voice (Enter stops, Escape or Ctrl+C cancels, `p` inserts a path picked in
// fzf, `s` a placeholder, space a typed line, or nothing when pressed again: a
// pause), transcribes it with OpenAI gpt-transcribe piece by piece while
// recording, then pastes the text into the focused window. `i` starts and ends
// an indication, said or typed about the text ("no, the other directory"): an
// LLM then applies them before the paste (voice-type/indications.ts). Closing
// the window or SIGTERM cancels too, and so do they and Ctrl+C while the last
// pieces are transcribed or the indications applied.
// Run from a terminal, records there and prints the text (and copies it) instead.
// With a file argument, only prints the transcription of that file.
// The prompt holds the vocabulary of the project (voice-type/vocabulary.ts): the
// directory of the focused tmux pane from the shortcut, else the working one.
// The parts are in voice-type/. voice-type.test.ts drives it in tmux, through
// overrides unset in normal use: VOICE_TYPE_TRANSCRIPTION_URL, VOICE_TYPE_CHAT_URL,
// VOICE_TYPE_AUDIO_INPUT (a WAV recorded instead of the mic),
// VOICE_TYPE_MAX_SECONDS and VOICE_TYPE_AUDIO_DIR (instead of /tmp/voice-type).

import { $ } from "bun";
import fs from "fs";
import path from "path";
import { AUDIO_DIR, dictate } from "./voice-type/dictation.ts";
import { focusedPaneDir } from "./voice-type/project.ts";
import { SHELL_ENV } from "./voice-type/secrets.ts";
import { OPENAI_API_KEY, transcribeAudio } from "./voice-type/transcription.ts";
import { transcriptionPrompt, vocabulary } from "./voice-type/vocabulary.ts";

/** What `voice-type.ts --record` leaves for the shortcut's run; no file when cancelled. */
type Outcome = { text: string } | { error: string };
const fromTerminal = process.stdin.isTTY;

if (!OPENAI_API_KEY) {
  console.error(`Error: OPENAI_API_KEY is neither in the environment nor in ${SHELL_ENV}.`);
  process.exit(1);
}

/** Resolves to null when the recording was cancelled (Escape or Ctrl+C). */
async function listenAndTranscribe(): Promise<string | null> {
  if (fromTerminal) return dictate(process.cwd());

  // Before the floating window opens: it takes the focus from the terminal.
  const projectDir = (await focusedPaneDir()) ?? process.env.HOME ?? "/";
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const outcomePath = path.join(AUDIO_DIR, `outcome-${process.pid}.json`);
  fs.rmSync(outcomePath, { force: true });
  // niri floats windows of app-id "floating" (programs-config/niri/config.kdl).
  // The recorder runs in the project directory, as from a terminal.
  await $`wezterm --config initial_cols=60 --config initial_rows=14 --config font_size=15 start --always-new-process --class floating --cwd ${projectDir} -- ${process.execPath} ${import.meta.path} --record ${outcomePath}`;
  // No file: cancelled, or the window was closed.
  if (!fs.existsSync(outcomePath)) return null;
  const outcome: Outcome = JSON.parse(fs.readFileSync(outcomePath, "utf8"));
  fs.rmSync(outcomePath);
  if ("error" in outcome) throw new Error(outcome.error);
  return outcome.text;
}

/**
 * Not with $: wl-copy forks a child that serves the clipboard and keeps the
 * output pipes open, so $ would wait until something else takes the clipboard.
 */
async function copy(text: string) {
  await Bun.spawn(["wl-copy", "--", text], { stdio: ["ignore", "ignore", "ignore"] }).exited;
}

/**
 * Pastes the text in one go with ctrl+shift+v, which also works in terminals.
 * Not in chunks: Wayland pastes are async, so the app could read the clipboard
 * after the next chunk replaced it.
 */
async function typeText(text: string) {
  // Linux key codes: 29 = left ctrl, 42 = left shift, 47 = v.
  const ctrlShiftV = ["29:1", "42:1", "47:1", "47:0", "42:0", "29:0"];

  await copy(text);
  await $`ydotool key ${ctrlShiftV}`.quiet();
  // wl-copy's clipboard server dies with this shortcut's systemd unit: give the
  // app (and Klipper) time to read the text first.
  await Bun.sleep(500);
}

if (process.argv[2] === "--record") {
  // Run by listenAndTranscribe in the floating terminal, which stays open
  // until the last piece is transcribed.
  let outcome: Outcome | null;
  try {
    const text = await dictate(process.cwd(), { floating: true });
    outcome = text === null ? null : { text };
  } catch (err) {
    outcome = { error: err instanceof Error ? err.message : String(err) };
  }
  if (outcome) fs.writeFileSync(process.argv[3], JSON.stringify(outcome));
  process.exit(0);
}

if (process.argv.length > 2) {
  const filepath = process.argv[2];
  if (!fs.existsSync(filepath)) {
    console.error("File not found:", filepath);
    process.exit(1);
  }
  console.log("Transcribing audio file:", filepath);
  console.log(await transcribeAudio(filepath, transcriptionPrompt(vocabulary(process.cwd()))));
  process.exit(0);
}

try {
  const text = await listenAndTranscribe();
  if (text === null) process.exit(0);
  console.log(text);
  if (fromTerminal) await copy(text);
  else await typeText(text);
  process.exit(0);
} catch (err) {
  console.error("Error:", err);
  await $`notify-send "Voice typing failed" ${String(err)}`.nothrow();
  process.exit(1);
}
