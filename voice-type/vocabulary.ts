// The words of the project being dictated about, for the transcription prompt.
// Every folder from the project directory up to $HOME can hold a .voice-vocab;
// ~/.config/voice-type/vocab (from nixos-config) applies everywhere.

import fs from "fs";
import path from "path";

const FILE_NAME = ".voice-vocab";
// Neutral about the language: a prompt that names one makes the model translate
// into it.
const INSTRUCTION =
  "Transcribe verbatim, in the language actually spoken: French, English, or both mixed in one sentence. Never translate.";

/**
 * The instruction, then the project's terms (from vocabulary()), then the text
 * said just before, if any, so the wording carries across the pieces.
 */
export function transcriptionPrompt(terms: string[], previousText = ""): string {
  let prompt = INSTRUCTION;
  if (terms.length) prompt += ` Vocabulary: ${terms.join(", ")}`;
  if (previousText) prompt += ` Preceding text: "${previousText}"`;
  return prompt;
}

/**
 * The terms of every .voice-vocab from `projectDir` up to $HOME included,
 * nearest first, then of the home layer; each term once, where it first comes.
 * Outside $HOME, the walk goes up to the root.
 */
export function vocabulary(projectDir: string): string[] {
  const home = realPath(process.env.HOME ?? "/");
  const files: string[] = [];
  for (let dir = realPath(projectDir); ; dir = path.dirname(dir)) {
    files.push(path.join(dir, FILE_NAME));
    if (dir === home || dir === path.dirname(dir)) break;
  }
  files.push(path.join(home, ".config", "voice-type", "vocab"));
  return [...new Set(files.flatMap(readTerms))];
}

/** Symlinks followed, so a linked $HOME still stops the walk. */
function realPath(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/**
 * One term per line; `#` at the start of a line or after a space starts a
 * comment (so `C#` stays a term). A missing file has none.
 */
function readTerms(file: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, "").trim())
    .filter(Boolean);
}
