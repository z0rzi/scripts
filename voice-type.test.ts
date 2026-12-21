// End-to-end tests of voice-type: the script runs in terminal mode in a pane of
// a tmux server of its own, records a generated WAV (read in real time) instead
// of the mic, and sends it to a fake OpenAI server in this process that records
// each request and answers canned text or an error; the same server stands in for
// OpenRouter, which applies the indications. Keys are sent to the pane
// and the pane is read back.
//
// wl-copy and notify-send are replaced by fakes on PATH, so the tests leave the
// clipboard and the notifications alone. HOME is a temporary directory holding
// the home vocabulary layer and a fake project tree, made anew for each test.
//
//   bun test

import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Each test records for real time.
setDefaultTimeout(20_000);

const script = join(import.meta.dir, "voice-type.ts");
const dir = mkdtempSync(join(tmpdir(), "voice-type-test-"));
const bin = join(dir, "bin");
const fixture = join(dir, "speech.wav");
const copied = join(dir, "copied");
const notified = join(dir, "notified");
const home = join(dir, "home");
// A project under a client folder, as in ~/Work.
const client = join(home, "clients", "edf");
const project = join(client, "acdc");
const subfolder = join(project, "front");
const homeLayer = join(home, ".config", "voice-type", "vocab");
const INSTRUCTION =
  "Transcribe verbatim, in the language actually spoken: French, English, or both mixed in one sentence. Never translate.";
// A tmux server per test: a killed server takes a moment to go away.
let tmuxServers = 0;
let tmux: string[] = [];

// 16 kHz mono 16-bit, as recorded from the mic.
const BYTES_PER_SECOND = 16000 * 2;
const FIXTURE_SECONDS = 8;

type Received = { model: string; prompt: string; audioBytes: number; authorization: string | null };
let received: Received[] = [];
type Reply = { text: string } | { status: number };
/** One per request, in order; the last one answers every request after it. */
let replies: Reply[] = [{ text: "" }];
type Message = { role: string; content: string };
/** What the AI round sent to the fake OpenRouter, and what it answers: one per request, as `replies`. */
let chats: { model: string; messages: Message[]; authorization: string | null }[] = [];
let chatReplies: Reply[] = [{ text: "" }];
/** How long the fake server takes to answer, once it has received a request. */
let replyDelayMs = 0;
// The script's audio pieces go here instead of /tmp/voice-type/.
const audioDir = join(dir, "audio");
let server: ReturnType<typeof Bun.serve>;

/** A tone that swells and fades, so the waves have something to follow. */
function writeFixture(path: string, seconds: number) {
  const samples = 16000 * seconds;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(BYTES_PER_SECOND, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    const t = i / 16000;
    const swell = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.7 * t);
    wav.writeInt16LE(Math.round(12000 * swell * Math.sin(2 * Math.PI * 220 * t)), 44 + i * 2);
  }
  writeFileSync(path, wav);
}

function writeVocab(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A stand-in on PATH that appends its arguments to `log`. */
function fakeCommand(name: string, log: string) {
  const path = join(bin, name);
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`);
  chmodSync(path, 0o755);
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}; the pane shows:\n${capture()}`);
}

function capture(): string {
  return Bun.spawnSync([...tmux, "capture-pane", "-p", "-t", "voice"]).stdout.toString();
}

function sendKeys(...keys: string[]) {
  Bun.spawnSync([...tmux, "send-keys", "-t", "voice", ...keys]);
}

/** What every run gets: the fake server, and the fakes first on PATH. */
function fakeWorld() {
  return {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    OPENAI_API_KEY: "test-key",
    VOICE_TYPE_TRANSCRIPTION_URL: `http://127.0.0.1:${server.port}/v1/audio/transcriptions`,
    OPENROUTER_API_KEY: "test-chat-key",
    VOICE_TYPE_CHAT_URL: `http://127.0.0.1:${server.port}/v1/chat/completions`,
    VOICE_TYPE_AUDIO_DIR: audioDir,
    // The picker's look, whatever the user's fzf options.
    FZF_DEFAULT_OPTS: "--layout=reverse",
    FZF_DEFAULT_OPTS_FILE: "",
  };
}

/**
 * Starts the script in a 60x14 pane (the size of the floating window), in
 * `cwd`, and waits for the recording screen. The pane prints `[exit N]` once
 * it is done.
 */
async function startRecording(env: Record<string, string> = {}, cwd = home) {
  const { PATH, ...vars } = { ...fakeWorld(), VOICE_TYPE_AUDIO_INPUT: fixture, ...env };
  tmux = ["tmux", "-L", `voice-type-test-${process.pid}-${++tmuxServers}`, "-f", "/dev/null"];
  const command = `${process.execPath} ${script}; echo "[exit $?]"; sleep 600`;
  const tmuxRun = Bun.spawnSync(
    [...tmux, "new-session", "-d", "-s", "voice", "-x", "60", "-y", "14", "-c", cwd,
      ...Object.entries(vars).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      "sh", "-c", command],
    // tmux gives a new session the PATH of the client, not the one of -e.
    { env: { ...process.env, PATH } },
  );
  if (tmuxRun.exitCode !== 0) throw new Error(`tmux new-session failed: ${tmuxRun.stderr}`);
  await until(() => capture().includes("esc cancel"), "the recording screen");
}

/** The WAV files the script left in its audio directory. */
function audioPieces(): string[] {
  return existsSync(audioDir) ? readdirSync(audioDir).filter((f) => f.endsWith(".wav")) : [];
}

/** The pane's text once the script has exited, `[exit N]` included. */
async function paneAfterExit(): Promise<string> {
  await until(() => capture().includes("[exit "), "the script to exit", 15_000);
  return capture();
}

/** The script's process: the one child of the pane's shell. */
function scriptPid(): number {
  const shell = Bun.spawnSync([...tmux, "display-message", "-p", "-t", "voice", "#{pane_pid}"]).stdout.toString().trim();
  return Number(Bun.spawnSync(["pgrep", "-P", shell]).stdout.toString().trim());
}

/** Dictates a second from a terminal in `cwd`; the prompt the server received. */
async function promptOfDictationIn(cwd: string): Promise<string> {
  replies = [{ text: "Salut." }];
  await startRecording({}, cwd);
  await Bun.sleep(1000);
  sendKeys("Enter");
  await paneAfterExit();
  expect(received).toHaveLength(1);
  return received[0].prompt;
}

beforeAll(() => {
  mkdirSync(bin);
  fakeCommand("wl-copy", copied);
  fakeCommand("notify-send", notified);
  writeFixture(fixture, FIXTURE_SECONDS);
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (new URL(req.url).pathname === "/v1/chat/completions") {
        chats.push({ ...(await req.json()), authorization: req.headers.get("authorization") });
        const reply = chatReplies.length > 1 ? chatReplies.shift()! : chatReplies[0];
        await Bun.sleep(replyDelayMs);
        if ("status" in reply) return new Response("fake failure", { status: reply.status });
        return Response.json({ choices: [{ message: { content: reply.text }, finish_reason: "stop" }] });
      }
      const form = await req.formData();
      const file = form.get("file") as File;
      received.push({
        model: String(form.get("model")),
        prompt: String(form.get("prompt")),
        audioBytes: file.size,
        authorization: req.headers.get("authorization"),
      });
      const reply = replies.length > 1 ? replies.shift()! : replies[0];
      await Bun.sleep(replyDelayMs);
      if ("status" in reply) return new Response("fake failure", { status: reply.status });
      return Response.json({ text: reply.text });
    },
  });
});

beforeEach(() => {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(subfolder, { recursive: true });
});

afterEach(() => {
  if (tmux.length) Bun.spawnSync([...tmux, "kill-server"]);
  received = [];
  chats = [];
  replyDelayMs = 0;
  rmSync(copied, { force: true });
  rmSync(notified, { force: true });
  rmSync(audioDir, { recursive: true, force: true });
});

afterAll(() => {
  server?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("Enter stops the recording and the transcription is printed and copied", async () => {
  replies = [{ text: "Bonjour tout le monde." }];
  await startRecording();
  await Bun.sleep(1000);

  sendKeys("Enter");

  const pane = await paneAfterExit();
  expect(pane).toContain("Bonjour tout le monde.");
  expect(pane).toContain("[exit 0]");
  expect(readFileSync(copied, "utf8")).toBe("-- Bonjour tout le monde.\n");
});

test("the transcription request carries the model and the recorded audio", async () => {
  replies = [{ text: "Salut." }];
  await startRecording();
  await Bun.sleep(1000);

  sendKeys("Enter");
  await paneAfterExit();

  expect(received).toHaveLength(1);
  expect(received[0].model).toBe("gpt-transcribe");
  expect(received[0].authorization).toBe("Bearer test-key");
  // About a second of audio, give or take ffmpeg's start-up and its initial
  // read-ahead; far less than the whole fixture.
  const seconds = received[0].audioBytes / BYTES_PER_SECOND;
  expect(seconds).toBeGreaterThan(0.5);
  expect(seconds).toBeLessThan(3);
});

test("Esc cancels the recording: nothing is printed or sent", async () => {
  replies = [{ text: "Ne doit pas apparaître." }];
  await startRecording();
  await Bun.sleep(500);

  sendKeys("Escape");

  const pane = await paneAfterExit();
  expect(pane.trim()).toBe("[exit 0]");
  expect(received).toHaveLength(0);
  expect(existsSync(copied)).toBe(false);
});

test("Ctrl+C cancels the recording: nothing is printed or sent", async () => {
  replies = [{ text: "Ne doit pas apparaître." }];
  await startRecording();
  await Bun.sleep(500);

  sendKeys("C-c");

  const pane = await paneAfterExit();
  expect(pane.trim()).toBe("[exit 0]");
  expect(received).toHaveLength(0);
});

test("the recording stops by itself at the time limit", async () => {
  replies = [{ text: "Fin du temps." }];
  await startRecording({ VOICE_TYPE_MAX_SECONDS: "2" });

  const pane = await paneAfterExit();

  expect(pane).toContain("Fin du temps.");
  expect(received).toHaveLength(1);
  // Exactly the limit: ffmpeg's -t cuts the input there.
  expect(received[0].audioBytes / BYTES_PER_SECOND).toBeCloseTo(2, 1);
});

test("a failed transcription prints the error and notifies", async () => {
  replies = [{ status: 500 }];
  await startRecording();
  await Bun.sleep(1000);

  sendKeys("Enter");

  const pane = await paneAfterExit();
  expect(pane).toContain("OpenAI API error: 500");
  expect(pane).toContain("[exit 1]");
  expect(readFileSync(notified, "utf8")).toStartWith("Voice typing failed");
  expect(existsSync(copied)).toBe(false);
});

test("file mode prints the transcription of the file", async () => {
  replies = [{ text: "Texte du fichier." }];

  // Not spawnSync: the fake server answers from this process.
  const run = Bun.spawn([process.execPath, script, fixture], {
    stdout: "pipe",
    env: { ...process.env, ...fakeWorld() },
  });

  expect(await new Response(run.stdout).text()).toBe(`Transcribing audio file: ${fixture}\nTexte du fichier.\n`);
  expect(await run.exited).toBe(0);
  expect(received).toHaveLength(1);
  expect(received[0].model).toBe("gpt-transcribe");
  expect(received[0].audioBytes).toBe(44 + FIXTURE_SECONDS * BYTES_PER_SECOND);
});

test("the prompt lists the vocabulary from the project up to HOME, then the home layer, nearest first and without duplicates", async () => {
  writeVocab(join(project, ".voice-vocab"), "courbo\ncourbothèque\n");
  writeVocab(join(client, ".voice-vocab"), "EDF\ncourbo\nRTE\n");
  writeVocab(join(home, ".voice-vocab"), "worktree\nEDF\n");
  writeVocab(homeLayer, "Claude\ntmux\nworktree\n");
  expect(await promptOfDictationIn(project)).toBe(
    `${INSTRUCTION} Vocabulary: courbo, courbothèque, EDF, RTE, worktree, Claude, tmux`,
  );
});

test("comments, blank lines and missing files do not reach the prompt", async () => {
  // No .voice-vocab in the client folder nor in HOME.
  writeVocab(join(project, ".voice-vocab"), "# ACDC words\n\ncourbo   # a curve\n  \n   # indented comment\nC#\n\n");
  writeVocab(homeLayer, "#tools\nClaude\n");
  expect(await promptOfDictationIn(project)).toBe(`${INSTRUCTION} Vocabulary: courbo, C#, Claude`);
});

test("with no vocabulary file at all, the prompt is the instruction alone", async () => {
  expect(await promptOfDictationIn(project)).toBe(INSTRUCTION);
});

test("from a terminal, the project is the working directory: a subfolder's vocabulary comes first", async () => {
  writeVocab(join(subfolder, ".voice-vocab"), "Vue\n");
  writeVocab(join(project, ".voice-vocab"), "courbo\nVue\n");
  expect(await promptOfDictationIn(subfolder)).toBe(`${INSTRUCTION} Vocabulary: Vue, courbo`);
});

test("file mode uses the vocabulary of the working directory", async () => {
  writeVocab(join(project, ".voice-vocab"), "courbo\n");
  writeVocab(homeLayer, "Claude\n");
  replies = [{ text: "Texte du fichier." }];

  const run = Bun.spawn([process.execPath, script, fixture], {
    cwd: project,
    stdout: "pipe",
    env: { ...process.env, ...fakeWorld() },
  });

  expect(await run.exited).toBe(0);
  expect(received).toHaveLength(1);
  expect(received[0].prompt).toBe(`${INSTRUCTION} Vocabulary: courbo, Claude`);
});

test("another letter neither stops the recording nor inserts anything", async () => {
  replies = [{ text: "Bonjour." }];
  await startRecording();
  await Bun.sleep(500);

  sendKeys("x");
  await Bun.sleep(1000);
  expect(capture()).toContain("esc cancel");
  expect(capture()).not.toContain("[exit ");
  sendKeys("Enter");

  const pane = await paneAfterExit();
  expect(pane.trim()).toBe("Bonjour.\n[exit 0]");
  expect(received).toHaveLength(1);
});

/**
 * Dictates the pieces of `keys`: a second of audio for each `talk`, the key
 * pressed for anything else; then Enter. The pane once the script has exited.
 */
async function dictate(...keys: string[]): Promise<string> {
  await startRecording();
  for (const key of keys) {
    if (key === "talk") await Bun.sleep(1000);
    else sendKeys(key);
  }
  sendKeys("Enter");
  return paneAfterExit();
}

test("s inserts the placeholder mid-sentence, without the period before nor the capital after", async () => {
  replies = [{ text: "Regarde le fichier." }, { text: "Et dis-moi." }];
  const pane = await dictate("talk", "s", "talk");
  expect(pane).toContain("Regarde le fichier PLACEHOLDER et dis-moi.\n");
  expect(pane).toContain("[exit 0]");
  expect(received).toHaveLength(2);
  // The audio pieces are deleted once transcribed.
  expect(audioPieces()).toEqual([]);
});

test("a ? before an insertion is kept, and so is the capital after it", async () => {
  replies = [{ text: "Tu vois le fichier ?" }, { text: "Ensuite dis-moi." }];
  const pane = await dictate("talk", "s", "talk");
  expect(pane).toContain("Tu vois le fichier ? PLACEHOLDER Ensuite dis-moi.\n");
});

test("an all-caps word and a vocabulary term keep their capital after an insertion", async () => {
  writeVocab(join(home, ".voice-vocab"), "Claude\n");
  replies = [{ text: "Regarde." }, { text: "EDF valide." }, { text: "Claude répond." }];
  const pane = await dictate("talk", "s", "talk", "s", "talk");
  expect(pane).toContain("Regarde PLACEHOLDER EDF valide PLACEHOLDER Claude répond.\n");
});

test("a ? or ! followed by closing quotes or brackets is kept before an insertion, and so is the capital after it", async () => {
  replies = [{ text: "Il demande « tu vois ? »" }, { text: "Ensuite dis-moi." }];
  const pane = await dictate("talk", "s", "talk");
  expect(pane).toContain("Il demande « tu vois ? » PLACEHOLDER Ensuite dis-moi.\n");
});

test("two insertions in a row are joined with one space", async () => {
  replies = [{ text: "Regarde le fichier." }, { text: "Et dis-moi." }];
  const pane = await dictate("talk", "s", "s", "talk");
  expect(pane).toContain("Regarde le fichier PLACEHOLDER PLACEHOLDER et dis-moi.\n");
  // The piece between the two is too short to be sent.
  expect(received).toHaveLength(2);
});

test("each piece's prompt holds the previous piece's text; the first holds none", async () => {
  writeVocab(join(home, ".voice-vocab"), "courbo\n");
  replies = [{ text: "Regarde le fichier." }, { text: "Et dis-moi." }, { text: "Merci." }];
  await dictate("talk", "s", "talk", "s", "talk");
  expect(received.map((r) => r.prompt)).toEqual([
    `${INSTRUCTION} Vocabulary: courbo`,
    `${INSTRUCTION} Vocabulary: courbo Preceding text: "Regarde le fichier."`,
    `${INSTRUCTION} Vocabulary: courbo Preceding text: "Et dis-moi."`,
  ]);
});

test("a piece is sent as soon as it ends, while still recording", async () => {
  replies = [{ text: "Regarde le fichier." }, { text: "Et dis-moi." }];
  await startRecording();
  await Bun.sleep(1000);

  sendKeys("s");
  await until(() => received.length === 1, "the first piece to be sent");
  expect(capture()).toContain("esc cancel");
  expect(capture()).not.toContain("[exit ");

  await Bun.sleep(1000);
  sendKeys("Enter");
  expect(await paneAfterExit()).toContain("Regarde le fichier PLACEHOLDER et dis-moi.\n");
});

test("s right after the start sends no empty piece", async () => {
  replies = [{ text: "Et dis-moi." }];
  const pane = await dictate("s", "talk");
  expect(received).toHaveLength(1);
  expect(pane).toContain("PLACEHOLDER Et dis-moi.\n");
});

test("the talk-time limit does not count the time before resuming after an insertion", async () => {
  replies = [{ text: "Un." }, { text: "Deux." }];
  await startRecording({ VOICE_TYPE_MAX_SECONDS: "3" });
  await Bun.sleep(1000);
  // Each one stops and restarts the recording.
  for (let i = 0; i < 3; i++) sendKeys("s");

  const pane = await paneAfterExit();
  expect(pane).toContain("Un PLACEHOLDER PLACEHOLDER PLACEHOLDER deux.\n");
  expect(received).toHaveLength(2);
  const talked = received.reduce((sum, r) => sum + r.audioBytes, 0) / BYTES_PER_SECOND;
  expect(talked).toBeCloseTo(3, 1);
});

test("Esc after an insertion cancels the pieces still being transcribed: nothing printed, nothing more sent, no piece left", async () => {
  replies = [{ text: "Regarde le fichier." }, { text: "Et dis-moi." }];
  replyDelayMs = 2000;
  await startRecording();
  await Bun.sleep(1000);
  sendKeys("s");
  await until(() => received.length === 1, "the first piece to be sent");
  await Bun.sleep(300);
  // The second piece waits for the first one's text, due 2 s after it was sent:
  // Esc comes a moment before, while the screen still says "Cancelled".
  sendKeys("s");
  await Bun.sleep(1450);

  sendKeys("Escape");

  const pane = await paneAfterExit();
  expect(pane.trim()).toBe("[exit 0]");
  expect(received).toHaveLength(1);
  expect(existsSync(copied)).toBe(false);
  expect(audioPieces()).toEqual([]);
});

test("while the last piece is transcribed, the screen says so, and SIGTERM cancels: nothing printed, no piece left", async () => {
  replies = [{ text: "Bonjour." }];
  replyDelayMs = 3000;
  await startRecording();
  await Bun.sleep(1000);
  sendKeys("Enter");
  await until(() => received.length === 1, "the piece to be sent");
  await until(() => capture().includes("Transcribing…"), "the transcribing screen");

  process.kill(scriptPid(), "SIGTERM");

  const pane = await paneAfterExit();
  expect(pane.trim()).toBe("[exit 0]");
  expect(existsSync(copied)).toBe(false);
  expect(audioPieces()).toEqual([]);
});

test("Ctrl+C while the last piece is transcribed cancels: nothing printed, no piece left", async () => {
  replies = [{ text: "Bonjour." }];
  replyDelayMs = 3000;
  await startRecording();
  await Bun.sleep(1000);
  sendKeys("Enter");
  await until(() => capture().includes("Transcribing…"), "the transcribing screen");

  sendKeys("C-c");

  const pane = await paneAfterExit();
  expect(pane.trim()).toBe("[exit 0]");
  expect(existsSync(copied)).toBe(false);
  expect(audioPieces()).toEqual([]);
});

test("a failed request is retried once", async () => {
  replies = [{ status: 500 }, { text: "Bonjour." }];
  await startRecording();
  await Bun.sleep(1000);
  sendKeys("Enter");

  const pane = await paneAfterExit();
  expect(pane).toContain("Bonjour.\n");
  expect(pane).toContain("[exit 0]");
  expect(received).toHaveLength(2);
});

test("a piece failing twice aborts: nothing printed nor copied, a notification, the audio pieces kept", async () => {
  replies = [{ text: "Regarde le fichier." }, { status: 500 }];
  const pane = await dictate("talk", "s", "talk");

  expect(pane).not.toContain("Regarde");
  expect(pane).toContain("[exit 1]");
  expect(received).toHaveLength(3);
  expect(readFileSync(notified, "utf8")).toStartWith("Voice typing failed");
  expect(existsSync(copied)).toBe(false);
  expect(audioPieces()).toHaveLength(2);
});

test("the hint line shows the keys", async () => {
  await startRecording();
  expect(capture()).toContain("⏎ stop · esc cancel · ␣ pause/text");
  expect(capture()).toContain("p path · s placeholder · i indication");
  sendKeys("Escape");
  await paneAfterExit();
});

test("space opens a line where typed text is inserted as a piece, with the seams cleaned up", async () => {
  replies = [{ text: "Passe à la version." }, { text: "Et relance." }];
  const pane = await dictate("talk", "Space", "v2.3", "Enter", "talk");
  expect(pane).toContain("Passe à la version v2.3 et relance.\n");
  expect(pane).toContain("[exit 0]");
  expect(received).toHaveLength(2);
});

test("Backspace removes the last typed character", async () => {
  replies = [{ text: "Passe à la version." }, { text: "Et relance." }];
  const pane = await dictate("talk", "Space", "v2.34", "BSpace", "Enter", "talk");
  expect(pane).toContain("Passe à la version v2.3 et relance.\n");
});

test("Esc while typing inserts nothing and the recording goes on", async () => {
  replies = [{ text: "Passe à la version." }, { text: "Et relance." }];
  await startRecording();
  await Bun.sleep(1000);
  sendKeys("Space");
  sendKeys("v2.3");
  await until(() => capture().includes("esc drop"), "the typing line");

  sendKeys("Escape");
  await backToRecording();
  await Bun.sleep(1000);
  expect(capture()).not.toContain("[exit ");
  sendKeys("Enter");

  const pane = await paneAfterExit();
  expect(pane).toContain("Passe à la version. Et relance.\n");
  expect(pane).not.toContain("v2.3");
  expect(received).toHaveLength(2);
});

test("Ctrl+C while typing cancels the whole recording", async () => {
  replies = [{ text: "Passe à la version." }];
  await startRecording();
  await Bun.sleep(1000);
  sendKeys("Space");
  sendKeys("v2.3");
  await until(() => capture().includes("› v2.3"), "the typed text");

  sendKeys("C-c");

  const pane = await paneAfterExit();
  expect(pane.trim()).toBe("[exit 0]");
  expect(existsSync(copied)).toBe(false);
  expect(audioPieces()).toEqual([]);
});

test("Enter on an empty typing line inserts nothing and leaves no double space", async () => {
  replies = [{ text: "Passe à la version." }, { text: "Et relance." }];
  const pane = await dictate("talk", "Space", "Enter", "talk");
  expect(pane).toContain("Passe à la version. Et relance.\n");
  expect(received).toHaveLength(2);
});

test("space twice pauses the recording and resumes it, inserting nothing", async () => {
  replies = [{ text: "Passe à la version." }, { text: "Et relance." }];
  await startRecording();
  await Bun.sleep(1000);
  sendKeys("Space");
  await until(() => capture().includes("␣ resume · ⏎ insert · esc drop"), "the empty typing line");

  sendKeys("Space");
  await backToRecording();
  await Bun.sleep(1000);
  sendKeys("Enter");

  expect(await paneAfterExit()).toContain("Passe à la version. Et relance.\n");
  expect(received).toHaveLength(2);
});

test("space resumes too once the typed text is erased", async () => {
  replies = [{ text: "Passe à la version." }, { text: "Et relance." }];
  const pane = await dictate("talk", "Space", "v", "BSpace", "Space", "talk");
  expect(pane).toContain("Passe à la version. Et relance.\n");
});

test("what is said between two i goes to the AI between info tags, and its answer is the text", async () => {
  writeVocab(join(home, ".voice-vocab"), "courbo\n");
  replies = [{ text: "Update the application directory." }, { text: "Ah no, the algorithms directory." }, { text: "And then restart." }];
  chatReplies = [{ text: "Update the algorithms directory. And then restart." }];
  const pane = await dictate("talk", "i", "talk", "i", "talk");
  expect(pane).toContain("Update the algorithms directory. And then restart.\n");
  expect(pane).not.toContain("info>");
  expect(pane).toContain("[exit 0]");
  expect(chats).toHaveLength(1);
  expect(chats[0].authorization).toBe("Bearer test-chat-key");
  expect(chats[0].messages[0].content).toContain("courbo");
  expect(chats[0].messages[1]).toEqual({
    role: "user",
    content: "Update the application directory. <info>Ah no, the algorithms directory.</info> And then restart.",
  });
  expect(audioPieces()).toEqual([]);
});

test("a text without indications does not go through the AI, nor does an empty indication", async () => {
  replies = [{ text: "Regarde le fichier." }, { text: "Merci." }];
  const pane = await dictate("talk", "i", "i", "talk");
  expect(pane).toContain("Regarde le fichier. Merci.\n");
  expect(chats).toHaveLength(0);
});

test("an indication can be typed, and Enter ends it with the recording", async () => {
  replies = [{ text: "Bonjour Matthieu." }];
  chatReplies = [{ text: "Bonjour Mathieu." }];
  const pane = await dictate("talk", "i", "Space", "un seul t", "Enter");
  expect(pane).toContain("Bonjour Mathieu.\n");
  expect(chats[0].messages[1].content).toBe("Bonjour Matthieu. <info>un seul t</info>");
});

test("the hint line says when an indication is being given", async () => {
  await startRecording();
  sendKeys("i");
  await until(() => capture().includes("indication, not in the text · i end"), "the indication hint");
  sendKeys("i");
  await until(() => capture().includes("p path · s placeholder · i indication"), "the recording hint");
  sendKeys("Escape");
  await paneAfterExit();
});

test("when the AI fails twice, the text comes out with its indications, and a notification", async () => {
  replies = [{ text: "Bonjour Matthieu." }, { text: "Un seul T." }];
  chatReplies = [{ status: 500 }];
  const pane = await dictate("talk", "i", "talk");
  expect(pane).toContain("Bonjour Matthieu. <info>Un seul T.</info>\n");
  expect(pane).toContain("[exit 0]");
  expect(chats).toHaveLength(2);
  expect(readFileSync(notified, "utf8")).toStartWith("Voice typing: indications not applied");
});

test("Ctrl+C while the indications are applied cancels: nothing printed nor notified, no piece left", async () => {
  replies = [{ text: "Bonjour Matthieu." }];
  chatReplies = [{ text: "Bonjour Mathieu." }];
  replyDelayMs = 2000;
  await startRecording();
  await Bun.sleep(1000);
  for (const key of ["i", "Space", "un seul t", "Enter", "Enter"]) sendKeys(key);
  await until(() => capture().includes("Applying the indications…"), "the AI round's screen");

  sendKeys("C-c");

  const pane = await paneAfterExit();
  expect(pane.trim()).toBe("[exit 0]");
  expect(existsSync(copied)).toBe(false);
  expect(existsSync(notified)).toBe(false);
  expect(audioPieces()).toEqual([]);
});

test("letters typed in the line are text, not keys", async () => {
  replies = [{ text: "Regarde." }, { text: "Et dis-moi." }];
  const pane = await dictate("talk", "Space", "s p x", "Enter", "talk");
  expect(pane).toContain("Regarde s p x et dis-moi.\n");
  expect(pane).not.toContain("PLACEHOLDER");
  expect(received).toHaveLength(2);
});

test("the hint line shows the typing keys while typing, and the recording keys after", async () => {
  replies = [{ text: "Bonjour." }];
  await startRecording();
  sendKeys("Space");
  sendKeys("v2");
  await until(() => capture().includes("› v2"), "the typed text");
  expect(capture()).toContain("⏎ insert · esc drop");
  expect(capture()).not.toContain("esc cancel");

  sendKeys("Enter");
  await until(() => capture().includes("⏎ stop · esc cancel · ␣ pause/text"), "the recording hint");
  expect(capture()).not.toContain("esc drop");
  sendKeys("Escape");
  await paneAfterExit();
});

test("the talk-time limit does not count the time spent typing", async () => {
  replies = [{ text: "Passe à la version." }, { text: "Et relance." }];
  await startRecording({ VOICE_TYPE_MAX_SECONDS: "2" });
  await Bun.sleep(1000);
  sendKeys("Space");
  sendKeys("v2.3");

  // Longer than the limit: were it counted, the recording would be over.
  await Bun.sleep(3500);
  expect(capture()).toContain("esc drop");
  expect(capture()).not.toContain("[exit ");
  sendKeys("Enter");

  // The second second of talk reaches the limit and finishes the recording.
  const pane = await paneAfterExit();
  expect(pane).toContain("Passe à la version v2.3 et relance.\n");
  expect(received).toHaveLength(2);
  const talked = received.reduce((sum, r) => sum + r.audioBytes, 0) / BYTES_PER_SECOND;
  expect(talked).toBeCloseTo(2, 1);
  // The piece after typing is the rest of the limit, not nothing.
  expect(received[1].audioBytes / BYTES_PER_SECOND).toBeGreaterThan(0.5);
});

/** Writes the file `path` (an existing directory is left as is) with an mtime `secondsAgo` in the past. */
function touch(path: string, secondsAgo: number, content = "") {
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path) || !statSync(path).isDirectory()) writeFileSync(path, content);
  const time = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(path, time, time);
}

/**
 * A fake project in a git repo (fd honours .gitignore only there): files and
 * directories with known mtimes, a hidden file and a gitignored one.
 */
function fakeProject() {
  Bun.spawnSync(["git", "init", "-q", project]);
  touch(join(project, ".gitignore"), 500, "front/build.log\n");
  touch(join(project, "front", "build.log"), 1);
  touch(join(project, "front", "x.md"), 30);
  touch(join(project, "front", "config.json"), 40);
  touch(join(project, "front", "sub", "deep.txt"), 60);
  touch(join(project, "front", "sub"), 60);
  touch(join(project, "front"), 20);
  touch(join(project, "package.json"), 10);
  touch(join(project, "README.md"), 100);
  touch(join(project, ".env"), 5);
  touch(join(home, "notes.md"), 2);
  touch(project, 200);
  touch(client, 300);
  touch(dirname(client), 400);
}

/** The picker's list lines, top to bottom (fzf runs with --layout=reverse in the tests). */
function pickerLines(): string[] {
  return capture()
    .split("\n")
    // The first line is the query.
    .slice(1)
    .map((line) => line.replace(/^[ >▌]+/, "").trim())
    .filter((line) => line && !/^\d+\/\d+/.test(line) && !line.startsWith("tab:"));
}

/** Starts recording in the fake project and opens the picker after a second of talk. */
async function openPicker(env: Record<string, string> = {}) {
  fakeProject();
  await startRecording(env, project);
  await Bun.sleep(1000);
  sendKeys("p");
  await until(() => capture().includes("tab: complete"), "the picker");
}

test("p opens the picker on the project: its files and directories, newest first", async () => {
  await openPicker();
  await until(() => pickerLines().includes("README.md"), "the listing");
  expect(pickerLines()).toEqual([
    "package.json",
    "front/",
    "front/x.md",
    "front/config.json",
    "front/sub/",
    "front/sub/deep.txt",
    "README.md",
  ]);
  await leavePicker();
});

/** Types `query` in the picker and waits for the list to show `expected`, in order. */
async function pickerShows(query: string, expected: string[]) {
  sendKeys("-l", query);
  await until(() => capture().split("\n")[0].endsWith(query) && Bun.deepEquals(pickerLines(), expected),
    `the picker to show ${JSON.stringify(expected)} for ${query}`);
}

/** Waits for the recording screen, after leaving the picker or the typing line. */
async function backToRecording() {
  await until(() => capture().includes("esc cancel"), "the recording screen again");
}

/** Leaves the picker with Escape, then cancels the recording. */
async function leavePicker() {
  sendKeys("Escape");
  await backToRecording();
  sendKeys("Escape");
  await paneAfterExit();
}

test("a filter matches files in subdirectories too", async () => {
  await openPicker();
  await pickerShows(".json", ["package.json", "front/config.json"]);
  await leavePicker();
});

test("the part up to the last / picks the directory listed: only what is under it, gitignored files skipped", async () => {
  await openPicker();
  await pickerShows("front/", ["front/x.md", "front/config.json", "front/sub/", "front/sub/deep.txt"]);
  // fzf filters on the part after the /: `fr` is not matched in `front/`.
  await pickerShows("fr", []);
  sendKeys("BSpace", "BSpace");
  await pickerShows("sub", ["front/sub/", "front/sub/deep.txt"]);
  await leavePicker();
});

test("a query starting with ~/ lists the home folder, and the path picked is inserted as ~/...", async () => {
  replies = [{ text: "Lis le fichier." }, { text: "Merci." }];
  await openPicker();
  sendKeys("-l", "~/");
  await until(() => {
    const lines = pickerLines();
    return lines[0] === "~/notes.md" && lines.includes("~/clients/") && !lines.includes("front/x.md");
  }, "the home folder's listing");
  sendKeys("Enter");
  await backToRecording();
  await Bun.sleep(1000);
  sendKeys("Enter");
  expect(await paneAfterExit()).toContain("Lis le fichier ~/notes.md merci.\n");
});

test("hidden entries are listed only once the filter starts with a dot", async () => {
  await openPicker();
  await pickerShows("env", []);
  sendKeys("BSpace", "BSpace", "BSpace");
  await pickerShows(".env", [".env"]);
  await leavePicker();
});

test("Tab puts the highlighted directory in the query and lists its content, inserting nothing", async () => {
  replies = [{ text: "Regarde." }, { text: "Merci." }];
  await openPicker();
  await pickerShows("sub", ["front/sub/", "front/sub/deep.txt"]);
  sendKeys("Tab");
  await until(() => capture().split("\n")[0] === "> front/sub/" && Bun.deepEquals(pickerLines(), ["front/sub/deep.txt"]),
    "the directory's content");
  expect(capture()).toContain("tab: complete");

  sendKeys("Escape");
  await backToRecording();
  await Bun.sleep(1000);
  sendKeys("Enter");
  const pane = await paneAfterExit();
  expect(pane).toContain("Regarde. Merci.\n");
  expect(pane).not.toContain("front/sub");
});

test("Enter on a file inserts its path relative to the project root, with the seams cleaned up", async () => {
  replies = [{ text: "Regarde le fichier." }, { text: "Et dis-moi." }];
  await openPicker();
  await pickerShows("x.md", ["front/x.md"]);
  sendKeys("Enter");
  await backToRecording();
  await Bun.sleep(1000);
  sendKeys("Enter");
  const pane = await paneAfterExit();
  expect(pane).toContain("Regarde le fichier front/x.md et dis-moi.\n");
  expect(pane).toContain("[exit 0]");
  expect(received).toHaveLength(2);
});

test("Enter on a directory inserts its path with a trailing /", async () => {
  replies = [{ text: "Regarde le dossier." }, { text: "Et dis-moi." }];
  await openPicker();
  await pickerShows("front/sub", ["front/sub/", "front/sub/deep.txt"]);
  sendKeys("Enter");
  await backToRecording();
  await Bun.sleep(1000);
  sendKeys("Enter");
  expect(await paneAfterExit()).toContain("Regarde le dossier front/sub/ et dis-moi.\n");
});

test("Esc in the picker inserts nothing and the recording goes on", async () => {
  replies = [{ text: "Regarde le fichier." }, { text: "Et dis-moi." }];
  await openPicker();
  await pickerShows("x.md", ["front/x.md"]);
  sendKeys("Escape");
  await backToRecording();
  await Bun.sleep(1000);
  expect(capture()).not.toContain("[exit ");
  sendKeys("Enter");
  const pane = await paneAfterExit();
  expect(pane).toContain("Regarde le fichier. Et dis-moi.\n");
  expect(pane).not.toContain("x.md");
  expect(received).toHaveLength(2);
});

test("Ctrl+C in the picker cancels the whole recording", async () => {
  replies = [{ text: "Regarde le fichier." }];
  await openPicker();
  sendKeys("C-c");
  const pane = await paneAfterExit();
  expect(pane.trim()).toBe("[exit 0]");
  expect(existsSync(copied)).toBe(false);
  expect(audioPieces()).toEqual([]);
});

test("the picker shows its keys in the header", async () => {
  await openPicker();
  expect(capture()).toContain("tab: complete · ⏎ insert · esc back");
  await leavePicker();
});

test("the talk-time limit does not count the time spent in the picker", async () => {
  replies = [{ text: "Regarde le fichier." }, { text: "Et dis-moi." }];
  await openPicker({ VOICE_TYPE_MAX_SECONDS: "2" });
  await pickerShows("x.md", ["front/x.md"]);

  // Longer than the limit: were it counted, the recording would be over.
  await Bun.sleep(3000);
  expect(capture()).toContain("tab: complete");
  sendKeys("Enter");

  // The second second of talk reaches the limit and finishes the recording.
  const pane = await paneAfterExit();
  expect(pane).toContain("Regarde le fichier front/x.md et dis-moi.\n");
  const talked = received.reduce((sum, r) => sum + r.audioBytes, 0) / BYTES_PER_SECOND;
  expect(talked).toBeCloseTo(2, 1);
  expect(received[1].audioBytes / BYTES_PER_SECOND).toBeGreaterThan(0.5);
});
