// Records the mic in pieces while the waves follow the voice: Enter stops,
// Escape or Ctrl+C cancels, an insertion key (INSERTIONS: p a path, s the
// placeholder, space a typed line) pauses the mic, adds its piece and resumes
// into a new audio piece. INDICATION_KEY starts an indication, something said
// about the text rather than in it, and ends it: the pieces in between, spoken
// or inserted, are marked. Other keys are ignored.

import { $ } from "bun";
import fs from "fs";
import { bluetoothAddress, playingPlayers, resumeMedia } from "./headset.ts";
import { CLOSED, CTRL_C, ENTER, ESCAPE, type Key, Keys } from "./keys.ts";
import { PLACEHOLDER } from "./pieces.ts";
import { pickPath } from "./picker.ts";
import { typeLine } from "./typing.ts";
import { WaveScreen } from "./waves.ts";

// Talk time, summed over the audio pieces; reaching it finishes like Enter.
// Tests lower it.
const MAX_SECONDS = Number(process.env.VOICE_TYPE_MAX_SECONDS) || 120;
// Tests record this audio file, read in real time, instead of the mic. It must
// be mono 16-bit at SAMPLE_RATE, like the mic's recording.
const AUDIO_INPUT = process.env.VOICE_TYPE_AUDIO_INPUT || undefined;
// The recording is mono 16-bit at this rate, in Hz.
const SAMPLE_RATE = 16000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
// 0.1 s: shorter pieces are too short to transcribe, and are dropped.
const MIN_PIECE_BYTES = BYTES_PER_SECOND / 10;

/** Where the recording runs: the project dictated about, and whether in the floating window. */
export type Place = { projectDir: string; floating: boolean };

/**
 * What an insertion key adds while the mic is paused: the text, null for
 * nothing, or CLOSED to cancel the whole recording (also for Ctrl+C).
 */
export type Inserted = string | null | typeof CLOSED;

/**
 * An insertion key's action. It may read `keys` and draw on `waves` while the
 * mic is paused, and gets the recording's `place`.
 */
type Insertion = (keys: Keys, waves: WaveScreen, place: Place) => Promise<Inserted>;

const INSERTIONS: Record<string, Insertion> = {
  p: pickPath,
  s: async () => PLACEHOLDER,
  " ": typeLine,
};

const INDICATION_KEY = "i";

/** A piece of the recording: an audio file, or what a key inserted; `indication` when about the text. */
export type RecordedPiece = ({ audio: string } | { inserted: string }) & { indication: boolean };

/**
 * Records the mic with the speakers muted (with a Bluetooth headset's mic, the
 * media WirePlumber pauses is resumed after: headset.ts), drawing waves in this
 * terminal, until Enter or the talk-time limit; "cancelled" on Escape, Ctrl+C, the window
 * closing, SIGTERM or SIGINT, in `place`. Audio piece n goes to `piecePath(n)`;
 * `onAudio` gets each one as soon as it ends, and the caller then owns it,
 * cancelled or not. Pieces too short to send are not written. `onCancel` is
 * called as soon as the recording is cancelled, before the screen is given back.
 */
export async function record(
  place: Place,
  piecePath: (n: number) => string,
  onAudio: (wavPath: string) => void,
  onCancel: () => void,
): Promise<RecordedPiece[] | "cancelled"> {
  // Muted so the mic doesn't pick up the speakers; nothing to do for a file.
  const sink = "@DEFAULT_AUDIO_SINK@";
  // Nor for the output of the headset whose mic is recorded: the mic doesn't hear
  // it, and opening the mic replaces that sink, so the unmute would miss it.
  const [headset, outputAddress, players] = AUDIO_INPUT
    ? [null, null, []]
    : await Promise.all([bluetoothAddress("source"), bluetoothAddress("sink"), playingPlayers()]);
  const muteSpeakers = !AUDIO_INPUT && (!headset || headset !== outputAddress);
  const wasMuted = muteSpeakers && (await $`wpctl get-volume ${sink}`.nothrow().text()).includes("MUTED");
  if (muteSpeakers) await $`wpctl set-mute ${sink} 1`.nothrow().quiet();

  const mic = new Mic(MAX_SECONDS * BYTES_PER_SECOND, (level) => (waves.target = level));
  const waves = new WaveScreen(MAX_SECONDS, () => mic.talkSeconds, await micName());
  waves.start();
  const keys = new Keys();
  // The limit, or the input ending, finishes like Enter.
  const ended = mic.ended.then(() => ENTER);
  const pieces: RecordedPiece[] = [];
  let cancelled = false;
  let indication = false;

  try {
    for (let n = 1; ; n++) {
      mic.resume();
      let key: Key;
      let insertion: Insertion | undefined;
      do {
        key = await Promise.race([keys.next(), ended]);
        insertion = typeof key === "string" && Object.hasOwn(INSERTIONS, key) ? INSERTIONS[key] : undefined;
      } while (!insertion && key !== INDICATION_KEY && key !== ENTER && !cancels(key));
      const audio = mic.pause();
      // The mic is paused: the waves calm down instead of freezing.
      waves.target = 0;

      if (cancels(key)) {
        cancelled = true;
        break;
      }
      if (audio.length >= MIN_PIECE_BYTES) {
        const wavPath = piecePath(n);
        writeWav(wavPath, audio);
        pieces.push({ audio: wavPath, indication });
        onAudio(wavPath);
      }
      if (key === INDICATION_KEY) {
        indication = !indication;
        waves.indication = indication;
        continue;
      }
      if (!insertion) break;

      const inserted = await insertion(keys, waves, place);
      if (inserted === CLOSED) {
        cancelled = true;
        break;
      }
      if (inserted) pieces.push({ inserted, indication });
      if (mic.hasEnded) break;
    }
  } finally {
    if (cancelled) onCancel();
    // Also when something threw: the terminal and the speakers are given back.
    const errors = await mic.stop();
    if (muteSpeakers && !wasMuted) await $`wpctl set-mute ${sink} 0`.nothrow().quiet();
    if (headset) await resumeMedia(headset, players);
    await waves.stop(cancelled ? "Cancelled" : null);
    keys.close();
    if (errors) console.error(errors);
  }

  return cancelled ? "cancelled" : pieces;
}

/**
 * The name of the mic recorded (the default source), from `mic-switch` of the
 * NixOS config; null for a file, or when it can't tell.
 */
async function micName(): Promise<string | null> {
  if (AUDIO_INPUT) return null;
  return (await $`mic-switch --current`.nothrow().quiet().text()).trim() || null;
}

function cancels(key: Key): boolean {
  return key === ESCAPE || key === CTRL_C || key === CLOSED;
}

/**
 * The mic's samples, through one ffmpeg for the whole recording, kept only
 * between resume() and pause(): while paused they are dropped, so each piece
 * starts and ends right on the keys, and only talk time counts toward
 * `limitBytes`. `ended` resolves once that many bytes are kept, or the input
 * ends.
 */
class Mic {
  readonly ended: Promise<void>;
  hasEnded = false;
  private kept: Uint8Array[] = [];
  private keptBytes = 0;
  private talking = false;
  private ffmpeg = spawnFfmpeg();

  constructor(private limitBytes: number, onLevel: (level: number) => void) {
    const meter = levelMeter(onLevel);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.ended = promise;
    const end = () => {
      this.hasEnded = true;
      this.talking = false;
      resolve();
    };
    (async () => {
      // Read to the end even once ended, so ffmpeg never writes to a closed pipe.
      for await (const samples of evenChunks(this.ffmpeg.stdout)) {
        if (!this.talking) continue;
        meter(samples);
        const take = Math.min(samples.length, this.limitBytes - this.keptBytes);
        this.kept.push(samples.subarray(0, take));
        this.keptBytes += take;
        if (this.keptBytes >= this.limitBytes) end();
      }
    })()
      // A broken stream ends the recording like the input ending.
      .catch(() => {})
      .finally(end);
  }

  /** The audio kept so far, all pieces together. */
  get talkSeconds(): number {
    return this.keptBytes / BYTES_PER_SECOND;
  }

  resume() {
    this.talking = !this.hasEnded;
  }

  /** The samples kept since resume(). */
  pause(): Uint8Array {
    this.talking = false;
    const audio = Buffer.concat(this.kept);
    this.kept = [];
    return audio;
  }

  /** Closes the mic; what ffmpeg reported on stderr. */
  async stop(): Promise<string> {
    this.ffmpeg.kill("SIGINT");
    await this.ffmpeg.exited;
    return (await new Response(this.ffmpeg.stderr).text()).trim();
  }
}

/** ffmpeg writing the mic (or AUDIO_INPUT) to stdout as mono s16le at SAMPLE_RATE. */
function spawnFfmpeg() {
  // Small packets read in real time from the start, as from the mic.
  const source = AUDIO_INPUT
    ? ["-re", "-readrate_initial_burst", "0.01", "-max_size", "640"]
    : ["-f", "pulse", "-sample_rate", String(SAMPLE_RATE), "-channels", "1"];
  return Bun.spawn(
    ["ffmpeg", "-nostdin", "-loglevel", "error", ...source, "-i", AUDIO_INPUT ?? "default",
      "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", "1", "pipe:1"],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
}

/** The stream's bytes in chunks of whole 16-bit samples. */
async function* evenChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  let odd: number | null = null;
  for await (const chunk of stream) {
    const bytes = odd === null ? chunk : Uint8Array.of(odd, ...chunk);
    const even = bytes.length & ~1;
    odd = even < bytes.length ? bytes[even] : null;
    if (even) yield bytes.subarray(0, even);
  }
}

/** A mono 16-bit WAV at SAMPLE_RATE of `pcm`. */
function writeWav(path: string, pcm: Uint8Array) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(BYTES_PER_SECOND, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(path, Buffer.concat([header, pcm]));
}

/** Calls onLevel with the loudness (0 to 1) of every ~30 ms of the s16le samples it is fed. */
function levelMeter(onLevel: (level: number) => void): (samples: Uint8Array) => void {
  const WINDOW = 512;
  let window: number[] = [];
  return (samples) => {
    for (let i = 0; i + 1 < samples.length; i += 2) {
      window.push(((samples[i] | (samples[i + 1] << 8)) << 16) >> 16);
      if (window.length === WINDOW) {
        const rms = Math.sqrt(window.reduce((sum, s) => sum + s * s, 0) / WINDOW) / 32768;
        // Speech sits around -52 to -17 dBFS: map that range to 0..1.
        const db = 20 * Math.log10(rms || 1e-9);
        onLevel(Math.min(1, Math.max(0, (db + 52) / 35)));
        window = [];
      }
    }
  };
}
