// A dictation: the recording in pieces, each audio piece transcribed as soon as
// it ends, with the previous piece's text in its prompt, then the pieces joined.

import fs from "fs";
import path from "path";
import { CLOSED, catchClosing } from "./keys.ts";
import { joinPieces, type Piece } from "./pieces.ts";
import { record } from "./recording.ts";
import { transcribeAudio } from "./transcription.ts";
import { transcriptionPrompt, vocabulary } from "./vocabulary.ts";
import { showWhile } from "./waves.ts";

// The audio pieces, kept there when the transcription fails. Tests move it.
export const AUDIO_DIR = process.env.VOICE_TYPE_AUDIO_DIR || "/tmp/voice-type";

/**
 * Records and transcribes in this terminal, with the vocabulary of
 * `projectDir`, also the picker's root; `floating` when in the shortcut's
 * floating window. Resolves to null when cancelled: during the recording, or
 * by the window closing, SIGTERM or Ctrl+C while the last pieces are
 * transcribed; the requests still running are then aborted, nothing more is
 * sent and the audio pieces are deleted. Throws when nothing was recorded or
 * a piece failed twice; the audio pieces are then left in AUDIO_DIR, and
 * deleted otherwise.
 */
export async function dictate(projectDir: string, { floating = false } = {}): Promise<string | null> {
  const terms = vocabulary(projectDir);
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  // Per run, so the pieces a failed run left are not overwritten.
  const runStamp = new Date().toISOString().replace(/[:.]/g, "-");

  const texts = new Map<string, Promise<string>>();
  const abort = new AbortController();
  // The text said last, for the next piece's prompt: piece n waits for n-1.
  let previous = Promise.resolve("");
  const deletePieces = () => {
    for (const wavPath of texts.keys()) fs.rmSync(wavPath, { force: true });
  };
  /** Aborts what is still being sent, then deletes every audio piece. */
  const cancel = async () => {
    abort.abort();
    await Promise.allSettled(texts.values());
    deletePieces();
    return null;
  };

  const recorded = await record(
    { projectDir, floating },
    (n) => path.join(AUDIO_DIR, `${runStamp}-${n}.wav`),
    (wavPath) => {
      const before = previous;
      const text = before.then((said) => transcribeAudio(wavPath, transcriptionPrompt(terms, said), abort.signal));
      previous = Promise.all([before, text]).then(([said, next]) => next.trim() || said);
      // Awaited once the recording ends; until then a failure must not crash the process.
      text.catch(() => {});
      previous.catch(() => {});
      texts.set(wavPath, text);
    },
    // At once: a piece answered meanwhile would send the next.
    () => abort.abort(),
  );
  if (recorded === "cancelled") return cancel();
  if (!recorded.length) throw new Error("Nothing was recorded (recording too short or ffmpeg failed).");

  // The recording caught them until it ended; no signal is handled in between,
  // as nothing but promise callbacks ran since.
  const closing = catchClosing();
  let pieces: Piece[] | typeof CLOSED;
  try {
    const transcribed = Promise.all(
      recorded.map(async (piece) => ("audio" in piece ? { said: await texts.get(piece.audio)! } : piece)),
    );
    pieces = await showWhile("Transcribing…", Promise.race([transcribed, closing.closed]));
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : err} (audio kept in ${AUDIO_DIR}/)`);
  } finally {
    closing.stop();
  }
  if (pieces === CLOSED) return cancel();
  deletePieces();
  return joinPieces(pieces, terms);
}
