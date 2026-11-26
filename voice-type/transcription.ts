// Speech to text through OpenAI's transcription endpoint.

import fs from "fs";

// sops-decrypted shell secrets (nixos-config's modules/shared/secrets.nix).
// Read here because a global shortcut doesn't run through an interactive shell.
export const SHELL_ENV = "/run/secrets/shell-env";

// Tests point this at a fake server.
const TRANSCRIPTION_URL =
  process.env.VOICE_TYPE_TRANSCRIPTION_URL || "https://api.openai.com/v1/audio/transcriptions";

/** Undefined when it is neither in the environment nor in SHELL_ENV. */
export const OPENAI_API_KEY: string | undefined =
  process.env.OPENAI_API_KEY ?? readEnvFile(SHELL_ENV).OPENAI_API_KEY;

function readEnvFile(path: string): Record<string, string> {
  if (!fs.existsSync(path)) return {};
  const vars: Record<string, string> = {};
  for (const line of fs.readFileSync(path, "utf8").split("\n")) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match) vars[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return vars;
}

// The one place to change the model.
const MODEL = "gpt-4o-transcribe";

// Before the one retry of a failed request.
const RETRY_DELAY_MS = 500;

/**
 * Sends the audio file to OpenAI with `prompt` and returns the text. A failed
 * request is retried once; a second failure throws. Aborting `signal` stops
 * the request, and the retry, and throws.
 */
export async function transcribeAudio(filepath: string, prompt: string, signal?: AbortSignal): Promise<string> {
  try {
    return await sendOnce(filepath, prompt, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    await Bun.sleep(RETRY_DELAY_MS);
    return sendOnce(filepath, prompt, signal);
  }
}

async function sendOnce(filepath: string, prompt: string, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  form.append("file", Bun.file(filepath), "audio.wav");
  form.append("model", MODEL);
  form.append("prompt", prompt);

  const response = await fetch(TRANSCRIPTION_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
    body: form,
    signal,
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`OpenAI API error: ${response.status} - ${err}`);
  }

  const data = await response.json();
  return data.text;
}
