#!/usr/bin/env bun

// Records the mic in a small floating terminal that draws waves following the
// voice (any key stops, Escape or Ctrl+C cancels), transcribes it with OpenAI
// Whisper, then pastes the text into the focused window.
// Run from a terminal, records there and prints the text (and copies it) instead.
// With a file argument, only prints the transcription of that file.

import { $ } from "bun";
import fs from "fs";

const TMP_AUDIO = "/tmp/whisper_recording.wav";
// Created by `voice-type.ts --record` when Escape or Ctrl+C cancels.
const TMP_CANCELLED = "/tmp/whisper_cancelled";
// sops-decrypted shell secrets (nixos-config's modules/shared/secrets.nix).
// Read here because a global shortcut doesn't run through an interactive shell.
const SHELL_ENV = "/run/secrets/shell-env";
// 16 kHz mono 16-bit: 0.1 s (Whisper's minimum) is 3200 bytes, plus the header.
const MIN_AUDIO_BYTES = 44 + 3200;
const fromTerminal = process.stdin.isTTY;
// ffmpeg stops by itself after this.
const MAX_SECONDS = 120;

const OPENAI_API_KEY = process.env.OPENAI_API_KEY ?? readEnvFile(SHELL_ENV).OPENAI_API_KEY;

if (!OPENAI_API_KEY) {
  console.error(`Error: OPENAI_API_KEY is neither in the environment nor in ${SHELL_ENV}.`);
  process.exit(1);
}

function readEnvFile(path: string): Record<string, string> {
  if (!fs.existsSync(path)) return {};
  const vars: Record<string, string> = {};
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match) vars[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return vars;
}

/**
 * Sends audio file to OpenAI Whisper API and returns resulting text.
 */
async function transcribeAudio(filepath: string): Promise<string> {
  const form = new FormData();
  form.append("file", Bun.file(filepath), "audio.wav");
  form.append("model", "whisper-1");

  const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
    body: form,
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`OpenAI API error: ${response.status} - ${err}`);
  }

  const data = await response.json();
  return data.text;
}

/** Resolves to null when the recording was cancelled (Escape or Ctrl+C). */
async function listenAndTranscribe(): Promise<string | null> {
  fs.rmSync(TMP_AUDIO, { force: true });
  fs.rmSync(TMP_CANCELLED, { force: true });
  if (fromTerminal) {
    if ((await record()) === "cancelled") return null;
  } else {
    // niri floats windows of app-id "floating" (programs-config/niri/config.kdl).
    await $`wezterm --config initial_cols=60 --config initial_rows=14 --config font_size=15 start --always-new-process --class floating -- ${process.execPath} ${import.meta.path} --record`;
    if (fs.existsSync(TMP_CANCELLED)) return null;
  }

  if (!fs.existsSync(TMP_AUDIO) || fs.statSync(TMP_AUDIO).size < MIN_AUDIO_BYTES) {
    throw new Error("Nothing was recorded (recording too short or ffmpeg failed).");
  }
  return transcribeAudio(TMP_AUDIO);
}

/**
 * Records the mic into TMP_AUDIO with the speakers muted, drawing waves in this
 * terminal until a key stops it (Escape or Ctrl+C cancels) or 2 minutes pass.
 */
async function record(): Promise<"stopped" | "cancelled"> {
  const sink = "@DEFAULT_AUDIO_SINK@";
  const wasMuted = (await $`wpctl get-volume ${sink}`.nothrow().text()).includes("MUTED");
  await $`wpctl set-mute ${sink} 1`.nothrow().quiet();

  // Two outputs: the WAV for Whisper, and raw samples on stdout for the waves.
  const ffmpeg = Bun.spawn(
    ["ffmpeg", "-nostdin", "-loglevel", "error", "-y",
      "-f", "pulse", "-sample_rate", "16000", "-channels", "1", "-t", String(MAX_SECONDS), "-i", "default",
      "-acodec", "pcm_s16le", TMP_AUDIO,
      "-f", "s16le", "pipe:1"],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );

  const waves = new WaveScreen();
  readLevels(ffmpeg.stdout, (level) => (waves.target = level));
  waves.start();

  const outcome = await new Promise<"stopped" | "cancelled">((resolve) => {
    process.stdin.setRawMode(true);
    process.stdin.on("data", (key: Buffer) => {
      // A longer sequence starting with Escape is the terminal reporting
      // something (wezterm.lua sends the color scheme), not a key press.
      if (key[0] === 0x1b && key.length > 1) return;
      resolve(key[0] === 0x1b || key[0] === 0x03 ? "cancelled" : "stopped");
    });
    ffmpeg.exited.then(() => resolve("stopped"));
    // The floating window was closed.
    process.on("SIGHUP", () => resolve("cancelled"));
    process.on("SIGTERM", () => resolve("cancelled"));
  });

  // SIGINT, not SIGTERM: ffmpeg then finishes the WAV header.
  ffmpeg.kill("SIGINT");
  await ffmpeg.exited;
  if (!wasMuted) await $`wpctl set-mute ${sink} 0`.nothrow().quiet();

  await waves.stop(outcome === "cancelled" ? "Cancelled" : null);
  process.stdin.setRawMode(false);
  process.stdin.pause();

  const errors = await new Response(ffmpeg.stderr).text();
  if (errors.trim()) console.error(errors.trim());
  return outcome;
}

/** Calls onLevel with the loudness (0 to 1) of every ~30 ms of 16 kHz s16le audio. */
async function readLevels(stream: ReadableStream<Uint8Array>, onLevel: (level: number) => void) {
  const WINDOW = 512;
  let window: number[] = [];
  let odd: number | null = null;
  for await (const chunk of stream) {
    let i = 0;
    const bytes = odd === null ? chunk : Uint8Array.of(odd, ...chunk);
    for (; i + 1 < bytes.length; i += 2) {
      window.push(((bytes[i] | (bytes[i + 1] << 8)) << 16) >> 16);
      if (window.length === WINDOW) {
        const rms = Math.sqrt(window.reduce((sum, s) => sum + s * s, 0) / WINDOW) / 32768;
        // Speech sits around -52 to -17 dBFS: map that range to 0..1.
        const db = 20 * Math.log10(rms || 1e-9);
        onLevel(Math.min(1, Math.max(0, (db + 52) / 35)));
        window = [];
      }
    }
    odd = i < bytes.length ? bytes[i] : null;
  }
}

type RGB = [number, number, number];

/** Back to front. Mid-saturated so they show on light and dark themes alike. */
const WAVES: { color: RGB; cycles: number; speed: number; amp: number; breath: number }[] = [
  { color: [236, 64, 122], cycles: 1.3, speed: -1.7, amp: 0.55, breath: 0.5 },
  { color: [0, 172, 193], cycles: 2.9, speed: 3.3, amp: 0.65, breath: 1.7 },
  { color: [171, 71, 188], cycles: 2.2, speed: -2.6, amp: 0.85, breath: 1.1 },
  { color: [66, 133, 244], cycles: 1.6, speed: 2.1, amp: 1.0, breath: 0.8 },
];

/** Braille dot bits by [row][column] in a 2x4 cell. */
const DOTS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

/** Draws the waves in the alternate screen, following `target` (0 to 1). */
class WaveScreen {
  target = 0;
  private level = 0;
  private startedAt = 0;
  private timer: Timer | undefined;
  private size = "";

  start() {
    this.startedAt = performance.now();
    this.write("\x1b[?1049h\x1b[?25l");
    this.timer = setInterval(() => this.draw(), 1000 / 30);
  }

  /** Shows `message` for a moment when given, then restores the screen. */
  async stop(message: string | null) {
    clearInterval(this.timer);
    if (message) {
      const { cols, rows } = this.dims();
      this.write(`\x1b[2J\x1b[${Math.ceil(rows / 2)};${Math.max(1, Math.floor((cols - message.length) / 2) + 1)}H${message}`);
      await Bun.sleep(400);
    }
    this.write("\x1b[?25h\x1b[?1049l");
  }

  private dims() {
    return { cols: process.stdout.columns || 60, rows: process.stdout.rows || 14 };
  }

  private write(text: string) {
    // The terminal may be gone (window closed).
    try {
      process.stdout.write(text);
    } catch {}
  }

  private draw() {
    // Rises fast, falls slowly, like a VU meter.
    this.level += (this.target - this.level) * (this.target > this.level ? 0.5 : 0.12);
    const t = (performance.now() - this.startedAt) / 1000;
    const { cols, rows } = this.dims();
    let out = "\x1b[?2026h";
    if (`${cols}x${rows}` !== this.size) {
      this.size = `${cols}x${rows}`;
      out += "\x1b[2J";
    }

    const elapsed = Math.floor(t);
    const clock = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
    const dot = Math.floor(t * 2) % 2 ? "\x1b[38;2;120;40;40m●" : "\x1b[38;2;235;60;60m●";
    const clockColor = MAX_SECONDS - t < 15 ? "\x1b[38;2;245;160;40m" : "\x1b[39m";
    out += `\x1b[1;1H\x1b[K\x1b[1;${Math.floor((cols - clock.length - 2) / 2) + 1}H${dot} ${clockColor}${clock}\x1b[0m`;

    const waveRows = Math.max(1, rows - 3);
    const lines = this.waves(cols, waveRows, t);
    lines.forEach((line, i) => (out += `\x1b[${i + 2};1H${line}\x1b[0m\x1b[K`));

    const hint = "any key: stop · esc: cancel";
    out += `\x1b[${rows};1H\x1b[K\x1b[${rows};${Math.max(1, Math.floor((cols - hint.length) / 2) + 1)}H\x1b[2m${hint}\x1b[0m`;
    this.write(out + "\x1b[?2026l");
  }

  /** One string per terminal row, with truecolor escapes. */
  private waves(cols: number, rows: number, t: number): string[] {
    const width = cols * 2;
    const height = rows * 4;
    const bits = new Uint8Array(cols * rows);
    const owner = new Int8Array(cols * rows).fill(-1);
    const mid = (height - 1) / 2;
    // A faint ripple even in silence.
    const level = 0.06 + 0.94 * this.level;

    WAVES.forEach((wave, w) => {
      const breath = 0.72 + 0.28 * Math.sin(t * wave.breath + w * 1.9);
      let prev: number | null = null;
      for (let x = 0; x < width; x++) {
        const u = x / (width - 1);
        // Pinned at both ends, widest in the middle.
        const envelope = Math.sin(Math.PI * u) ** 1.75;
        const amp = mid * Math.min(1, level * 1.1) * wave.amp * breath * envelope;
        const y = Math.round(mid + amp * Math.sin(2 * Math.PI * wave.cycles * u + t * wave.speed));
        // Fills down/up to just short of the previous column's dot, so steep
        // parts have no gaps.
        let from = y;
        let to = y;
        if (prev !== null && y > prev + 1) from = prev + 1;
        if (prev !== null && y < prev - 1) to = prev - 1;
        for (let yy = from; yy <= to; yy++) {
          const cell = Math.floor(yy / 4) * cols + (x >> 1);
          bits[cell] |= DOTS[yy % 4][x & 1];
          owner[cell] = w;
        }
        prev = y;
      }
    });

    // Greyer when quiet, full colour when loud.
    const vivid = 0.35 + 0.65 * this.level;
    const colors = WAVES.map(({ color }) =>
      color.map((c) => Math.round(128 + (c - 128) * vivid)).join(";"),
    );
    const lines: string[] = [];
    for (let r = 0; r < rows; r++) {
      let line = "";
      let current = -1;
      for (let c = 0; c < cols; c++) {
        const cell = r * cols + c;
        if (!bits[cell]) {
          line += " ";
          continue;
        }
        if (owner[cell] !== current) {
          current = owner[cell];
          line += `\x1b[38;2;${colors[current]}m`;
        }
        line += String.fromCharCode(0x2800 + bits[cell]);
      }
      lines.push(line);
    }
    return lines;
  }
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
  // Run by listenAndTranscribe in the floating terminal.
  if ((await record()) === "cancelled") fs.writeFileSync(TMP_CANCELLED, "");
  process.exit(0);
}

if (process.argv.length > 2) {
  const filepath = process.argv[2];
  if (!fs.existsSync(filepath)) {
    console.error("File not found:", filepath);
    process.exit(1);
  }
  console.log("Transcribing audio file:", filepath);
  console.log(await transcribeAudio(filepath));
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
