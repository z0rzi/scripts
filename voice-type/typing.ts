// The typed-text insertion under space: a line typed on the recording screen's
// bottom row while the mic is paused.

import { CLOSED, CTRL_C, ENTER, ESCAPE, type Keys } from "./keys.ts";
import type { Inserted } from "./recording.ts";
import type { WaveScreen } from "./waves.ts";

const BACKSPACES = ["\x7f", "\b"];

/**
 * A line typed on the bottom row: printable characters append, Backspace
 * deletes the last one, Enter gives the text (null when empty), Escape drops
 * it. Space on an empty line gives null too, so that pressing it twice pauses
 * the recording and resumes it. Ctrl+C and the window closing cancel the whole
 * recording, as they do while recording. Other control characters are ignored.
 */
export async function typeLine(keys: Keys, waves: WaveScreen): Promise<Inserted> {
  let text = "";
  waves.typedLine = text;
  try {
    for (;;) {
      const key = await keys.next();
      if (key === CLOSED || key === CTRL_C) return CLOSED;
      if (key === ENTER) return text || null;
      if (key === " " && !text) return null;
      if (key === ESCAPE) return null;
      if (BACKSPACES.includes(key)) text = Array.from(text).slice(0, -1).join("");
      else if (!/\p{Cc}/u.test(key)) text += key;
      waves.typedLine = text;
    }
  } finally {
    waves.typedLine = null;
  }
}
