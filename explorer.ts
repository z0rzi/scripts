#!/usr/bin/env bun

import { $, sleep } from "bun";
import child_process from "child_process";
import fs from "fs";
import kl from "kleur";
import os from "os";
import path from "path";
import { getStyleFor, ICONS } from "./icons2";
import {
  promptConfirm,
  PromptIO,
  promptText,
  withTerminalDefaults,
} from "./InputField";
import { isNamedKey, KbSubscription, Key, Keyboard } from "./keyboard";
import { cutToWidth, Screen } from "./screen";
import { openFile } from "./shell";

const INDENT = "┆   ";

/** The two directories compared in diff mode. */
export type DiffPair = {
  left: string;
  right: string;
};

/**
 * What an item is in diff mode, from comparing it with the same path on the
 * other side of the pair. Files that differ only by whitespace are identical;
 * a directory is identical when both sides hold the same names and every item
 * under it is.
 */
export type DiffState = "identical" | "changed" | "right-only" | "left-only";

type Side = "left" | "right";

/**
 * Diff mode's knowledge of the pair: where the tree's root sits in it, where
 * an item's counterpart is, and what the two make. It reads the disk only
 * when asked to compare.
 */
class Comparison {
  private constructor(
    private readonly pair: DiffPair,
    /** The side the tree's items are on. */
    private readonly rootSide: Side,
    /** Where the tree's root is, relative to its side ("" for the side itself). */
    readonly rootRelativePath: string
  ) {}

  /**
   * The comparison for a tree rooted at `rootPath`, or none when the root is
   * on neither side.
   */
  static forRoot(pair: DiffPair, rootPath: string): Comparison | undefined {
    for (const side of ["right", "left"] as const) {
      const relativePath = relativeInside(pair[side], rootPath);
      if (relativePath !== undefined) {
        return new Comparison(pair, side, relativePath);
      }
    }
    return undefined;
  }

  /** Where the item at that path relative to its side has its counterpart. */
  counterpartPath(relativePath: string): string {
    const otherSide = this.rootSide === "left" ? "right" : "left";
    return path.join(this.pair[otherSide], relativePath);
  }

  /** The state of an item whose counterpart is not there. */
  get stateWhenCounterpartMissing(): DiffState {
    return this.rootSide === "left" ? "left-only" : "right-only";
  }

  /**
   * Whether the tree shows, next to its own items, the deleted ones: those
   * only on the left side. Only a tree on the right side does; their
   * counterpart path is where they are.
   */
  get showsDeleted(): boolean {
    return this.rootSide === "right";
  }

  /**
   * Opens both files once, and reads them a chunk at a time, no further than
   * it takes: they may be too large to hold in memory. One that cannot be
   * read, or that is not UTF-8 text and not the same bytes as the other,
   * makes them changed.
   */
  compareFiles(ownPath: string, counterpartPath: string): DiffState {
    let own: number | undefined, counterpart: number | undefined;
    try {
      own = fs.openSync(ownPath, "r");
      counterpart = fs.openSync(counterpartPath, "r");
      return sameBytes(own, counterpart) ||
        sameTextIgnoringWhitespace(own, counterpart)
        ? "identical"
        : "changed";
    } catch {
      return "changed";
    } finally {
      if (own !== undefined) fs.closeSync(own);
      if (counterpart !== undefined) fs.closeSync(counterpart);
    }
  }
}

/**
 * The path of `itemPath` relative to `dirPath` ("" for the directory itself),
 * or undefined when it is not under it.
 */
function relativeInside(dirPath: string, itemPath: string): string | undefined {
  const relativePath = path.relative(dirPath, itemPath);
  const outside =
    relativePath === ".." ||
    relativePath.startsWith(".." + path.sep) ||
    path.isAbsolute(relativePath);
  return outside ? undefined : relativePath;
}

const CHUNK_SIZE = 1024 * 1024;

/**
 * The bytes of an open file, from its start. A chunk is only good until the
 * next is asked.
 */
function* readChunks(fd: number): Generator<Buffer, undefined> {
  const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
  let position = 0;
  while (true) {
    const length = fs.readSync(fd, buffer, 0, CHUNK_SIZE, position);
    if (length === 0) return;
    position += length;
    yield buffer.subarray(0, length);
  }
}

/**
 * The text of an open file without its whitespace, from its start, no chunk
 * empty. Throws when it reaches bytes that are not UTF-8.
 */
function* readTextChunks(fd: number): Generator<string, undefined> {
  // Streaming, as a character may be cut in two by the end of a chunk
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  for (const bytes of readChunks(fd)) {
    const text = utf8.decode(bytes, { stream: true }).replace(/\s+/g, "");
    if (text) yield text;
  }
  // Throws when the file ends in the middle of a character
  utf8.decode();
}

function sameBytes(fdA: number, fdB: number): boolean {
  if (fs.fstatSync(fdA).size !== fs.fstatSync(fdB).size) return false;
  const chunksA = readChunks(fdA);
  const chunksB = readChunks(fdB);
  while (true) {
    const a = chunksA.next().value;
    const b = chunksB.next().value;
    if (!a || !b) return a === b;
    if (!a.equals(b)) return false;
  }
}

function sameTextIgnoringWhitespace(fdA: number, fdB: number): boolean {
  const chunksA = readTextChunks(fdA);
  const chunksB = readTextChunks(fdB);
  // What is read and not compared yet: without whitespace, the chunks of the
  // two files do not line up
  let a = "";
  let b = "";
  while (true) {
    a ||= chunksA.next().value ?? "";
    b ||= chunksB.next().value ?? "";
    if (!a || !b) return a === b;
    const length = Math.min(a.length, b.length);
    if (a.slice(0, length) !== b.slice(0, length)) return false;
    a = a.slice(length);
    b = b.slice(length);
  }
}

/**
 * What is at a path, without reading it. "other" for what is neither a file
 * nor a directory, and for what cannot be looked at (permissions).
 */
type EntryKind = "file" | "directory" | "missing" | "other";

function kindOf(entryPath: string): EntryKind {
  let stats: fs.Stats | undefined;
  try {
    stats = fs.statSync(entryPath, { throwIfNoEntry: false });
  } catch {
    return "other";
  }
  if (!stats) return "missing";
  if (stats.isFile()) return "file";
  if (stats.isDirectory()) return "directory";
  return "other";
}

type Entry = { name: string; isDirectory: boolean };

/** The files and directories in a directory, other entries left out. */
function readEntries(dirPath: string): Entry[] {
  const entries = [];
  for (const name of fs.readdirSync(dirPath)) {
    const kind = kindOf(path.join(dirPath, name));
    if (kind === "file" || kind === "directory") {
      entries.push({ name, isDirectory: kind === "directory" });
    }
  }
  return entries;
}

/** `readEntries`, or none when the directory is not there or cannot be read. */
function readEntriesIfAny(dirPath: string): Entry[] {
  try {
    return readEntries(dirPath);
  } catch {
    return [];
  }
}

/**
 * The diff-mode pair the git difftool wrapper (`codediff`) hands over in the
 * environment, if any.
 */
export function diffPairFromEnv(): DiffPair | undefined {
  const left = process.env["LEFT_PATH"];
  const right = process.env["RIGHT_PATH"];
  if (!left || !right) return undefined;
  return { left, right };
}

/**
 * Lets the user pick a file under `searchDirPath` with fzf, in a floating
 * wezterm window, and waits for the window to close. Resolves to the line
 * picked, or null when the finder was cancelled or the window failed to
 * start. The directory reaches the shell as an argument, never as code; the
 * pick comes back through a temporary file of its own, removed before this
 * resolves. `terminal`, `env` and `tmpDir` are for tests: the terminal
 * program run, the environment it gets, where the temporary file goes.
 */
export async function pickInFloatingFinder(
  searchDirPath: string,
  opts: { terminal?: string; env?: NodeJS.ProcessEnv; tmpDir?: string } = {}
): Promise<string | null> {
  const tmpDir = fs.mkdtempSync(
    path.join(opts.tmpDir ?? os.tmpdir(), "explorer-fzf-")
  );
  const pickPath = path.join(tmpDir, "picked");
  try {
    const ran = await new Promise<boolean>((resolve) => {
      const child = child_process.spawn(
        opts.terminal ?? "wezterm",
        [
          "start",
          // Without it, a wezterm already running opens the window and this
          // one ends at once, before anything is picked.
          "--always-new-process",
          "--class",
          "floating",
          "-e",
          "bash",
          "-c",
          'listfiles.sh "$1" | fzf > "$2"',
          "bash",
          searchDirPath,
          pickPath,
        ],
        { stdio: "ignore", env: opts.env }
      );
      child.on("error", () => resolve(false));
      child.on("exit", () => resolve(true));
    });
    if (!ran) return null;
    let picked: string;
    try {
      picked = fs.readFileSync(pickPath, "utf8");
    } catch {
      return null;
    }
    // Only the line end goes: a name may end with spaces.
    return picked.replace(/\n$/, "") || null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export class File {
  get path() {
    return path.join(this.dirPath, this.name);
  }

  // We try to find the file path for git operations.
  // When in git diff mode, we usually are reading from /tmp/..., because they are
  // tmp files created by the diff command.
  //
  // We try to find the actual files, using the cwd.
  get gitFilePath(): string {
    if (!this.diff) return this.path;

    const relativePath = this.pathInDiffPair(this.diff);
    if (!relativePath) return this.path;

    let cwd = process.cwd();
    while (cwd !== "/") {
      const potentialFilePath = path.join(cwd, relativePath);

      if (fs.existsSync(potentialFilePath)) {
        return potentialFilePath;
      }

      cwd = path.dirname(cwd);
    }

    return this.path;
  }

  /** A dotfile, or in diff mode an item identical on both sides. */
  get hidden() {
    return this.name.startsWith(".") || this.diffState === "identical";
  }

  /**
   * What this item is in diff mode, undefined outside it. Compared the first
   * time it is asked, then kept for as long as this item lives: reading the
   * directory again from disk makes new items, compared anew.
   */
  get diffState(): DiffState | undefined {
    if (!this.diff) return undefined;
    this.knownDiffState ??= this.compare(this.diff);
    return this.knownDiffState;
  }

  /**
   * For after a rename: this item, and what is under it, now compare with
   * other paths, which may change what the directories above it are too.
   */
  forgetDiffState() {
    this.forgetDiffStateUnder();
    for (let dir = this.parent; dir; dir = dir.parent) {
      dir.knownDiffState = undefined;
    }
  }

  protected forgetDiffStateUnder() {
    this.knownDiffState = undefined;
  }

  protected knownDiffState?: DiffState;

  private compare(diff: Comparison): DiffState {
    if (this.deleted) return "left-only";
    const counterpartPath = this.counterpartPath(diff);
    const kind = kindOf(counterpartPath);
    if (kind === "missing") return diff.stateWhenCounterpartMissing;
    if (kind !== this.kind) return "changed";
    return this.compareWithCounterpart(diff, counterpartPath);
  }

  protected get kind(): EntryKind {
    return "file";
  }

  /** Compares with a counterpart of the same kind. */
  protected compareWithCounterpart(
    diff: Comparison,
    counterpartPath: string
  ): DiffState {
    return diff.compareFiles(this.path, counterpartPath);
  }

  /**
   * The directory this item is in. Read from the parent, when there is one, so
   * that renaming a directory moves everything under it.
   */
  get dirPath(): string {
    if (!this.parent) return this.dirPathIfRoot;
    // A deleted item under a directory still there is in its counterpart.
    if (this.deleted && !this.parent.deleted && this.diff) {
      return this.parent.counterpartPath(this.diff);
    }
    return this.parent.path;
  }

  /** Set in diff mode only. */
  protected readonly diff?: Comparison;

  /**
   * In diff mode, an item deleted by the change: only on the left side, and
   * shown from there, in a tree on the right side. Everything under a deleted
   * directory is deleted too.
   */
  readonly deleted: boolean;

  /** Where the item is, for the root of the tree, which has no parent. */
  private readonly dirPathIfRoot: string;

  constructor(
    public name: string,
    dirPath: string,
    public parent?: Directory,
    diff?: Comparison,
    deleted = false
  ) {
    this.dirPathIfRoot = dirPath;
    this.diff = diff;
    this.deleted = deleted;
  }

  /**
   * Path of this item relative to the side of the pair it is in. Built from
   * the names under the root, so that renaming the root on disk keeps the
   * comparison with the other side.
   */
  protected pathInDiffPair(diff: Comparison): string {
    if (!this.parent) return diff.rootRelativePath;
    return path.join(this.parent.pathInDiffPair(diff), this.name);
  }

  /** Where this item's counterpart is, on the other side of the pair. */
  protected counterpartPath(diff: Comparison): string {
    return diff.counterpartPath(this.pathInDiffPair(diff));
  }

  /** The text of this item's line, without its indentation. */
  render(isFocussed = false, rxToHighlight?: RegExp): string {
    const style = getStyleFor(this.path);
    if (this.deleted) {
      return renderDeleted(style.icon, this.name, "", isFocussed, rxToHighlight);
    }

    let line = "";
    if (style.iconColor) line += style.iconColor(style.icon);
    else if (style.textStyle?.color) line += style.textStyle.color(style.icon);
    else line += style.icon;

    line += " ";

    let styleFuncs = [];
    if (isFocussed) styleFuncs.push(kl.underline);
    if (style.textStyle) {
      if (style.textStyle.bold) styleFuncs.push(kl.bold);
      if (style.textStyle.italic) styleFuncs.push(kl.italic);
      if (style.textStyle.underline) styleFuncs.push(kl.underline);
    }

    const name = highlighted(this.name, rxToHighlight);

    const fileNameExt = path.extname(name);
    const fileNameBase = path.basename(name, fileNameExt);

    let fileName =
      fileNameBase +
      (style.iconColor ? style.iconColor(fileNameExt) : fileNameExt);

    for (const styleFunc of styleFuncs) fileName = styleFunc(fileName);
    if (style.textStyle?.color) {
      line += style.textStyle.color(fileName + " ");
    } else {
      line += fileName + " ";
    }
    return line;
  }

  nextSibling(): File | Directory | null {
    if (!this.parent) return null;
    const idx = this.parent.children.indexOf(this);
    if (idx === -1) return null;
    const nextElem = this.parent.children[idx + 1];
    return nextElem || null;
  }

  prevSibling(): File | Directory | null {
    if (!this.parent) return null;
    const idx = this.parent.children.indexOf(this);
    if (idx === -1) return null;
    const prevElem = this.parent.children[idx - 1];
    return prevElem || null;
  }

  next(): File | Directory | null {
    if (!this.parent) return null;
    const nextSibling = this.nextSibling();
    if (nextSibling) return nextSibling;

    // No next sibling, go up
    return this.parent.next(true);
  }

  prev(): File | Directory | null {
    if (!this.parent) return null;
    const prevSibling = this.prevSibling();
    if (prevSibling) {
      if (prevSibling instanceof Directory) {
        return prevSibling.lastVisibleChild();
      }
      return prevSibling;
    }

    return this.parent;
  }
}

export class Directory extends File {
  // Only the children that are visible on screen
  children: File[] = [];

  // All the children, including hidden ones
  private allChildren: File[] = [];

  opened = false;

  render(isFocussed = false, rxToHighlight?: RegExp): string {
    let icon = this.opened ? ICONS.folder_open : ICONS.folder_closed;
    if (this.deleted) {
      return renderDeleted(icon, this.name, "/", isFocussed, rxToHighlight);
    }
    const name = highlighted(this.name, rxToHighlight);

    if (isFocussed) {
      return kl.gray(icon + " " + kl.underline(name + "/"));
    }
    return kl.gray(icon + " " + name + "/");
  }

  /**
   * Reads this directory's items when they are not read yet, without picking
   * the ones shown.
   */
  private loadChildren() {
    if (!this.allChildren.length) this.refreshChildren();
  }

  protected get kind(): EntryKind {
    return "directory";
  }

  protected compareWithCounterpart(
    _diff: Comparison,
    counterpartPath: string
  ): DiffState {
    try {
      this.loadChildren();
      const names = new Set(this.allChildren.map((child) => child.name));
      // A name only on the other side differs too: names first, as they are
      // cheaper than contents.
      const counterpartNames = readEntries(counterpartPath).map((e) => e.name);
      if (counterpartNames.some((name) => !names.has(name))) return "changed";
    } catch {
      return "changed";
    }
    return this.allChildren.every((child) => child.diffState === "identical")
      ? "identical"
      : "changed";
  }

  protected forgetDiffStateUnder() {
    super.forgetDiffStateUnder();
    for (const child of this.allChildren) child.forgetDiffStateUnder();
  }

  /**
   * Reads this directory's items, and in diff mode the deleted ones: those
   * only in its counterpart on the left.
   */
  private refreshChildren() {
    const entries = readEntries(this.path).map((entry) => ({
      ...entry,
      deleted: this.deleted,
    }));
    if (this.diff && this.showsDeleted) {
      const names = new Set(entries.map((entry) => entry.name));
      for (const entry of readEntriesIfAny(this.counterpartPath(this.diff))) {
        if (!names.has(entry.name)) entries.push({ ...entry, deleted: true });
      }
    }
    this.allChildren = entries.map(({ name, isDirectory, deleted }) =>
      isDirectory
        ? new Directory(name, this.path, this, this.diff, deleted)
        : new File(name, this.path, this, this.diff, deleted)
    );
    this.sortChildren();
  }

  /** Directories first, then by name. */
  private sortChildren() {
    this.allChildren.sort((a, b) => {
      if (a instanceof Directory && b instanceof Directory)
        return a.name.localeCompare(b.name);
      if (a instanceof Directory) return -1;
      if (b instanceof Directory) return 1;
      return a.name.localeCompare(b.name);
    });
  }

  private pickVisibleChildren(showHidden: boolean) {
    if (showHidden) this.children = this.allChildren;
    else this.children = this.allChildren.filter((f) => !f.hidden);
  }

  /**
   * Whether this directory lists, next to its own items, those deleted by the
   * change: in diff mode, in a tree on the right side.
   */
  get showsDeleted(): boolean {
    return !!this.diff?.showsDeleted && !this.deleted;
  }

  removeChildFromList(child: File | Directory) {
    let idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
    idx = this.allChildren.indexOf(child);
    if (idx !== -1) this.allChildren.splice(idx, 1);
  }

  /**
   * Puts the children back in sort order, and picks again the ones shown:
   * for after one of them changed name.
   */
  reorderChildren(showHidden: boolean) {
    this.sortChildren();
    this.pickVisibleChildren(showHidden);
  }

  /**
   * Picks again the children shown, here and in every directory under it
   * already read, closed or hidden ones included: for after the hidden items
   * were shown or hidden. Reads no directory again.
   */
  pickVisibleChildrenEverywhere(showHidden: boolean) {
    if (!this.allChildren.length) return;
    this.pickVisibleChildren(showHidden);
    for (const child of this.allChildren) {
      if (child instanceof Directory) {
        child.pickVisibleChildrenEverywhere(showHidden);
      }
    }
  }

  /**
   * Reads this directory again from disk, and every directory under it that is
   * opened, which stays opened. Every child is a new item: nothing read before
   * is kept. The ones read but closed are read again when next opened. A
   * directory that can no longer be read is left empty.
   */
  reload(showHidden: boolean) {
    this.reloadReopening(this.allChildren, showHidden);
  }

  /** `reload`, opening again the directories opened in `childrenBefore`. */
  private reloadReopening(childrenBefore: File[], showHidden: boolean) {
    const openedBefore = new Map<string, Directory>();
    for (const child of childrenBefore) {
      if (child instanceof Directory && child.opened) {
        openedBefore.set(child.name, child);
      }
    }
    try {
      this.refreshChildren();
    } catch {
      this.allChildren = [];
    }
    for (const child of this.allChildren) {
      const before = openedBefore.get(child.name);
      if (child instanceof Directory && before) {
        child.reloadReopening(before.allChildren, showHidden);
        child.opened = true;
      }
    }
    // Last: in diff mode, picking compares the child directories, which
    // reads their items. The opened ones are read just above, once.
    this.pickVisibleChildren(showHidden);
  }

  /**
   * The item of that name in this directory, shown or not. Reads the
   * directory if it is not read yet, without picking the ones shown.
   */
  childNamed(name: string): File | undefined {
    this.loadChildren();
    return this.allChildren.find((child) => child.name === name);
  }

  open(showHidden: boolean) {
    this.loadChildren();
    this.pickVisibleChildren(showHidden);

    this.opened = true;
  }

  close() {
    this.opened = false;
  }

  next(skipChildren = false): File | Directory | null {
    if (this.opened && this.children.length > 0 && !skipChildren)
      return this.children[0];

    const nextSibling = this.nextSibling();
    if (nextSibling) return nextSibling;

    return this.parent?.next(true) || null;
  }

  prev(): File | Directory | null {
    const prevSibling = this.prevSibling();
    if (!prevSibling) {
      return this.parent || null;
    }

    if (prevSibling instanceof Directory) {
      return prevSibling.lastVisibleChild();
    }
    return prevSibling;
  }

  lastVisibleChild(): File | Directory | null {
    if (!this.opened || !this.children.length) return this;
    const lastChild = this.children[this.children.length - 1];
    if (lastChild instanceof Directory) {
      return lastChild.lastVisibleChild();
    }
    return lastChild;
  }

  nextRegularFile(
    notBefore?: File | Directory,
    showHidden = false,
    reverse = false,
    _foundFromFile = false
  ): [boolean, File | null] {
    if (!notBefore) _foundFromFile = true;

    if (_foundFromFile) {
      // We found the focussed file. Now, we dig in each directory to find the
      // next file. Its items may be read already, to compare it, but not
      // picked.
      this.loadChildren();
      this.pickVisibleChildren(showHidden);
    }

    const children = this.children.slice();
    if (reverse) children.reverse();
    for (const child of children) {
      if (_foundFromFile && !(child instanceof Directory)) {
        return [true, child];
      }
      if (child === notBefore) {
        _foundFromFile = true;
      }
      if (child instanceof Directory) {
        let found;
        [_foundFromFile, found] = child.nextRegularFile(
          notBefore,
          showHidden,
          reverse,
          _foundFromFile
        );

        if (found) {
          return [true, found];
        }
      }
    }

    return [_foundFromFile, null];
  }
}

/**
 * The line of a deleted item, which reads as one at a glance: in red, struck
 * through, and marked, so that it shows without colours too.
 */
function renderDeleted(
  icon: string,
  name: string,
  suffix: string,
  isFocussed: boolean,
  rxToHighlight?: RegExp
): string {
  let label = kl.strikethrough(highlighted(name, rxToHighlight) + suffix);
  if (isFocussed) label = kl.underline(label);
  return kl.red(icon + " " + label) + kl.gray(" (deleted)");
}

/** The name, with what the search matches on a yellow background. */
function highlighted(name: string, rxToHighlight?: RegExp): string {
  if (!rxToHighlight) return name;
  return name.replace(rxToHighlight, (match) => kl.bgYellow(match));
}

type RenderItem = {
  item: File | Directory;
  level: number;
  isFocussed: boolean;
};

/**
 * How a key is named, in the help and where the explorer picks what a key
 * does: "j", "J" for Shift+j, "Ctrl+P", "Return", "Alt+Up". A key answers
 * only to its own name: Ctrl+j and Shift+l are not j and l.
 */
export function keyLabel({ key, ctrl, shift, alt }: Key): string {
  const isLetter = /^[a-z]$/.test(key);
  let name = isNamedKey(key) ? key[0].toUpperCase() + key.slice(1) : key;
  if (isLetter && (shift || ctrl)) name = name.toUpperCase();
  const modifiers = [];
  if (ctrl) modifiers.push("Ctrl");
  if (alt) modifiers.push("Alt");
  // A capital letter already says Shift, but not under Ctrl or Alt.
  if (shift && !(isLetter && !ctrl && !alt)) modifiers.push("Shift");
  return [...modifiers, name].join("+");
}

/**
 * The help shown on `?`: every key the explorer answers to, named as
 * `keyLabel` names them, two-key ones ("gg") as their two names joined.
 * A test checks it against the keys the explorer really answers to.
 */
export const HELP: { keys: string[]; does: string }[] = [
  { keys: ["j"], does: "Down" },
  { keys: ["k"], does: "Up" },
  { keys: ["J"], does: "Down to the next file, opening its directories" },
  { keys: ["K"], does: "Up to the previous file, opening its directories" },
  { keys: ["l"], does: "Open the directory and go into it" },
  {
    keys: ["h"],
    does: "Close the directory, or go up to the one the item is in and close it",
  },
  { keys: ["Return"], does: "Open or close the directory, open the file" },
  { keys: ["gg"], does: "Go to the root" },
  { keys: ["G"], does: "Go to the last line" },
  { keys: ["z"], does: "Scroll the focussed line to the middle" },
  { keys: ["/"], does: "Search" },
  { keys: ["n", "N"], does: "Next / previous match" },
  { keys: ["Ctrl+P"], does: "Find a file with the fuzzy finder, jump to it" },
  {
    keys: ["."],
    does: "Show / hide hidden items (dotfiles, unchanged ones in diff mode)",
  },
  { keys: ["R"], does: "Reload the tree from disk" },
  { keys: ["r"], does: "Rename" },
  { keys: ["d"], does: "Delete, to the trash" },
  { keys: ["y"], does: "Copy the path, relative to the root" },
  { keys: ["ga"], does: "$ git add" },
  { keys: ["gd"], does: "Unstage: $ git restore --staged" },
  { keys: ["gs"], does: "$ git status -s" },
  { keys: ["?"], does: "Help" },
  { keys: ["q", "Ctrl+C"], does: "Quit" },
];

export type ExplorerOptions = PromptIO & {
  rootDirPath: string;
  onFileSelected?: (file: File) => Promise<void> | void;
  /** Puts the explorer in diff mode on that pair of directories. */
  diff?: DiffPair;
  /** Sends a deleted item away. Defaults to `trash put`. */
  trash?: (itemPath: string) => Promise<unknown>;
  /**
   * Lets the user pick a file under the directory, for Ctrl+P. Resolves to the
   * path picked, or null when nothing was. Defaults to `pickInFloatingFinder`.
   */
  pickFile?: (searchDirPath: string) => Promise<string | null>;
  /** Puts the text in the clipboard, for `y`. Defaults to `wl-copy`. */
  copy?: (text: string) => void;
  /**
   * Runs git with those arguments, for `ga`, `gd` and `gs`, and resolves to
   * what it printed. Defaults to the real git, in the current directory.
   */
  git?: (args: string[]) => Promise<string>;
};

export class Explorer {
  offset = 0;

  rootDir: Directory;
  shouldShowHidden = false;

  lastSearchRx = null as RegExp | null;

  currentFile: File | Directory | null = null;

  private readonly onFileSelected: (file: File) => Promise<void> | void;
  private readonly keyboard: Keyboard;
  private readonly screen: Screen;
  private readonly quit: (code: number) => void;
  private readonly trash: (itemPath: string) => Promise<unknown>;
  private readonly pickFile: (searchDirPath: string) => Promise<string | null>;
  private readonly copy: (text: string) => void;
  private readonly git: (args: string[]) => Promise<string>;
  private kbSub: KbSubscription | null = null;
  private stopFollowingResize: (() => void) | null = null;
  /**
   * Whether the screen shows the tree, and not a prompt or the help: what a
   * resize may draw over.
   */
  private treeShown = false;

  /**
   * Builds the tree. Nothing is drawn and no key is listened to until `start`.
   */
  constructor(opts: ExplorerOptions) {
    this.onFileSelected = opts.onFileSelected ?? (() => {});
    const io = withTerminalDefaults(opts);
    this.keyboard = io.keyboard;
    this.screen = io.screen;
    this.quit = io.quit;
    this.trash = opts.trash ?? ((itemPath) => $`trash put ${itemPath}`);
    this.pickFile = opts.pickFile ?? pickInFloatingFinder;
    this.copy =
      opts.copy ?? ((text) => child_process.execSync("wl-copy", { input: text }));
    this.git = opts.git ?? ((args) => $`git ${args}`.text());

    const dirName = path.basename(opts.rootDirPath);
    const parentDirPath = path.dirname(opts.rootDirPath);
    const diff = opts.diff && Comparison.forRoot(opts.diff, opts.rootDirPath);
    this.rootDir = new Directory(dirName, parentDirPath, undefined, diff);
    this.rootDir.open(this.shouldShowHidden);
    this.currentFile = this.rootDir;
  }

  /**
   * Starts listening to the keyboard and to the terminal's size, and draws
   * the tree.
   */
  start() {
    if (!this.kbSub) {
      this.kbSub = this.keyboard.subscribe((evt) => this.handleKey(evt));
    }
    if (!this.stopFollowingResize) {
      this.stopFollowingResize = this.screen.onResize(() => {
        if (this.treeShown) this.draw();
      });
    }
    this.draw();
  }

  /** How many lines of tree fit: the last row of the screen stays free. */
  get screenSize(): number {
    return this.screen.rows - 1;
  }

  private renderLines(
    item: File | Directory,
    level = 0,
    items = [] as RenderItem[]
  ): RenderItem[] {
    let isFocussed = this.currentFile === item;

    items.push({ item, level, isFocussed });
    if (item instanceof Directory && item.opened) {
      for (const child of item.children) {
        this.renderLines(child, level + 1, items);
      }
    }

    return items;
  }

  /** The items the tree shows, top to bottom, wherever the window is. */
  visibleItems(): (File | Directory)[] {
    return this.renderLines(this.rootDir).map((line) => line.item);
  }

  /**
   * The lines `draw` would write now: the part of the tree that fits the
   * screen, scrolled so that the focussed item is in it, each cut to the
   * screen's width.
   */
  lines(): string[] {
    const itemsToDraw = this.renderLines(this.rootDir);

    const focussedIdx = itemsToDraw.findIndex((i) => i.isFocussed);
    if (focussedIdx !== -1) {
      if (focussedIdx < this.offset) {
        this.offset = focussedIdx;
      }
      if (focussedIdx >= this.offset + this.screenSize) {
        this.offset = focussedIdx - this.screenSize + 1;
      }
    }
    // The tree shrank, or the screen grew: scroll back the lines above that
    // now fit, rather than leave empty rows at the bottom.
    this.offset = Math.min(
      this.offset,
      Math.max(0, itemsToDraw.length - this.screenSize)
    );

    const lines: string[] = [];
    for (let i = 0; i < itemsToDraw.length; i++) {
      if (i < this.offset || i >= this.offset + this.screenSize) {
        // We are outside the window, we don't need to draw anything
        continue;
      }
      const item = itemsToDraw[i];
      const line =
        kl.black(INDENT.repeat(item.level)) +
        item.item.render(item.isFocussed, this.lastSearchRx ?? undefined);
      // One item, one row: a wrapped line would push the focus off screen.
      lines.push(cutToWidth(line, this.screen.columns));
    }
    return lines;
  }

  draw() {
    const lines = this.lines();
    this.screen.clear();
    for (const line of lines) this.screen.write(line + "\n");
    this.treeShown = true;
  }

  /**
   * After `g`: waits for the second key and does what the two do. Resolves
   * to whether the tree is to be drawn again; not after a git command, whose
   * output stays on screen.
   */
  private async handleG(): Promise<boolean> {
    this.screen.write(kl.grey("g"));

    const key = keyLabel(await this.keyboard.subscribeToOneKey());

    if (key === "g") {
      this.currentFile = this.rootDir;
      return true;
    }

    this.screen.write(kl.grey(key + "\n"));

    // git operations
    if (!this.currentFile) return true;
    const gitFilePath = this.currentFile.gitFilePath;

    let args = null as string[] | null;
    let comment = "";

    switch (key) {
      case "a":
        if (this.refusedOnDeleted("be added to git")) return false;
        args = ["add", gitFilePath];
        comment = "Added to git";
        break;
      case "d":
        // removing from staged files
        if (this.refusedOnDeleted("be removed from the staged files")) {
          return false;
        }
        args = ["restore", "--staged", gitFilePath];
        comment = "Removed from staged files";
        break;
      case "s":
        // status
        args = ["status", "-s"];
        break;
    }
    if (!args) return true;

    try {
      const stdout = await this.git(args);
      if (stdout.trim()) this.log(stdout);
      if (comment) this.log(kl.green(comment));
    } catch (err) {
      this.log(
        kl.red("Error: " + (err.stderr?.toString() || err.message).trim())
      );
    }
    return false;
  }

  /** What each key does: those named in `HELP`, and no other. */
  async handleKey(evt: Key) {
    if (!this.currentFile) {
      this.currentFile = this.rootDir;
    }

    switch (keyLabel(evt)) {
      case "q":
        this.quit(0);
        return;

      // The terminal's keyboard ends the program on its own before; a
      // keyboard that does not still quits.
      case "Ctrl+C":
        this.quit(1);
        return;

      case "j": {
        const next = this.currentFile.next();
        if (next) this.currentFile = next;
        break;
      }

      case "k": {
        const prev = this.currentFile.prev();
        if (prev) this.currentFile = prev;
        break;
      }

      case "J":
        this.goToRegularFile(false);
        break;

      case "K":
        this.goToRegularFile(true);
        break;

      case "Return":
        if (this.currentFile instanceof Directory) {
          if (this.currentFile.opened) {
            this.currentFile.close();
          } else {
            this.currentFile.open(this.shouldShowHidden);
          }
        } else {
          this.onFileSelected(this.currentFile);
        }
        break;

      case "l":
        if (this.currentFile instanceof Directory) {
          this.currentFile.open(this.shouldShowHidden);
          this.currentFile = this.currentFile.next() || this.currentFile;
        }
        break;

      case "h":
        if (this.currentFile instanceof Directory && this.currentFile.opened) {
          this.currentFile.close();
        } else {
          this.currentFile.parent?.close();
          this.currentFile = this.currentFile.parent || this.rootDir;
        }
        break;

      case "g":
        if (!(await this.handleG())) return;
        break;

      case "G":
        this.currentFile = this.rootDir.lastVisibleChild();
        break;

      case "z": {
        // Putting the cursor in the middle of the screen
        const lines = this.renderLines(this.rootDir);
        const focussedIdx = lines.findIndex((i) => i.isFocussed);
        this.offset = Math.max(0, focussedIdx - Math.floor(this.screenSize / 2));
        break;
      }

      case ".":
        this.toggleHidden();
        break;

      case "R":
        this.reloadFromDisk();
        break;

      case "r":
        if (this.refusedOnDeleted("be renamed")) return;
        this.thenRedraw(this.renameCurrent());
        return;

      case "d":
        if (this.refusedOnDeleted("be deleted")) return;
        this.thenRedraw(this.deleteCurrent());
        return;

      case "y": {
        let currentFilePath = this.currentFile?.path.replace(
          this.rootDir.path,
          ""
        );
        if (!currentFilePath) return;

        if (currentFilePath.startsWith("/"))
          currentFilePath = currentFilePath.slice(1);
        this.copy(currentFilePath);
        this.log(
          kl.gray(currentFilePath) + kl.green("\nPath copied to clipboard")
        );
        return;
      }

      case "?":
        this.showHelp();
        return;

      case "/":
        this.thenRedraw(this.search());
        return;

      case "n":
        this.goToNextMatch(false);
        break;

      case "N":
        this.goToNextMatch(true);
        break;

      case "Ctrl+P":
        this.thenRedraw(this.fuzzyJump());
        return;
    }

    this.draw();
  }

  /**
   * Focusses the next file down the tree, or up it when `reverse`, past the
   * directories, which it opens.
   */
  private goToRegularFile(reverse: boolean) {
    if (!this.currentFile) return;
    const [, found] = this.rootDir.nextRegularFile(
      this.currentFile,
      this.shouldShowHidden,
      reverse,
      this.currentFile === this.rootDir
    );
    if (!found) return;
    for (let parent = found.parent; parent; parent = parent.parent) {
      parent.open(this.shouldShowHidden);
    }
    this.currentFile = found;
  }

  /**
   * Draws the tree again once a prompted action is over, after showing its
   * error for a second if it failed.
   */
  private thenRedraw(action: Promise<void>) {
    this.treeShown = false;
    action
      .catch((err) => {
        this.log(kl.red("Error: " + err.message));
        return sleep(1000);
      })
      .finally(() => {
        this.draw();
      });
  }

  /**
   * True when the focussed item was deleted by the change under review, after
   * writing under the tree that it cannot `beDone`: it is a copy of the old
   * version, not a file of the repository.
   */
  private refusedOnDeleted(beDone: string): boolean {
    if (!this.currentFile?.deleted) return false;
    this.log(
      kl.red(
        `"${this.currentFile.name}" was deleted by the change: it cannot ${beDone}`
      )
    );
    return true;
  }

  /** Shows the hidden items if they are hidden, hides them if they are shown. */
  toggleHidden() {
    const shownBefore = this.visibleItems();
    this.shouldShowHidden = !this.shouldShowHidden;
    this.rootDir.pickVisibleChildrenEverywhere(this.shouldShowHidden);
    this.refocus(shownBefore);
  }

  /**
   * Reads again from disk every directory opened, which stays opened. The
   * focus stays on the same path, or moves to the nearest item above it.
   */
  reloadFromDisk() {
    const shownBefore = this.visibleItems();
    this.rootDir.reload(this.shouldShowHidden);
    this.refocus(shownBefore);
  }

  /**
   * After the tree changed, puts the focus back on the item shown at the same
   * path, or, when there is none, on the nearest line above it that still is
   * shown. The root always is. Items are matched by path, so it holds when
   * they were read again from disk.
   */
  private refocus(shownBefore: (File | Directory)[]) {
    const shownNow = new Map(
      this.visibleItems().map((item) => [item.path, item])
    );
    if (!this.currentFile) return;
    const samePath = shownNow.get(this.currentFile.path);
    if (samePath) {
      this.currentFile = samePath;
      return;
    }
    const focussedIdx = shownBefore.indexOf(this.currentFile);
    const above = shownBefore
      .slice(0, Math.max(focussedIdx, 0))
      .reverse()
      .map((item) => shownNow.get(item.path))
      .find((item) => item !== undefined);
    this.currentFile = above ?? this.rootDir;
  }

  /**
   * Lets the user pick a file in the fuzzy finder, from the directory the
   * focussed item is in, and focusses it. Nothing changes when none is picked.
   */
  async fuzzyJump() {
    const searchDirPath = this.fuzzySearchDirPath();
    const picked = await this.pickFile(searchDirPath);
    if (picked === null) return;
    this.jumpTo(path.resolve(searchDirPath, picked));
  }

  /**
   * Where Ctrl+P searches: the directory the focussed item is in, the root
   * for the root. A deleted item is searched from its nearest directory still
   * there, so that what is found is in the tree.
   */
  private fuzzySearchDirPath(): string {
    let dir = this.currentFile?.parent ?? this.rootDir;
    while (dir.deleted && dir.parent) dir = dir.parent;
    return dir.path;
  }

  /**
   * Opens the directories down to the item at that path and focusses it,
   * showing the hidden items when it, or a directory between it and the
   * root, is one. The root is always shown, whatever its name. Does nothing
   * when the path is outside the tree or not in it.
   */
  jumpTo(itemPath: string) {
    const relativePath = relativeInside(this.rootDir.path, itemPath);
    if (relativePath === undefined) return;
    const names = relativePath ? relativePath.split(path.sep) : [];
    const above: Directory[] = [];
    let item: File = this.rootDir;
    for (const name of names) {
      if (!(item instanceof Directory)) return;
      const child = item.childNamed(name);
      if (!child) return;
      above.push(item);
      item = child;
    }
    const isHidden = [...above, item].some(
      (each) => each !== this.rootDir && each.hidden
    );
    if (isHidden && !this.shouldShowHidden) this.toggleHidden();
    for (const dir of above) dir.open(this.shouldShowHidden);
    this.currentFile = item;
  }

  /** Asks for a search term and jumps to the first item it matches. */
  async search() {
    const searchTerm = await promptText("/", "", this.promptIO);
    if (searchTerm === null) return;
    if (!searchTerm) {
      this.lastSearchRx = null;
      return;
    }
    this.lastSearchRx = new RegExp(searchTerm, "i");
    this.goToNextMatch();
  }

  goToNextMatch(reverse = false) {
    if (!this.lastSearchRx) return;
    const lines = this.renderLines(this.rootDir);
    if (reverse) lines.reverse();
    let focussedIdx = lines.findIndex((i) => i.isFocussed);
    if (focussedIdx === -1) focussedIdx = 0;

    for (let i = 0 + 1; i < lines.length; i++) {
      const iMod = (i + focussedIdx) % lines.length;
      if (this.lastSearchRx.test(lines[iMod].item.name)) {
        this.currentFile = lines[iMod].item;
        this.draw();
        return;
      }
    }
    // No match found, do nothing
    this.draw();
  }

  /** The prompts read, draw and quit as the explorer does. */
  private get promptIO(): PromptIO {
    return { keyboard: this.keyboard, screen: this.screen, quit: this.quit };
  }

  /** Writes a line on the screen, under what is already there. */
  private log(text: string) {
    this.screen.write(text + "\n");
  }

  showHelp() {
    this.treeShown = false;
    this.screen.clear();
    const helpItems = HELP.map(({ keys, does }) => [keys.join(" / "), does]);

    const longestKey = Math.max(...helpItems.map(([key]) => key.length));

    this.log(kl.bold(kl.green("Commands:\n")));
    for (const [key, desc] of helpItems) {
      this.screen.write(kl.bold(kl.blue(key + " ")));
      this.screen.write(
        kl.black(".".repeat(longestKey - key.length + 2)) + " "
      );
      this.screen.write(desc);
      this.screen.write("\n");
    }
  }

  async renameCurrent() {
    const item = this.currentFile;
    if (!item) return;

    this.screen.clear();
    const newName = await promptText(
      `Renaming\n  ${kl.gray(item.dirPath + "/") + item.name}\nTo\n  ${kl.gray(
        item.dirPath + "/"
      )}`,
      item.name,
      this.promptIO
    );
    if (newName === null) return;
    if (newName.includes("/")) {
      throw new Error("The name shouldn't contain a slash");
    }
    if (!newName) {
      throw new Error("Empty name");
    }
    if (newName === item.name) return;

    const newPath = path.join(item.dirPath, newName);
    // `rename` would replace the file (or empty directory) found there.
    // lstat, so that a dangling symlink counts as taken too.
    if (fs.lstatSync(newPath, { throwIfNoEntry: false })) {
      throw new Error(`"${newName}" already exists`);
    }
    fs.renameSync(item.path, newPath);
    item.name = newName;
    item.forgetDiffState();

    const parent = item.parent;
    if (!parent) return;
    if (parent.showsDeleted) {
      // The old name may be deleted now, the new one no longer, and what is
      // deleted under the item is what its new counterpart holds: the
      // directory is read again, and the focus follows the item's path.
      const shownBefore = this.visibleItems();
      parent.reload(this.shouldShowHidden);
      this.refocus(shownBefore);
      return;
    }
    // Its neighbours on screen, read before the list changes.
    const lineAfter = item.nextSibling();
    const lineBefore = item.prev();
    parent.reorderChildren(this.shouldShowHidden);
    if (!parent.children.includes(item)) {
      // Now hidden: the focus goes to the line after it, or else before it.
      this.currentFile = lineAfter ?? lineBefore;
    }
  }

  async deleteCurrent() {
    if (!this.currentFile) return;

    this.screen.clear();
    const answer = await promptConfirm(
      `file: ${
        kl.gray(this.currentFile?.dirPath + "/") + this.currentFile?.name
      }\n${kl.red("Delete ?")}`,
      this.promptIO
    );

    if (answer) {
      const parent = this.currentFile.parent;
      const prev = this.currentFile.prev();
      await this.trash(this.currentFile.path);

      parent?.removeChildFromList(this.currentFile);
      this.currentFile = prev;
    }
  }

  destroy() {
    this.kbSub?.unsubscribe();
    this.kbSub = null;
    this.stopFollowingResize?.();
    this.stopFollowingResize = null;
  }
}

// If ran directly
if (process.argv[1] === __filename) {
  const e = new Explorer({
    rootDirPath: path.resolve(process.argv[2] || "."),
    diff: diffPairFromEnv(),
    onFileSelected: (file) => {
      openFile(file.path);
    },
  });
  e.start();
}
