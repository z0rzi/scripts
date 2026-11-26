// The path picker under p: fzf on the project's files and directories. The
// query's part up to the last `/` picks the directory listed (from the project
// root, or from HOME after `~/`) and fzf only filters on the rest. The listing
// follows fd's defaults (gitignored and hidden entries skipped; hidden ones
// included once the filter starts with `.`), newest first, and is made again
// only when that changes.
//
// fzf calls this file back: `--transform` on every query change, `--list` to
// make a listing.

import fs from "fs";
import os from "os";
import path from "path";
import { CLOSED, type Keys } from "./keys.ts";
import type { Inserted, Place } from "./recording.ts";
import type { WaveScreen } from "./waves.ts";
import { growWindow } from "./window.ts";

const HEADER = "tab: complete · ⏎ insert · esc back";
// About 1000x600 while picking, in shortcut mode.
const PICKING_SIZE = { width: 1000, height: 600 };

// What fzf's children need, passed through their environment.
const CHILD_ENV = {
  bun: "VOICE_TYPE_PICKER_BUN",
  script: "VOICE_TYPE_PICKER_SCRIPT",
  root: "VOICE_TYPE_PICKER_ROOT",
  state: "VOICE_TYPE_PICKER_STATE",
};
const CALL_BACK = `"$${CHILD_ENV.bun}" "$${CHILD_ENV.script}"`;

/** A query's directory part (up to its last `/`, included) and the filter after it. */
function splitQuery(query: string): { dir: string; filter: string } {
  const slash = query.lastIndexOf("/");
  return { dir: query.slice(0, slash + 1), filter: query.slice(slash + 1) };
}

/** What a listing depends on: it is made again only when this changes. */
function listingKey(query: string): string {
  const { dir, filter } = splitQuery(query);
  return JSON.stringify([dir, filter.startsWith(".")]);
}

/**
 * The files and directories under a query's directory part, recursive, by
 * fd's defaults (plus hidden ones when the filter starts with `.`), newest
 * first. Each is prefixed with the directory part as typed, so it reads as
 * the path to insert: relative to `root`, or `~/...` from HOME. Directories
 * end with `/`. Empty when the directory does not exist.
 */
function listing(root: string, query: string): string[] {
  const { dir, filter } = splitQuery(query);
  const home = process.env.HOME ?? "/";
  const base = dir.startsWith("~/") ? path.join(home, dir.slice(2)) : path.resolve(root, dir);
  if (!fs.existsSync(base)) return [];
  // .git is hidden but never wanted.
  const hidden = filter.startsWith(".") ? ["--hidden", "--exclude=.git"] : [];
  const fd = Bun.spawnSync(["fd", "--color=never", "--print0", "--strip-cwd-prefix=always", ...hidden], {
    cwd: base,
    stderr: "ignore",
  });
  const entries = fd.stdout
    .toString()
    .split("\0")
    // A name with a newline would break fzf's lines.
    .filter((entry) => entry && !entry.includes("\n"))
    .map((entry) => ({ entry, mtime: fs.statSync(path.join(base, entry), { throwIfNoEntry: false })?.mtimeMs ?? 0 }));
  entries.sort((a, b) => b.mtime - a.mtime);
  return entries.map(({ entry }) => dir + entry);
}

/**
 * fzf's actions for the query in `query`: filter on the part after the last
 * `/` only (the --nth fields after the directory part's), and list again when
 * the listing's key differs from the one in `statePath`.
 */
function transform(statePath: string, query: string): string {
  const { dir, filter } = splitQuery(query);
  const key = listingKey(query);
  let actions = "";
  if (fs.readFileSync(statePath, "utf8") !== key) {
    fs.writeFileSync(statePath, key);
    // Fields split on `/`: the directory part takes one per slash.
    const fields = dir.split("/").length;
    actions += `change-nth(${fields}..)+reload-sync(${CALL_BACK} --list)+`;
  }
  // Last: the colon form takes the rest of the line, whatever it holds.
  return `${actions}search:${filter}`;
}

/**
 * Lets the user pick a path in fzf, in this terminal, with the keys and the
 * waves suspended meanwhile. The path picked, null on Escape (or nothing to
 * pick), CLOSED on Ctrl+C or the window closing. The listing starts at the
 * project directory; in the floating window, the window grows while fzf is
 * open.
 */
export async function pickPath(
  keys: Keys,
  waves: WaveScreen,
  { projectDir, floating }: Place,
): Promise<Inserted> {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-type-picker-"));
  const statePath = path.join(stateDir, "listing");
  fs.writeFileSync(statePath, listingKey(""));
  const shrink = floating ? await growWindow(PICKING_SIZE) : async () => {};
  keys.suspend();
  waves.suspend();
  try {
    const fzf = Bun.spawn(
      ["fzf", "--with-shell=sh -c", "--delimiter=/", "--scheme=path", "--tiebreak=index",
        `--header=${HEADER}`, "--expect=ctrl-c",
        "--bind=tab:replace-query",
        `--bind=change:transform:${CALL_BACK} --transform`],
      {
        stdin: new Blob([listing(projectDir, "").join("\n")]),
        stdout: "pipe",
        stderr: "inherit",
        env: {
          ...process.env,
          [CHILD_ENV.bun]: process.execPath,
          [CHILD_ENV.script]: import.meta.path,
          [CHILD_ENV.root]: projectDir,
          [CHILD_ENV.state]: statePath,
        },
      },
    );
    const output = new Response(fzf.stdout).text();
    if ((await Promise.race([fzf.exited, keys.whenClosed])) === CLOSED) {
      fzf.kill();
      await fzf.exited;
      return CLOSED;
    }
    // --expect: the key first (empty for Enter), then the entry picked.
    const [key, picked] = (await output).split("\n");
    if (key === "ctrl-c") return CLOSED;
    return (await fzf.exited) === 0 && picked ? picked : null;
  } finally {
    await shrink();
    keys.resume();
    waves.resume();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const root = process.env[CHILD_ENV.root]!;
  const query = process.env.FZF_QUERY ?? "";
  if (process.argv[2] === "--list") console.log(listing(root, query).join("\n"));
  if (process.argv[2] === "--transform") console.log(transform(process.env[CHILD_ENV.state]!, query));
}
