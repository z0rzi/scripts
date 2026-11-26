// Helpers to drive the explorer from a `bun test`: a temporary tree on disk,
// keys sent through a keyboard that never touches stdin, and the screen of
// terminal.testkit.ts, which records instead of drawing.

import fs from "fs";
import os from "os";
import path from "path";
import { DiffPair, Explorer } from "./explorer";
import { Key, Keyboard } from "./keyboard";
import { fakeScreen, parseKey } from "./terminal.testkit";

/**
 * The temporary directory the trees of a test are made in, side by side, made
 * with the first one. A tree renamed, the root included, stays in it.
 */
let treesDirPath: string | null = null;

/**
 * Creates a temporary directory holding the given files and returns its path.
 * Keys are paths relative to it, values are the contents. A key ending with
 * "/" makes an empty directory.
 */
export function makeTree(files: Record<string, string>): string {
  treesDirPath ??= fs.mkdtempSync(path.join(os.tmpdir(), "explorer-test-"));
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(treesDirPath, "explorer-test-"))
  );
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relativePath);
    if (relativePath.endsWith("/")) {
      fs.mkdirSync(fullPath, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content);
    }
  }
  return root;
}

/**
 * Removes every tree made by `makeTree`, under whatever name a test gave it.
 * Call it in `afterEach`.
 */
export function removeTrees() {
  if (!treesDirPath) return;
  fs.rmSync(treesDirPath, { recursive: true, force: true });
  treesDirPath = null;
}

const ANSI_RX = /\x1B\[[0-9;?]*[A-Za-z]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RX, "");
}

/**
 * Waits until `check` is true. For what a key only starts: a prompt handing
 * back its answer, a command finishing.
 */
export async function until(check: () => boolean, what = "the condition") {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await settle();
  }
  throw new Error("timed out waiting for " + what);
}

/**
 * Waits `ms` milliseconds, and at least one turn of the event loop: whatever
 * was started and answered at once is done by then. The one wait of the
 * tests, between two looks in `until`, after a key, or before checking that
 * something did not happen (a key whose handler waits on something else, then
 * leaves everything as it was).
 */
export function settle(ms = 10): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Gives a key to whoever listens, then waits for its handler, but for no more
 * than a turn of the event loop: some handlers only finish with the next key
 * (`g` waits for a second one) or later (a prompt, a command). Use `until`
 * for those.
 */
async function pressAndSettle(keyboard: Keyboard, key: Key) {
  const handled = Promise.resolve(keyboard.press(key));
  await Promise.race([handled, settle(0)]);
}

export type DrivenExplorer = {
  explorer: Explorer;
  keyboard: Keyboard;
  /**
   * Sends keys one after the other, to whoever is listening at that moment
   * (the explorer, or a prompt it opened). Each is handled before the next is
   * sent, unless its handler waits for something else: see `until`.
   * `q` and Ctrl+C do not end the process: they land in `quits`.
   */
  press: (...keys: (string | Key)[]) => Promise<void>;
  /**
   * Gives the pretend terminal a new size, in rows and columns, and tells
   * whoever listens that it changed, as a real terminal does on its own.
   */
  resize: (size: { rows?: number; columns?: number }) => void;
  /** Sends each character of the text as a key, as if typed in a prompt. */
  type: (text: string) => Promise<void>;
  /** Path of the focussed item relative to the root, "." for the root. */
  focussed: () => string;
  /** The lines the explorer would draw now, without colours. */
  lines: () => string[];
  /** Names of the items the explorer would draw now, top to bottom. */
  names: () => string[];
  /**
   * Everything written to the screen since the last clear, by the explorer or
   * a prompt, without colours.
   */
  screenText: () => string;
  /** Paths of the files given to `onFileSelected`, relative to the root. */
  selected: string[];
  /** The exit codes the explorer asked to quit with, in order. */
  quits: number[];
  /**
   * Paths of the items deleted, relative to the root. They are left on disk:
   * nothing goes to the real trash.
   */
  trashed: string[];
  /**
   * The directories Ctrl+P asked the fuzzy finder to search, relative to the
   * root ("" for the root). No finder is launched: `pick` answers for it.
   */
  searches: string[];
  /** The texts `y` put in the clipboard. The real clipboard is not touched. */
  copied: string[];
  /**
   * The git commands run, as "git add a.txt", paths relative to the root. No
   * git is run: each prints nothing.
   */
  gitRuns: string[];
};

/**
 * Builds an explorer on `rootDirPath` that reads no stdin and draws nowhere.
 * `diff` puts it in diff mode on that pair of directories; `rows` and
 * `columns` are the height and width of the pretend terminal. `pick` stands
 * for the fuzzy finder: given the directory searched, it returns the path
 * chosen, or null for a finder cancelled or that failed to start, which it
 * does by default.
 */
export function driveExplorer(
  rootDirPath: string,
  opts: {
    diff?: DiffPair;
    rows?: number;
    columns?: number;
    pick?: (searchDirPath: string) => string | null;
  } = {}
): DrivenExplorer {
  const keyboard = Keyboard.manual();
  const screen = fakeScreen({ rows: opts.rows, columns: opts.columns });
  const selected: string[] = [];
  const quits: number[] = [];
  const trashed: string[] = [];
  const searches: string[] = [];
  const pick = opts.pick ?? (() => null);
  const copied: string[] = [];
  const gitRuns: string[] = [];
  const explorer = new Explorer({
    rootDirPath,
    diff: opts.diff,
    keyboard,
    screen,
    onFileSelected: (file) => {
      selected.push(path.relative(rootDirPath, file.path));
    },
    quit: (code) => {
      quits.push(code);
    },
    trash: async (itemPath) => {
      trashed.push(path.relative(rootDirPath, itemPath));
    },
    pickFile: async (searchDirPath) => {
      searches.push(path.relative(rootDirPath, searchDirPath));
      return pick(searchDirPath);
    },
    copy: (text) => {
      copied.push(text);
    },
    git: async (args) => {
      const shown = args.map((arg) =>
        path.isAbsolute(arg) ? path.relative(rootDirPath, arg) : arg
      );
      gitRuns.push(["git", ...shown].join(" "));
      return "";
    },
  });
  explorer.start();

  const press = async (...keys: (string | Key)[]) => {
    for (const key of keys) {
      await pressAndSettle(
        keyboard,
        typeof key === "string" ? parseKey(key) : key
      );
    }
  };

  return {
    explorer,
    keyboard,
    press,
    resize: screen.resize,
    type: async (text) => {
      for (const cara of text) {
        const lower = cara.toLowerCase();
        await pressAndSettle(keyboard, {
          key: lower,
          shift: cara !== lower,
          ctrl: false,
          alt: false,
        });
      }
    },
    focussed: () =>
      path.relative(rootDirPath, explorer.currentFile?.path ?? rootDirPath) ||
      ".",
    lines: () => explorer.lines().map((line) => stripAnsi(line).trimEnd()),
    names: () => explorer.visibleItems().map((item) => item.name),
    screenText: () => stripAnsi(screen.written),
    selected,
    quits,
    trashed,
    searches,
    copied,
    gitRuns,
  };
}
