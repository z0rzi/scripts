import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "fs";
import kl from "kleur";
import path from "path";
import { Explorer, HELP, keyLabel, pickInFloatingFinder } from "./explorer";
import {
  DrivenExplorer,
  driveExplorer,
  makeTree,
  removeTrees,
  settle,
  stripAnsi,
  until,
} from "./explorer.testkit";
import { decodeKeys, Key, Keyboard } from "./keyboard";
import { parseKey } from "./terminal.testkit";

afterEach(removeTrees);

/** A tree holding the pair: `files` are under its "left/" and "right/". */
function makePair(files: Record<string, string>) {
  const pair = makeTree(files);
  return {
    pair,
    left: path.join(pair, "left"),
    right: path.join(pair, "right"),
  };
}

describe("explorer driven from a test", () => {
  test("j, k, l, h and return move the focus through the tree", async () => {
    const root = makeTree({
      "dir/inner.txt": "inner",
      "a.txt": "a",
      "b.txt": "b",
    });
    const e = driveExplorer(root);

    expect(e.focussed()).toBe(".");

    await e.press("j");
    expect(e.focussed()).toBe("dir");

    await e.press("j");
    expect(e.focussed()).toBe("a.txt");

    await e.press("k");
    expect(e.focussed()).toBe("dir");

    await e.press("l");
    expect(e.focussed()).toBe("dir/inner.txt");

    await e.press("h");
    expect(e.focussed()).toBe("dir");
    expect(e.names()).toEqual([path.basename(root), "dir", "a.txt", "b.txt"]);

    await e.press("return");
    expect(e.focussed()).toBe("dir");
    expect(e.names()).toEqual([
      path.basename(root),
      "dir",
      "inner.txt",
      "a.txt",
      "b.txt",
    ]);

    await e.press("j", "return");
    expect(e.focussed()).toBe("dir/inner.txt");
    expect(e.selected).toEqual(["dir/inner.txt"]);
  });

  test("the lines that would be drawn show the tree, indented by depth", async () => {
    const root = makeTree({ "dir/inner.txt": "inner", "a.txt": "a" });
    const e = driveExplorer(root);
    await e.press("j", "l");

    const lines = e.lines();

    expect(lines).toHaveLength(4);
    expect(lines[0]).toEndWith(path.basename(root) + "/");
    expect(lines[1]).toStartWith("┆   ");
    expect(lines[1]).toEndWith("dir/");
    expect(lines[2]).toStartWith("┆   ┆   ");
    expect(lines[2]).toEndWith("inner.txt");
    expect(lines[3]).toStartWith("┆   ");
    expect(lines[3]).toEndWith("a.txt");
    // What a key press draws is those same lines.
    const drawn = e.screenText().split("\n").map((l) => l.trimEnd());
    expect(drawn).toEqual([...lines, ""]);
  });

  test("only the lines that fit the terminal are drawn, around the focus", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "", "c.txt": "", "d.txt": "" });
    // 3 rows: 2 lines of tree, the last row stays free.
    const e = driveExplorer(root, { rows: 3 });

    await e.press("j", "j", "j");

    expect(e.focussed()).toBe("c.txt");
    expect(e.lines().map((l) => l.split(" ").pop())).toEqual(["b.txt", "c.txt"]);
  });

  test("moving down prints no debug output", async () => {
    const root = makeTree({ "a.txt": "a" });
    const log = spyOn(console, "log");
    const e = driveExplorer(root);
    try {
      await e.press("j");
      expect(e.focussed()).toBe("a.txt");
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  test("a tree whose root was renamed is removed after the test all the same", async () => {
    const root = makeTree({ "a.txt": "a" });
    const e = driveExplorer(root);
    await e.press("r", "ctrl+u");
    await e.type(path.basename(root) + "-renamed");
    await e.press("return");
    await until(() => fs.existsSync(root + "-renamed"), "the rename");
    e.explorer.destroy();

    removeTrees();

    expect(fs.existsSync(root + "-renamed")).toBe(false);
  });
});

describe("keys that wait for something else", () => {
  test("a two-key sequence is sent one key at a time", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "" });
    const e = driveExplorer(root);
    await e.press("j", "j");
    expect(e.focussed()).toBe("b.txt");

    await e.press("g", "g");

    expect(e.focussed()).toBe(".");
  });

  test("a prompt takes the keys and draws on the same screen, not the terminal", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "", "c.txt": "" });
    const e = driveExplorer(root);
    const write = spyOn(process.stdout, "write");
    const clear = spyOn(console, "clear");
    try {
      await e.press("/");
      await e.type("b");
      expect(e.screenText()).toContain("/b");
      expect(e.focussed()).toBe(".");

      await e.press("return");
      await until(() => e.focussed() === "b.txt", "the search to jump");

      expect(write).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      clear.mockRestore();
    }
  });
});

describe("renaming with r", () => {
  /** Opens the rename prompt on the focussed item and answers `newName`. */
  async function rename(e: DrivenExplorer, newName: string) {
    await e.press("r", "ctrl+u");
    await e.type(newName);
    await e.press("return");
  }

  test("onto a name already taken in the directory is refused, and both files are left as they were", async () => {
    const root = makeTree({ "a.txt": "content of a", "b.txt": "content of b" });
    const e = driveExplorer(root);
    await e.press("j");

    await rename(e, "b.txt");
    await until(
      () => e.screenText().includes("already exists"),
      "the error message"
    );

    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe(
      "content of a"
    );
    expect(fs.readFileSync(path.join(root, "b.txt"), "utf8")).toBe(
      "content of b"
    );
    expect(e.names()).toEqual([path.basename(root), "a.txt", "b.txt"]);
    expect(e.focussed()).toBe("a.txt");
  });

  test("of a directory that was opened, moves everything under it to the new path", async () => {
    const root = makeTree({ "dir/sub/inner.txt": "inner", "dir/f.txt": "f" });
    const e = driveExplorer(root);
    await e.press("j", "l", "l"); // dir and dir/sub opened, on inner.txt
    await e.press("k", "k");
    expect(e.focussed()).toBe("dir");

    await rename(e, "moved");
    await until(() => e.focussed() === "moved", "the rename");

    expect(
      e.explorer.visibleItems().map((item) => path.relative(root, item.path))
    ).toEqual(["", "moved", "moved/sub", "moved/sub/inner.txt", "moved/f.txt"]);

    await e.press("j", "j", "return");
    expect(e.selected).toEqual(["moved/sub/inner.txt"]);

    await rename(e, "renamed.txt");
    await until(() => e.focussed() === "moved/sub/renamed.txt", "the rename");
    expect(
      fs.readFileSync(path.join(root, "moved/sub/renamed.txt"), "utf8")
    ).toBe("inner");
  });

  test("puts the renamed item where the sort order says, still focussed", async () => {
    const root = makeTree({ "b.txt": "", "c.txt": "", "adir/": "", "dir/": "" });
    const e = driveExplorer(root);
    await e.press("j", "j", "j");
    expect(e.focussed()).toBe("b.txt");

    await rename(e, "d.txt");
    await until(() => e.focussed() === "d.txt", "the rename");

    expect(e.names()).toEqual([
      path.basename(root),
      "adir",
      "dir",
      "c.txt",
      "d.txt",
    ]);

    // Directories stay before the files, whatever their name.
    await e.press("g", "g", "j");
    expect(e.focussed()).toBe("adir");
    await rename(e, "zdir");
    await until(() => e.focussed() === "zdir", "the rename");

    expect(e.names()).toEqual([
      path.basename(root),
      "dir",
      "zdir",
      "c.txt",
      "d.txt",
    ]);
  });

  test("to a dot name hides the item, and the focus moves to the one after it", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "b", "c.txt": "" });
    const e = driveExplorer(root);
    await e.press("j", "j");
    expect(e.focussed()).toBe("b.txt");

    await rename(e, ".b.txt");
    await until(() => e.focussed() !== "b.txt", "the rename");

    expect(e.names()).toEqual([path.basename(root), "a.txt", "c.txt"]);
    expect(e.focussed()).toBe("c.txt");
    expect(fs.readFileSync(path.join(root, ".b.txt"), "utf8")).toBe("b");
  });

  test("to a dot name, on the last item, moves the focus to the one before it", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "" });
    const e = driveExplorer(root);
    await e.press("j", "j");
    expect(e.focussed()).toBe("b.txt");

    await rename(e, ".b.txt");
    await until(() => e.focussed() !== "b.txt", "the rename");

    expect(e.names()).toEqual([path.basename(root), "a.txt"]);
    expect(e.focussed()).toBe("a.txt");
  });
});

describe("leaving a prompt with escape", () => {
  test("during a rename leaves the file unrenamed and the same item focussed", async () => {
    const root = makeTree({ "a.txt": "a", "b.txt": "b" });
    const e = driveExplorer(root);
    await e.press("j", "j");

    await e.press("r", "ctrl+u");
    await e.type("c.txt");
    await e.press("escape");
    await until(() => e.screenText().includes("b.txt"), "the tree to come back");

    expect(fs.readdirSync(root).sort()).toEqual(["a.txt", "b.txt"]);
    expect(e.names()).toEqual([path.basename(root), "a.txt", "b.txt"]);
    expect(e.focussed()).toBe("b.txt");
    expect(e.quits).toEqual([]);
    await e.press("k");
    expect(e.focussed()).toBe("a.txt");
  });

  test("during the delete confirmation leaves the file there", async () => {
    const root = makeTree({ "a.txt": "a", "b.txt": "b" });
    const e = driveExplorer(root);
    await e.press("j");

    await e.press("d");
    await until(() => e.screenText().includes("Delete ?"), "the confirmation");
    await e.press("escape");
    await until(() => e.screenText().includes("b.txt"), "the tree to come back");

    expect(e.trashed).toEqual([]);
    expect(fs.existsSync(path.join(root, "a.txt"))).toBe(true);
    expect(e.names()).toEqual([path.basename(root), "a.txt", "b.txt"]);
    expect(e.focussed()).toBe("a.txt");
    expect(e.quits).toEqual([]);
  });

  test("during a search keeps the previous search for n", async () => {
    const root = makeTree({ "a.txt": "", "b1.txt": "", "b2.txt": "", "c.txt": "" });
    const e = driveExplorer(root);
    await e.press("/");
    await e.type("b");
    await e.press("return");
    await until(() => e.focussed() === "b1.txt", "the search to jump");

    await e.press("/");
    await e.type("c");
    await e.press("escape");
    await until(() => e.screenText().includes("a.txt"), "the tree to come back");
    expect(e.focussed()).toBe("b1.txt");

    await e.press("n");
    expect(e.focussed()).toBe("b2.txt");
    expect(e.quits).toEqual([]);
  });

  test("ctrl+c in a prompt still quits the explorer, as q does outside one", async () => {
    const root = makeTree({ "a.txt": "a" });
    const e = driveExplorer(root);
    await e.press("j", "r", "ctrl+c");
    expect(e.quits).toEqual([1]);

    const other = driveExplorer(root);
    await other.press("q");
    expect(other.quits).toEqual([0]);
  });

  test("the delete confirmation answered y sends the file to the trash", async () => {
    const root = makeTree({ "a.txt": "a", "b.txt": "b" });
    const e = driveExplorer(root);
    await e.press("j", "j");

    await e.press("d");
    await e.type("y");
    await e.press("return");
    await until(() => e.trashed.length > 0, "the delete");

    expect(e.trashed).toEqual(["b.txt"]);
    await until(() => e.focussed() === "a.txt", "the focus to move");
    expect(e.names()).toEqual([path.basename(root), "a.txt"]);
  });
});

describe("searching with /", () => {
  /** Opens the search prompt and answers `term`. */
  async function search(e: DrivenExplorer, term: string) {
    await e.press("/");
    await e.type(term);
    await e.press("return");
  }

  test("for a term that is not a regular expression shows an error, and the explorer keeps going", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "" });
    const e = driveExplorer(root);

    await search(e, "(");
    await until(
      () => e.screenText().includes("Error: Invalid regular expression"),
      "the error message"
    );

    expect(e.quits).toEqual([]);
    expect(e.focussed()).toBe(".");
    await e.press("j");
    expect(e.focussed()).toBe("a.txt");
    expect(e.screenText()).toContain("b.txt");
  });

  test("for an empty term clears the highlight, and n then goes nowhere", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "", "c.txt": "" });
    const e = driveExplorer(root);
    // Colours are off when stdout is not a terminal; the highlight is one.
    const coloured = kl.enabled;
    kl.enabled = true;
    // The root's line is left out: its random name may hold a "b" too.
    const highlighted = () =>
      e.explorer
        .lines()
        .slice(1)
        .filter((line) => line.includes(kl.bgYellow("b"))).length;
    try {
      await search(e, "b");
      await until(() => e.focussed() === "b.txt", "the search to jump");
      expect(highlighted()).toBe(1);

      await search(e, "");
      await until(
        () => e.screenText().includes("c.txt"),
        "the tree to come back"
      );

      expect(highlighted()).toBe(0);
      expect(e.focussed()).toBe("b.txt");
      await e.press("n");
      expect(e.focussed()).toBe("b.txt");
    } finally {
      kl.enabled = coloured;
    }
  });
});

describe("showing hidden items with .", () => {
  test("makes a dotfile appear, and pressing it again makes it disappear", async () => {
    const root = makeTree({ ".env": "", "a.txt": "" });
    const e = driveExplorer(root);
    expect(e.names()).toEqual([path.basename(root), "a.txt"]);

    await e.press(".");
    expect(e.names()).toEqual([path.basename(root), ".env", "a.txt"]);
    expect(e.screenText()).toContain(".env");

    await e.press(".");
    expect(e.names()).toEqual([path.basename(root), "a.txt"]);
  });

  test("applies to every directory already opened, and to those opened afterwards", async () => {
    const root = makeTree({
      "dir/sub/.deep": "",
      "dir/sub/deep.txt": "",
      "dir/.inner": "",
      "dir/inner.txt": "",
      "other/.x": "",
      "other/x.txt": "",
      "zlast/.z": "",
      "zlast/z.txt": "",
    });
    const e = driveExplorer(root);
    await e.press("j", "l", "l"); // dir and dir/sub opened, on deep.txt
    expect(e.focussed()).toBe("dir/sub/deep.txt");

    await e.press(".");
    expect(e.names()).toEqual([
      path.basename(root),
      "dir",
      "sub",
      ".deep",
      "deep.txt",
      ".inner",
      "inner.txt",
      "other",
      "zlast",
    ]);

    await e.press("shift+g", "k", "l"); // other opened, first read now
    expect(e.names().slice(-4)).toEqual(["other", ".x", "x.txt", "zlast"]);

    await e.press(".");
    expect(e.names()).toEqual([
      path.basename(root),
      "dir",
      "sub",
      "deep.txt",
      "inner.txt",
      "other",
      "x.txt",
      "zlast",
    ]);

    await e.press("shift+g", "l"); // zlast opened, first read now
    expect(e.names().slice(-2)).toEqual(["zlast", "z.txt"]);
  });

  test("keeps the focussed item focussed when it stays visible", async () => {
    const root = makeTree({ ".a": "", "b.txt": "", "c.txt": "" });
    const e = driveExplorer(root);
    await e.press("j", "j");
    expect(e.focussed()).toBe("c.txt");

    await e.press(".");
    expect(e.focussed()).toBe("c.txt");
    await e.press("k");
    expect(e.focussed()).toBe("b.txt");

    await e.press(".");
    expect(e.focussed()).toBe("b.txt");
    await e.press("j");
    expect(e.focussed()).toBe("c.txt");
  });

  test("hiding them while one is focussed moves the focus to the nearest visible item above", async () => {
    // Directories come first: .b is between dir and c.txt.
    const root = makeTree({ "dir/": "", ".b": "", "c.txt": "" });
    const e = driveExplorer(root);
    await e.press(".", "j", "j");
    expect(e.focussed()).toBe(".b");

    await e.press(".");

    expect(e.names()).toEqual([path.basename(root), "dir", "c.txt"]);
    expect(e.focussed()).toBe("dir");
  });

  test("hiding them while focussed inside a hidden directory moves the focus above that directory", async () => {
    const root = makeTree({ "dir/.config/inner.txt": "", "dir/a.txt": "" });
    const e = driveExplorer(root);
    await e.press(".", "j", "l", "l");
    expect(e.focussed()).toBe("dir/.config/inner.txt");

    await e.press(".");

    expect(e.names()).toEqual([path.basename(root), "dir", "a.txt"]);
    expect(e.focussed()).toBe("dir");
  });

  test("hiding them scrolls back what now fits on the screen", async () => {
    const root = makeTree({ ".1": "", ".2": "", ".3": "", ".4": "", "z.txt": "" });
    // 4 rows: 3 lines of tree.
    const e = driveExplorer(root, { rows: 4 });
    await e.press(".", "shift+g");
    expect(e.focussed()).toBe("z.txt");
    expect(e.lines()).toHaveLength(3);

    await e.press(".");

    expect(e.focussed()).toBe("z.txt");
    expect(e.lines().map((l) => l.split(" ").pop())).toEqual([
      path.basename(root) + "/",
      "z.txt",
    ]);
  });

  test("J and K stop on hidden files only while they are shown", async () => {
    // Directories first, then files: dir/.x, dir/y.txt, .h, a.txt.
    const root = makeTree({ "dir/.x": "", "dir/y.txt": "", ".h": "", "a.txt": "" });
    const e = driveExplorer(root);
    // dir read while hidden items are hidden, then closed again.
    await e.press("j", "l", "h");
    expect(e.focussed()).toBe("dir");
    await e.press("g", "g");

    await e.press("shift+j");
    expect(e.focussed()).toBe("dir/y.txt");
    await e.press("shift+j");
    expect(e.focussed()).toBe("a.txt");
    await e.press("shift+k");
    expect(e.focussed()).toBe("dir/y.txt");

    await e.press(".", "h", "g", "g"); // dir closed again
    await e.press("shift+j");
    expect(e.focussed()).toBe("dir/.x");
    await e.press("shift+j", "shift+j");
    expect(e.focussed()).toBe(".h");
    await e.press("shift+k");
    expect(e.focussed()).toBe("dir/y.txt");

    await e.press("h", ".", "g", "g"); // dir closed, hidden items hidden
    await e.press("shift+j", "shift+j");
    expect(e.focussed()).toBe("a.txt");
  });
});

describe("reloading from disk with R", () => {
  test("shows a file created on disk after its directory was opened", async () => {
    const root = makeTree({ "dir/a.txt": "", "b.txt": "" });
    const e = driveExplorer(root);
    await e.press("j", "l"); // dir opened
    fs.writeFileSync(path.join(root, "dir/new.txt"), "");
    fs.writeFileSync(path.join(root, "c.txt"), "");
    expect(e.names()).toEqual([path.basename(root), "dir", "a.txt", "b.txt"]);

    await e.press("shift+r");

    expect(e.names()).toEqual([
      path.basename(root),
      "dir",
      "a.txt",
      "new.txt",
      "b.txt",
      "c.txt",
    ]);
  });

  test("drops a file removed on disk, and the focus on it moves to the nearest item above", async () => {
    const root = makeTree({ "dir/a.txt": "", "b.txt": "", "c.txt": "" });
    const e = driveExplorer(root);
    await e.press("j", "l", "j"); // dir opened, on b.txt
    expect(e.focussed()).toBe("b.txt");
    fs.rmSync(path.join(root, "b.txt"));

    await e.press("shift+r");

    expect(e.names()).toEqual([path.basename(root), "dir", "a.txt", "c.txt"]);
    expect(e.focussed()).toBe("dir/a.txt");
    await e.press("j");
    expect(e.focussed()).toBe("c.txt");
  });

  test("keeps opened directories opened, and the focus on the same path", async () => {
    const root = makeTree({
      "dir/sub/deep.txt": "",
      "dir/closed/x.txt": "",
      "dir/inner.txt": "",
      "z.txt": "",
    });
    const e = driveExplorer(root);
    // dir and dir/sub opened, dir/closed opened then closed, on dir/inner.txt.
    await e.press("j", "l", "l", "h", "j", "l", "j");
    expect(e.focussed()).toBe("dir/inner.txt");
    const before = [
      path.basename(root),
      "dir",
      "closed",
      "sub",
      "deep.txt",
      "inner.txt",
      "z.txt",
    ];
    expect(e.names()).toEqual(before);
    fs.writeFileSync(path.join(root, "dir/closed/y.txt"), "");
    fs.writeFileSync(path.join(root, "dir/sub/deeper.txt"), "");

    await e.press("shift+r");

    expect(e.names()).toEqual([
      path.basename(root),
      "dir",
      "closed",
      "sub",
      "deep.txt",
      "deeper.txt",
      "inner.txt",
      "z.txt",
    ]);
    expect(e.focussed()).toBe("dir/inner.txt");
    await e.press("k");
    expect(e.focussed()).toBe("dir/sub/deeper.txt");

    await e.press("k", "k", "k", "l"); // closed opened again: read anew
    expect(e.names().slice(2, 5)).toEqual(["closed", "x.txt", "y.txt"]);
  });

  test("drops an opened directory removed on disk, without an error", async () => {
    const root = makeTree({ "dir/sub/deep.txt": "", "dir/a.txt": "", "z.txt": "" });
    const e = driveExplorer(root);
    await e.press("j", "l", "l"); // dir and dir/sub opened, on deep.txt
    expect(e.focussed()).toBe("dir/sub/deep.txt");
    fs.rmSync(path.join(root, "dir/sub"), { recursive: true });

    await e.press("shift+r");

    expect(e.screenText()).not.toContain("Error");
    expect(e.names()).toEqual([path.basename(root), "dir", "a.txt", "z.txt"]);
    expect(e.focussed()).toBe("dir");
  });

  test("of a root removed on disk leaves it empty, without an error", async () => {
    const root = makeTree({ "a.txt": "" });
    const e = driveExplorer(root);
    await e.press("j");
    fs.rmSync(root, { recursive: true });

    await e.press("shift+r");

    expect(e.screenText()).not.toContain("Error");
    expect(e.names()).toEqual([path.basename(root)]);
    expect(e.focussed()).toBe(".");
  });

  test("R does not open the rename prompt, r does", async () => {
    const root = makeTree({ "a.txt": "" });
    const e = driveExplorer(root);
    await e.press("j", "shift+r");
    expect(e.screenText()).not.toContain("Renaming");

    await e.press("r");
    expect(e.screenText()).toContain("Renaming");
    await e.press("escape");
  });
});

describe("explorer in diff mode", () => {
  test("is built on two temporary directories, without environment variables", async () => {
    const { left, right } = makePair({
      "left/same.txt": "one\n",
      "left/changed.txt": "old\n",
      "right/same.txt": "one\n",
      "right/changed.txt": "new\n",
      "right/added.txt": "added\n",
    });

    const e = driveExplorer(right, { diff: { left, right } });

    expect(e.names()).toEqual(["right", "added.txt", "changed.txt"]);

    await e.press("j", "j");
    expect(e.focussed()).toBe("changed.txt");
  });

  test(". shows the files identical on both sides, and hides them again", async () => {
    const { left, right } = makePair({
      "left/same.txt": "one\n",
      "left/changed.txt": "old\n",
      "right/same.txt": "one\n",
      "right/changed.txt": "new\n",
    });
    const e = driveExplorer(right, { diff: { left, right } });
    expect(e.names()).toEqual(["right", "changed.txt"]);

    await e.press(".");
    expect(e.names()).toEqual(["right", "changed.txt", "same.txt"]);

    await e.press(".");
    expect(e.names()).toEqual(["right", "changed.txt"]);
  });

  test("reads each file pair once, and no file content while the focus moves", async () => {
    const { pair, left, right } = makePair({
      "left/dir/same.txt": "one\n",
      "left/dir/changed.txt": "old\n",
      "left/top.txt": "old\n",
      "right/dir/same.txt": "one\n",
      "right/dir/changed.txt": "new\n",
      "right/dir/added.txt": "added\n",
      "right/top.txt": "new\n",
    });
    const reads = spyOn(fs, "openSync");
    try {
      const readsInPair = () =>
        reads.mock.calls
          .map(([file]) => String(file))
          .filter((file) => file.startsWith(pair));
      const e = driveExplorer(right, { diff: { left, right } });
      await e.press("j", "l"); // dir opened
      expect(e.names()).toEqual(["right", "dir", "added.txt", "changed.txt", "top.txt"]);
      const firstDraw = readsInPair();
      expect(firstDraw.length).toBeGreaterThan(0);
      expect(new Set(firstDraw).size).toBe(firstDraw.length);

      await e.press("j", "j", "k", "k", "k", "j", "j", "j", "shift+g", "k");

      expect(e.focussed()).toBe("dir/changed.txt");
      expect(readsInPair()).toEqual(firstDraw);
    } finally {
      reads.mockRestore();
    }
  });

  test("R compares again, each file pair once, what changed on disk", async () => {
    const { pair, left, right } = makePair({
      "left/dir/sub/same.txt": "one\n",
      "left/dir/sub/changed.txt": "old\n",
      "left/dir/later.txt": "one\n",
      "right/dir/sub/same.txt": "one\n",
      "right/dir/sub/changed.txt": "new\n",
      "right/dir/later.txt": "one\n",
    });
    const e = driveExplorer(right, { diff: { left, right } });
    await e.press("j", "l", "l"); // dir and dir/sub opened
    expect(e.names()).toEqual(["right", "dir", "sub", "changed.txt"]);
    fs.writeFileSync(path.join(right, "dir/later.txt"), "two\n");
    const reads = spyOn(fs, "openSync");
    try {
      await e.press("shift+r");

      expect(e.names()).toEqual(["right", "dir", "sub", "changed.txt", "later.txt"]);
      const readsInPair = reads.mock.calls
        .map(([file]) => String(file))
        .filter((file) => file.startsWith(pair));
      expect(readsInPair.length).toBeGreaterThan(0);
      expect(new Set(readsInPair).size).toBe(readsInPair.length);
    } finally {
      reads.mockRestore();
    }
  });

  test("hides a directory where nothing differs, shows one with a changed or right-only file", async () => {
    const { left, right } = makePair({
      "left/same/a.txt": "one\n",
      "left/same/deep/b.txt": "two\n",
      "left/changed/a.txt": "one\n",
      "left/changed/deep/b.txt": "old\n",
      "left/added/a.txt": "one\n",
      "right/same/a.txt": "one\n",
      "right/same/deep/b.txt": "two\n",
      "right/changed/a.txt": "one\n",
      "right/changed/deep/b.txt": "new\n",
      "right/added/a.txt": "one\n",
      "right/added/new.txt": "new\n",
      "right/only/a.txt": "one\n",
    });
    const e = driveExplorer(right, { diff: { left, right } });

    expect(e.names()).toEqual(["right", "added", "changed", "only"]);

    await e.press("j", "l", "j", "l", "l"); // added and changed/deep opened
    expect(e.names()).toEqual([
      "right",
      "added",
      "new.txt",
      "changed",
      "deep",
      "b.txt",
      "only",
    ]);

    await e.press(".");
    expect(e.names()).toContain("same");
  });

  test("shows a directory where a file was deleted on the right", () => {
    const { left, right } = makePair({
      "left/dir/a.txt": "one\n",
      "left/dir/gone.txt": "gone\n",
      "right/dir/a.txt": "one\n",
    });

    const e = driveExplorer(right, { diff: { left, right } });

    expect(e.names()).toEqual(["right", "dir"]);
  });

  describe("a file or directory deleted by the change, only on the left", () => {
    test("appears at its sorted place among the right-hand items", () => {
      const { left, right } = makePair({
        "left/b-gone.txt": "old\n",
        "left/a.txt": "old\n",
        "left/c.txt": "old\n",
        "right/a.txt": "new\n",
        "right/c.txt": "new\n",
        "right/dir/x.txt": "x\n",
      });

      const e = driveExplorer(right, { diff: { left, right } });

      expect(e.names()).toEqual(["right", "dir", "a.txt", "b-gone.txt", "c.txt"]);
    });

    test("a directory appears, opens, and lists everything under it as deleted", async () => {
      const { left, right } = makePair({
        "left/kept.txt": "old\n",
        "left/olddir/a.txt": "a\n",
        "left/olddir/sub/b.txt": "b\n",
        "left/zdir/same.txt": "one\n",
        "right/kept.txt": "new\n",
        "right/zdir/same.txt": "one\n",
      });
      const e = driveExplorer(right, { diff: { left, right } });
      expect(e.names()).toEqual(["right", "olddir", "kept.txt"]);
      expect(e.lines()[1]).toEndWith("olddir/ (deleted)");

      await e.press("j", "l", "l"); // olddir and olddir/sub opened

      expect(e.names()).toEqual(["right", "olddir", "sub", "b.txt", "a.txt", "kept.txt"]);
      expect(e.lines().slice(1, 5).map((line) => line.trim())).toEqual([
        expect.stringMatching(/ olddir\/ \(deleted\)$/),
        expect.stringMatching(/ sub\/ \(deleted\)$/),
        expect.stringMatching(/ b\.txt \(deleted\)$/),
        expect.stringMatching(/ a\.txt \(deleted\)$/),
      ]);
      expect(e.lines()[5]).not.toContain("deleted");
      expect(e.focussed()).toBe("../left/olddir/sub/b.txt");
    });

    test("return hands its left-hand path to the file opener", async () => {
      const { left, right } = makePair({
        "left/gone.txt": "old\n",
        "left/olddir/a.txt": "a\n",
        "right/kept.txt": "new\n",
      });
      const e = driveExplorer(right, { diff: { left, right } });
      expect(e.names()).toEqual(["right", "olddir", "gone.txt", "kept.txt"]);

      await e.press("j", "j", "return", "k", "l", "return");

      expect(e.selected).toEqual(["../left/gone.txt", "../left/olddir/a.txt"]);
    });

    describe("refuses, with a message, and changes nothing:", () => {
      function withOneDeletedFile() {
        const { left, right } = makePair({
          "left/gone.txt": "old\n",
          "right/kept.txt": "new\n",
        });
        const e = driveExplorer(right, { diff: { left, right } });
        return { e, left, right };
      }

      test("r, the rename", async () => {
        const { e, left, right } = withOneDeletedFile();
        await e.press("j");
        expect(e.focussed()).toBe("../left/gone.txt");

        await e.press("r");
        await until(() => e.screenText().includes("deleted"), "the message");

        expect(e.screenText()).toContain('"gone.txt" was deleted by the change: it cannot be renamed');
        expect(e.screenText()).not.toContain("Renaming");
        await e.type("x");
        await e.press("return");
        expect(fs.readdirSync(left)).toEqual(["gone.txt"]);
        expect(fs.readdirSync(right)).toEqual(["kept.txt"]);
        expect(e.names()).toEqual(["right", "gone.txt", "kept.txt"]);
        expect(e.focussed()).toBe("../left/gone.txt");
      });

      test("d, the delete", async () => {
        const { e, left } = withOneDeletedFile();
        await e.press("j", "d");
        await until(() => e.screenText().includes("deleted"), "the message");

        expect(e.screenText()).toContain('"gone.txt" was deleted by the change: it cannot be deleted');
        expect(e.screenText()).not.toContain("Delete ?");
        expect(e.trashed).toEqual([]);
        expect(fs.readdirSync(left)).toEqual(["gone.txt"]);
        expect(e.names()).toEqual(["right", "gone.txt", "kept.txt"]);
      });

      test("ga and gd, the git add and restore, on a file or a directory", async () => {
        const { left, right } = makePair({
          "left/olddir/a.txt": "a\n",
          "left/gone.txt": "old\n",
          "right/kept.txt": "new\n",
        });
        const e = driveExplorer(right, { diff: { left, right } });

        await e.press("j", "j", "g", "a");
        expect(e.screenText()).toContain('"gone.txt" was deleted by the change: it cannot be added to git');
        await e.press("g", "d");
        expect(e.screenText()).toContain('"gone.txt" was deleted by the change: it cannot be removed from the staged files');
        await e.press("k", "g", "a");
        expect(e.screenText()).toContain('"olddir" was deleted by the change: it cannot be added to git');

        expect(e.screenText()).not.toContain("Added to git");
        expect(e.screenText()).not.toContain("Removed from staged files");
        expect(e.screenText()).not.toContain("Error");
      });
    });

    test("a renamed directory lists the deleted items of its new name, not of its old one", async () => {
      const { left, right } = makePair({
        "left/foo/gone.txt": "old\n",
        "left/foo/kept.txt": "old\n",
        "left/bar/was-in-bar.txt": "old\n",
        "right/foo/kept.txt": "new\n",
      });
      const e = driveExplorer(right, { diff: { left, right } });
      await e.press("j", "j", "l", "k"); // foo opened, focussed
      expect(e.names()).toEqual(["right", "bar", "foo", "gone.txt", "kept.txt"]);
      expect(e.focussed()).toBe("foo");

      await e.press("r", "ctrl+u");
      await e.type("bar");
      await e.press("return");
      await until(() => e.focussed() === "bar", "the rename");

      // The deleted "bar" is the renamed directory's counterpart now, and
      // "foo" is only on the left.
      expect(e.names()).toEqual(["right", "bar", "kept.txt", "was-in-bar.txt", "foo"]);
      expect(e.lines()[4]).toEndWith("foo/ (deleted)");
      await e.press("j", "j", "return");
      expect(e.selected).toEqual(["../left/bar/was-in-bar.txt"]);
      expect(fs.existsSync(path.join(right, e.selected[0]))).toBe(true);
    });

    test("a file renamed onto a deleted one's name takes its place", async () => {
      const { left, right } = makePair({
        "left/gone.txt": "old\n",
        "right/kept.txt": "new\n",
      });
      const e = driveExplorer(right, { diff: { left, right } });
      await e.press("j", "j");
      expect(e.focussed()).toBe("kept.txt");

      await e.press("r", "ctrl+u");
      await e.type("gone.txt");
      await e.press("return");
      await until(() => e.focussed() === "gone.txt", "the rename");

      expect(e.names()).toEqual(["right", "gone.txt"]);
      expect(e.lines()[1]).not.toContain("deleted");
    });

    test("J, K and search stop on it like on any other file", async () => {
      const { left, right } = makePair({
        "left/a.txt": "old\n",
        "left/b-gone.txt": "old\n",
        "left/olddir/inner.txt": "old\n",
        "right/a.txt": "new\n",
        "right/c.txt": "new\n",
      });
      const e = driveExplorer(right, { diff: { left, right } });

      await e.press("shift+j");
      expect(e.focussed()).toBe("../left/olddir/inner.txt");
      await e.press("shift+j", "shift+j");
      expect(e.focussed()).toBe("../left/b-gone.txt");
      await e.press("shift+j");
      expect(e.focussed()).toBe("c.txt");
      await e.press("shift+k");
      expect(e.focussed()).toBe("../left/b-gone.txt");
      await e.press("shift+k", "shift+k");
      expect(e.focussed()).toBe("../left/olddir/inner.txt");

      await e.press("g", "g", "/");
      await e.type("gone");
      await e.press("return");
      await until(() => e.focussed() === "../left/b-gone.txt", "the search to jump");
      await e.press("n");
      expect(e.focussed()).toBe("../left/b-gone.txt");
      await e.press("/");
      await e.type("inner");
      await e.press("return");
      await until(() => e.focussed() === "../left/olddir/inner.txt", "the search to jump");
    });

    test("is drawn marked as deleted, in red and struck through; the others are not", async () => {
      const { left, right } = makePair({
        "left/gone.txt": "old\n",
        "left/kept.txt": "old\n",
        "right/kept.txt": "new\n",
      });
      const coloured = kl.enabled;
      kl.enabled = true;
      try {
        const e = driveExplorer(right, { diff: { left, right } });
        expect(e.names()).toEqual(["right", "gone.txt", "kept.txt"]);

        expect(e.lines()[1]).toEndWith("gone.txt (deleted)");
        expect(e.lines()[2]).toEndWith("kept.txt");
        /** The code that starts a style. */
        const opening = (style: (text: string) => string) =>
          style("x").split("x")[0];
        const drawn = e.explorer.lines();
        expect(drawn[1]).toContain(opening(kl.red));
        expect(drawn[1]).toContain(kl.strikethrough("gone.txt"));
        expect(drawn[2]).not.toContain(opening(kl.strikethrough));
        expect(drawn[2]).not.toContain("deleted");

        // Focussed, it stays marked, and underlined like any other.
        await e.press("j");
        expect(e.lines()[1]).toEndWith("gone.txt (deleted)");
        expect(e.explorer.lines()[1]).toContain(opening(kl.underline));
      } finally {
        kl.enabled = coloured;
      }
    });
  });

  test("shows a file that cannot be read, or is not text, without an error", () => {
    const { left, right } = makePair({
      "left/locked.txt": "one\n",
      "right/locked.txt": "one\n",
      "right/same.txt": "one\n",
      "left/same.txt": "one\n",
    });
    // Both decode to the same replacement characters, but are not the same.
    fs.writeFileSync(path.join(left, "binary.bin"), Buffer.from([0xff, 0x01]));
    fs.writeFileSync(path.join(right, "binary.bin"), Buffer.from([0xfe, 0x01]));
    fs.writeFileSync(path.join(left, "copy.bin"), Buffer.from([0xff, 0x01]));
    fs.writeFileSync(path.join(right, "copy.bin"), Buffer.from([0xff, 0x01]));
    fs.chmodSync(path.join(right, "locked.txt"), 0);

    const e = driveExplorer(right, { diff: { left, right } });

    expect(e.names()).toEqual(["right", "binary.bin", "locked.txt"]);
  });

  test("compares files too long to be read in one go like any other", () => {
    // Characters of three bytes, shifted by the whitespace: they are cut at
    // different places on the two sides.
    const line = "€".repeat(99);
    const unix = (line + "\n").repeat(10_000);
    const spaced = " " + (line + " \r\n").repeat(10_000);
    const { left, right } = makePair({
      "left/reindented.txt": unix,
      "right/reindented.txt": spaced,
      "left/end-changed.txt": unix + "a",
      "right/end-changed.txt": spaced + "b",
      "left/longer.txt": unix,
      "right/longer.txt": unix + "more",
    });
    for (const [side, text] of [[left, unix], [right, spaced]] as const) {
      fs.writeFileSync(
        path.join(side, "cut-character.bin"),
        Buffer.concat([Buffer.from(text), Buffer.from([0xe2, 0x82])])
      );
    }

    const e = driveExplorer(right, { diff: { left, right } });

    expect(e.names()).toEqual([
      "right",
      "cut-character.bin",
      "end-changed.txt",
      "longer.txt",
    ]);
  });

  test("the same directories outside diff mode show every file", () => {
    const pair = makeTree({
      "left/same.txt": "one\n",
      "right/same.txt": "one\n",
      "right/changed.txt": "new\n",
    });

    const e = driveExplorer(path.join(pair, "right"));

    expect(e.names()).toEqual(["right", "changed.txt", "same.txt"]);
  });

  test("outside diff mode, only dotfiles are hidden, and no file content is read", async () => {
    const root = makeTree({ "dir/a.txt": "a", ".hidden": "h", "b.txt": "b" });
    const reads = spyOn(fs, "openSync");
    try {
      const e = driveExplorer(root);
      await e.press("j", "l", "j", "k", "k");

      expect(e.names()).toEqual([path.basename(root), "dir", "a.txt", "b.txt"]);
      expect(
        reads.mock.calls.filter(([file]) => String(file).startsWith(root))
      ).toEqual([]);
    } finally {
      reads.mockRestore();
    }
  });

  test("a renamed file is compared again, with its new name", async () => {
    const { left, right } = makePair({
      "left/dir/same.txt": "one\n",
      "left/dir/changed.txt": "old\n",
      "right/dir/same.txt": "one\n",
      "right/dir/changed.txt": "new\n",
    });
    const e = driveExplorer(right, { diff: { left, right } });
    await e.press("j", "l"); // dir opened: same.txt compared, hidden
    expect(e.names()).toEqual(["right", "dir", "changed.txt"]);
    await e.press(".", "j"); // shown, focussed
    expect(e.focussed()).toBe("dir/same.txt");

    await e.press("r", "ctrl+u");
    await e.type("renamed.txt");
    await e.press("return");
    await until(() => e.focussed() === "dir/renamed.txt", "the rename");
    await e.press(".");

    // same.txt is now only on the left: deleted.
    expect(e.names()).toEqual(["right", "dir", "changed.txt", "renamed.txt", "same.txt"]);
    expect(e.lines()[4]).toEndWith("same.txt (deleted)");
  });

  test("compares a root below the side, even one named like ..sub", () => {
    const { left, right } = makePair({
      "left/..sub/same.txt": "one\n",
      "left/..sub/changed.txt": "old\n",
      "right/..sub/same.txt": "one\n",
      "right/..sub/changed.txt": "new\n",
    });

    const e = driveExplorer(path.join(right, "..sub"), { diff: { left, right } });

    expect(e.names()).toEqual(["..sub", "changed.txt"]);
  });

  test("identical files stay hidden under a renamed root, read again", async () => {
    const { left, right } = makePair({
      "left/dir/same.txt": "one\n",
      "left/dir/changed.txt": "old\n",
      "right/dir/same.txt": "one\n",
      "right/dir/changed.txt": "new\n",
    });
    const e = driveExplorer(right, { diff: { left, right } });
    await e.press("r", "ctrl+u");
    await e.type("moved");
    await e.press("return");
    await until(() => e.names()[0] === "moved", "the rename");

    await e.press("shift+r", "j", "l");

    expect(e.names()).toEqual(["moved", "dir", "changed.txt"]);
  });
});

describe("jumping with ctrl+p", () => {
  test("to a file in closed directories opens them and focusses it", async () => {
    const root = makeTree({
      "dir/deep/target.txt": "t",
      "dir/other.txt": "o",
      "a.txt": "a",
    });
    const e = driveExplorer(root, {
      pick: () => path.join(root, "dir/deep/target.txt"),
    });

    await e.press("ctrl+p");
    await until(() => e.focussed() !== ".", "the jump");

    expect(e.focussed()).toBe("dir/deep/target.txt");
    expect(e.names()).toEqual([
      path.basename(root),
      "dir",
      "deep",
      "target.txt",
      "other.txt",
      "a.txt",
    ]);
  });

  test("searches the directory the focussed item is in", async () => {
    const root = makeTree({ "dir/inner.txt": "i", "a.txt": "a" });
    const e = driveExplorer(root);

    await e.press("j", "l", "ctrl+p");

    expect(e.searches).toEqual(["dir"]);
  });

  test("on the root searches inside the root, not above it", async () => {
    const root = makeTree({ "a.txt": "a" });
    const e = driveExplorer(root);

    await e.press("ctrl+p");

    expect(e.searches).toEqual([""]);
  });

  test("cancelled, or with a finder that failed to start, leaves focus and tree unchanged", async () => {
    const root = makeTree({ "dir/inner.txt": "i", "a.txt": "a" });
    const e = driveExplorer(root, { pick: () => null });
    await e.press("j", "j");
    const linesBefore = e.lines();

    await e.press("ctrl+p");
    await until(() => e.searches.length > 0, "the finder");
    await settle();

    expect(e.focussed()).toBe("a.txt");
    expect(e.lines()).toEqual(linesBefore);
  });

  test("to a path relative to the directory searched", async () => {
    const root = makeTree({ "dir/sub/target.txt": "t" });
    const e = driveExplorer(root, { pick: () => "sub/target.txt" });

    await e.press("j", "l", "ctrl+p");
    await until(() => e.focussed() !== "dir", "the jump");

    expect(e.focussed()).toBe("dir/sub/target.txt");
  });

  test.each([".config/app/settings.txt", "dir/.secret"])(
    "to a hidden path, %s, shows hidden files and focusses it",
    async (picked) => {
      const root = makeTree({
        ".config/app/settings.txt": "s",
        "dir/.secret": "s",
        "a.txt": "a",
      });
      const e = driveExplorer(root, { pick: () => path.join(root, picked) });

      await e.press("ctrl+p");
      await until(() => e.focussed() !== ".", "the jump");

      expect(e.focussed()).toBe(picked);
      expect(e.explorer.shouldShowHidden).toBe(true);
      expect(e.names()).toContain(".config");
    }
  );

  test("to a file that is not hidden, under a root named with a dot, keeps hidden files hidden", async () => {
    const root = path.join(makeTree({ ".dotroot/dir/a.txt": "a" }), ".dotroot");
    const e = driveExplorer(root, { pick: () => path.join(root, "dir/a.txt") });

    await e.press("ctrl+p");
    await until(() => e.focussed() !== ".", "the jump");

    expect(e.focussed()).toBe("dir/a.txt");
    expect(e.explorer.shouldShowHidden).toBe(false);
  });

  test.each([
    ["in another tree", (_root: string, other: string) => path.join(other, "dir/inner.txt")],
    ["beside the root, by ..", (root: string, other: string) => path.join(root, "..", path.basename(other), "dir/inner.txt")],
    ["the filesystem root", () => "/"],
    ["not on disk", (root: string) => path.join(root, "dir/missing.txt")],
    ["under a file", (root: string) => path.join(root, "a.txt/under-a-file")],
  ])("to a path outside the root or not in the tree, %s, does nothing", async (_case, pickedIn) => {
    const root = makeTree({ "dir/inner.txt": "i", "a.txt": "a" });
    const other = makeTree({ "dir/inner.txt": "o" });
    const e = driveExplorer(root, { pick: () => pickedIn(root, other) });
    await e.press("j", "j");
    const linesBefore = e.lines();

    await e.press("ctrl+p");
    await until(() => e.searches.length > 0, "the finder");
    await settle();

    expect(e.focussed()).toBe("a.txt");
    expect(e.lines()).toEqual(linesBefore);
  });

  test("in diff mode, from a deleted item, searches the right side, and jumps there", async () => {
    const { left, right } = makePair({
      "left/dir/gone/old.txt": "old\n",
      "left/dir/changed.txt": "old\n",
      "right/dir/changed.txt": "new\n",
      "right/dir/sub/added.txt": "new\n",
    });
    const e = driveExplorer(right, {
      diff: { left, right },
      pick: () => path.join(right, "dir/sub/added.txt"),
    });
    await e.press("j", "l", "l"); // dir/gone/old.txt, both deleted
    expect(e.explorer.currentFile?.deleted).toBe(true);
    expect(e.explorer.currentFile?.name).toBe("old.txt");

    await e.press("ctrl+p");
    await until(() => e.focussed() === "dir/sub/added.txt", "the jump");

    expect(e.searches).toEqual(["dir"]);
  });
});

describe("the floating fuzzy finder", () => {
  /**
   * Runs the finder on `searchDirPath` with stand-ins for wezterm (runs the
   * command it is given, no window) and fzf (picks the first line containing
   * `pick`, or cancels when there is none), and the repo's listfiles.sh.
   */
  async function runFinder(
    searchDirPath: string,
    opts: { pick?: string; terminal?: "missing" | "failing" } = {}
  ) {
    const bin = makeTree({
      wezterm:
        '#!/usr/bin/env bash\n[ "$1" = start ] || exit 2\n' +
        'while [ "$1" != "-e" ]; do shift; done; shift\nexec "$@"\n',
      "wezterm-failing": "#!/usr/bin/env bash\nexit 1\n",
      fzf:
        '#!/usr/bin/env bash\ncat > "$FZF_INPUT"\n' +
        '[ -n "$FZF_PICK" ] || exit 130\n' +
        'grep -F -m1 -- "$FZF_PICK" "$FZF_INPUT" || exit 1\n',
      pwned: '#!/usr/bin/env bash\ntouch "$PWNED_MARKER"\n',
    });
    for (const name of fs.readdirSync(bin)) {
      fs.chmodSync(path.join(bin, name), 0o755);
    }
    const tmpDir = makeTree({});
    const terminal = {
      missing: path.join(bin, "no-such-terminal"),
      failing: path.join(bin, "wezterm-failing"),
      ok: path.join(bin, "wezterm"),
    }[opts.terminal ?? "ok"];
    const picked = await pickInFloatingFinder(searchDirPath, {
      terminal,
      tmpDir,
      env: {
        ...process.env,
        PATH: [bin, import.meta.dir, process.env.PATH].join(":"),
        FZF_INPUT: path.join(bin, "fzf-input"),
        FZF_PICK: opts.pick ?? "",
        PWNED_MARKER: path.join(bin, "pwned-marker"),
      },
    });
    const listed = fs.existsSync(path.join(bin, "fzf-input"))
      ? fs.readFileSync(path.join(bin, "fzf-input"), "utf8").split("\n")
      : [];
    return {
      picked,
      listed: listed.filter(Boolean).sort(),
      commandRan: fs.existsSync(path.join(bin, "pwned-marker")),
      leftInTmp: fs.readdirSync(tmpDir),
    };
  }

  test("lists the files of a directory whose name has a space, and hands back the one picked", async () => {
    const root = makeTree({
      "my dir/a.txt": "a",
      "my dir/sub/b.txt": "b",
      "other.txt": "o",
    });
    const dir = path.join(root, "my dir");

    const run = await runFinder(dir, { pick: "b.txt" });

    expect(run.listed).toEqual([
      path.join(dir, "a.txt"),
      path.join(dir, "sub/b.txt"),
    ]);
    expect(run.picked).toBe(path.join(dir, "sub/b.txt"));
    expect(run.leftInTmp).toEqual([]);
  });

  test("runs no command named in the directory's name", async () => {
    const name = `a $(pwned); pwned; \`pwned\` 'q' "b"`;
    const root = makeTree({ [name + "/a.txt"]: "a" });
    const dir = path.join(root, name);

    const run = await runFinder(dir, { pick: "a.txt" });

    expect(run.commandRan).toBe(false);
    expect(run.listed).toEqual([path.join(dir, "a.txt")]);
    expect(run.picked).toBe(path.join(dir, "a.txt"));
  });

  test("cancelled, hands back nothing and leaves no temporary file", async () => {
    const root = makeTree({ "a.txt": "a" });

    const run = await runFinder(root);

    expect(run.listed).toEqual([path.join(root, "a.txt")]);
    expect(run.picked).toBeNull();
    expect(run.leftInTmp).toEqual([]);
  });

  test.each(["missing", "failing"] as const)(
    "whose terminal is %s, hands back nothing and leaves no temporary file",
    async (terminal) => {
      const root = makeTree({ "a.txt": "a" });

      const run = await runFinder(root, { pick: "a.txt", terminal });

      expect(run.listed).toEqual([]);
      expect(run.picked).toBeNull();
      expect(run.leftInTmp).toEqual([]);
    }
  );
});

describe("loading the explorer from a test", () => {
  test("starts no keyboard listening and draws nothing", () => {
    const root = makeTree({ "a.txt": "a" });
    const write = spyOn(process.stdout, "write");
    const clear = spyOn(console, "clear");
    try {
      const explorer = new Explorer({ rootDirPath: root });

      expect(explorer.currentFile?.path).toBe(root);
      expect(explorer.lines()).toHaveLength(2);
      expect(Keyboard.getInstance().listening).toBe(false);
      expect(Keyboard.getInstance().subscriptions).toHaveLength(0);
      expect(process.stdin.listenerCount("data")).toBe(0);
      expect(write).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      clear.mockRestore();
    }
  });
});

describe("following the terminal's size", () => {
  /** The last word of each line: the item's name. */
  const shownNames = (e: DrivenExplorer) =>
    e.lines().map((line) => line.split(" ").pop());
  /** What was drawn since the last clear, line by line. */
  const drawnLines = (e: DrivenExplorer) =>
    e.screenText().split("\n").slice(0, -1).map((line) => line.trimEnd());

  test("after the terminal shrinks, the tree is drawn again at its new height, with the focus in it, without a key", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "", "c.txt": "", "d.txt": "", "e.txt": "" });
    const e = driveExplorer(root, { rows: 10 });
    await e.press("j", "j", "j", "j"); // d.txt, 5th line of 6
    expect(e.lines()).toHaveLength(6);

    e.resize({ rows: 4 });

    // 3 lines of tree, the last row stays free.
    expect(drawnLines(e)).toEqual(e.lines());
    expect(shownNames(e)).toEqual(["b.txt", "c.txt", "d.txt"]);
    expect(e.focussed()).toBe("d.txt");
  });

  test("after the terminal grows, the lines scrolled off that now fit are drawn again", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "", "c.txt": "", "d.txt": "", "e.txt": "" });
    const e = driveExplorer(root, { rows: 3 });
    await e.press("shift+g");
    expect(shownNames(e)).toEqual(["d.txt", "e.txt"]);

    e.resize({ rows: 10 });

    expect(drawnLines(e)).toHaveLength(6);
    expect(drawnLines(e)[0]).toEndWith(path.basename(root) + "/");
    expect(e.focussed()).toBe("e.txt");
  });

  test("closing a long directory with h scrolls back what now fits", async () => {
    const root = makeTree({
      "dir/1.txt": "", "dir/2.txt": "", "dir/3.txt": "", "dir/4.txt": "", "dir/5.txt": "",
      "a.txt": "",
    });
    const e = driveExplorer(root, { rows: 4 });
    await e.press("j", "l", "shift+g"); // a.txt, under the opened dir
    expect(shownNames(e)).toEqual(["4.txt", "5.txt", "a.txt"]);

    await e.press("k", "h"); // dir closed, from inside it

    expect(e.focussed()).toBe("dir");
    expect(e.lines()).toHaveLength(3);
    expect(shownNames(e)).toEqual([path.basename(root) + "/", "dir/", "a.txt"]);
  });

  const LONG_NAME = "a-very-long-name-that-goes-on-and-on.txt";
  /** The icon of an item one level down: after the 4 columns of indentation. */
  const iconOf = (line: string) => [...line][4];
  /** The line of an item one level down showing that icon, then `text`. */
  const childLine = (icon: string, text: string) => "┆   " + icon + " " + text;

  test("a line too long for the terminal is cut to its width, ending on a mark", async () => {
    const root = makeTree({ [LONG_NAME]: "", "short.txt": "" });
    const e = driveExplorer(root, { columns: 30 });
    const icon = iconOf(e.lines()[1]);

    const [, long, short] = e.lines();

    // 4 of indentation, the icon and a space, then the name.
    expect(long).toBe(childLine(icon, "a-very-long-name-that-g…"));
    expect([...long]).toHaveLength(30);
    expect(short).toBe(childLine(icon, "short.txt"));
  });

  test("a line exactly as wide as the terminal is not cut", async () => {
    // 6 columns before the name, 27 of name, then the space after it.
    const root = makeTree({ "fits-exactly-in-the-row.txt": "" });
    const e = driveExplorer(root, { columns: 34 });

    expect(e.lines()[1]).toEndWith(" fits-exactly-in-the-row.txt");
  });

  test("the cut counts accents as one column, combining marks as none, and an emoji as two", async () => {
    const name = "ééééé" + "e\u0301e\u0301" + "🎉🎉🎉🎉🎉" + ".txt";
    const root = makeTree({ [name]: "" });
    const e = driveExplorer(root, { columns: 20 });
    const icon = iconOf(e.lines()[1]);

    // 14 columns for the name: 13 kept, the mark in the last one.
    expect(e.lines()[1]).toBe(
      childLine(icon, "ééééé" + "e\u0301e\u0301" + "🎉🎉🎉" + "…")
    );
  });

  test("a cut line keeps its colour codes whole, shows the search highlight on what is left, and resets the style at its end", async () => {
    const root = makeTree({ [LONG_NAME]: "" });
    const coloured = kl.enabled;
    kl.enabled = true;
    try {
      const e = driveExplorer(root, { columns: 30 });
      const icon = iconOf(e.lines()[1]);
      await e.press("/");
      await e.type("that-goes");
      await e.press("return");
      await until(() => e.focussed() !== ".", "the search to jump");

      const cut = e.explorer.lines()[1];

      expect(stripAnsi(cut)).toBe(childLine(icon, "a-very-long-name-that-g…"));
      // Nothing left of a code once the whole ones are taken out.
      expect(stripAnsi(cut)).not.toContain("\x1B");
      expect(cut).toEndWith("…\x1B[0m");
      /** The code that starts a style. */
      const opening = (style: (text: string) => string) => style("x").split("x")[0];
      expect(cut).toContain(opening(kl.bgYellow) + "that-g");
      expect(cut).toContain(opening(kl.underline));
    } finally {
      kl.enabled = coloured;
    }
  });

  test("after the terminal narrows, the lines are cut to the new width", async () => {
    const root = makeTree({ [LONG_NAME]: "" });
    const e = driveExplorer(root, { columns: 80 });
    expect(e.lines()[1]).toEndWith("on-and-on.txt");

    e.resize({ columns: 20 });

    expect(drawnLines(e)[1]).toEndWith(" a-very-long-n…");
    expect([...drawnLines(e)[1]]).toHaveLength(20);
  });

  test("a resize while a prompt is open leaves the prompt on screen, and the tree comes back at the new size after it", async () => {
    const root = makeTree({ "a.txt": "", "b.txt": "", "c.txt": "" });
    const e = driveExplorer(root, { rows: 10 });
    await e.press("/");
    expect(e.screenText()).toStartWith("/");

    e.resize({ rows: 3 });

    expect(e.screenText()).toStartWith("/");
    await e.press("escape");
    await until(() => e.screenText().includes(".txt"), "the tree to come back");
    expect(drawnLines(e)).toHaveLength(2);
  });
});

describe("naming keys, as the help and the explorer do", () => {
  test.each([
    ["😀", "😀"],
    ["shift+😀", "Shift+😀"],
    ["é", "é"],
    ["return", "Return"],
    ["ctrl+p", "Ctrl+P"],
  ])("%s is named %s: a character, however long, is not a named key", (sent, expected) => {
    expect(keyLabel(parseKey(sent))).toBe(expected);
  });
});

describe("the help screen, on ?", () => {
  /** The help's lines, each as "<keys> .... <what they do>", without colours. */
  async function helpLines(): Promise<string[]> {
    const e = driveExplorer(makeTree({ "a.txt": "a" }));
    await e.press("?");
    const text = e.screenText();
    e.explorer.destroy();
    return text.split("\n");
  }

  /** What the help says a key does, from its line. */
  function describedAs(lines: string[], keys: string): string | undefined {
    const line = lines.find((l) => l.startsWith(keys + " "));
    return line?.replace(/^\S+(?: \/ \S+)* \.+ /, "");
  }

  test("gd reads as unstaging the file, ga as adding it", async () => {
    const lines = await helpLines();
    expect(describedAs(lines, "gd")).toMatch(/unstage/i);
    expect(describedAs(lines, "gd")).not.toMatch(/git add/);
    expect(describedAs(lines, "ga")).toMatch(/git add/);
  });

  test("lists gs, r, d, J, K, Ctrl+P, . and R with what they do", async () => {
    const lines = await helpLines();
    expect(describedAs(lines, "gs")).toMatch(/git status/);
    expect(describedAs(lines, "r")).toMatch(/rename/i);
    expect(describedAs(lines, "d")).toMatch(/trash/i);
    expect(describedAs(lines, "J")).toMatch(/next file/i);
    expect(describedAs(lines, "K")).toMatch(/previous file/i);
    expect(describedAs(lines, "Ctrl+P")).toMatch(/fuzzy/i);
    expect(describedAs(lines, ".")).toMatch(/hidden/i);
    expect(describedAs(lines, "R")).toMatch(/reload/i);
  });

  test("has none of the old typos", async () => {
    const text = (await helpLines()).join("\n");
    expect(text).not.toContain("cusrsor");
  });
});

describe("the help and the keys the explorer answers to", () => {
  /**
   * The keys that start a two-key one: alone, they only wait for the second.
   * A new one goes here, by hand: else, the test sees it only if it shows
   * something while it waits, and then as a key on its own.
   */
  const PREFIXES = ["g"];

  /**
   * Every key a terminal sends, decoded as the keyboard decodes it: each
   * byte (control ones are Ctrl+letters) alone and after Alt, an accented
   * letter, and the arrows, function keys and the like.
   */
  function everyKey(): Key[] {
    const keys: Key[] = [];
    for (let byte = 1; byte < 128; byte++) {
      keys.push(...decodeKeys(Uint8Array.of(byte)));
      if (byte !== 27) keys.push(...decodeKeys(Uint8Array.of(27, byte)));
    }
    keys.push(...decodeKeys(Buffer.from("é")));
    const sequences = [
      "[A", "[B", "[C", "[D", "[H", "[F", "[Z", "[3~", "[5~", "[6~", "[M",
      "OP", "OQ", "OR", "OS", "[15~", "[17~", "[18~", "[19~", "[20~", "[21~",
      "[23~", "[24~", "[1;2A", "[1;5B", "[1;3C",
    ];
    for (const sequence of sequences) {
      keys.push(...decodeKeys(Buffer.from("\x1b" + sequence)));
    }
    const byLabel = new Map(keys.map((key) => [keyLabel(key), key]));
    return [...byLabel.values()];
  }

  /**
   * A tree taller than the screen, with a hidden file, and a file put on disk
   * after it was read: what lets j, z, ., R... show they did something.
   */
  function makeProbedTree() {
    const files: Record<string, string> = {
      ".hidden": "",
      "d1/in.txt": "",
      "d2/in.txt": "",
    };
    for (let i = 1; i <= 12; i++) files[`f${String(i).padStart(2, "0")}.txt`] = "";
    return makeTree(files);
  }

  /**
   * Whether sending those keys changes anything the user or the program can
   * see: the tree, the focus, the screen, a file opened, a quit, a trash, a
   * search, a copy, a git command. From the root, on a fresh tree, or from a
   * file in the middle of a scrolled tree with a search done.
   */
  async function changesSomething(
    root: string,
    from: "root" | "middle",
    keys: Key[]
  ): Promise<boolean> {
    const e = driveExplorer(root, { rows: 8 });
    if (from === "middle") {
      e.explorer.lastSearchRx = /^f/;
      e.explorer.jumpTo(path.join(root, "f06.txt"));
      e.explorer.draw();
    }
    const addedOnDisk = path.join(root, "new-on-disk.txt");
    fs.writeFileSync(addedOnDisk, "");
    const snapshot = () =>
      JSON.stringify([
        e.focussed(),
        e.names(),
        e.lines(),
        e.screenText(),
        e.selected,
        e.quits,
        e.trashed,
        e.searches,
        e.copied,
        e.gitRuns,
      ]);
    try {
      const before = snapshot();
      await e.press(...keys);
      // What a key starts and the fakes answer at once (git, the finder).
      await settle(0);
      return snapshot() !== before;
    } finally {
      e.explorer.destroy();
      fs.rmSync(addedOnDisk);
    }
  }

  test("every key that changes something is in the help, and nothing else", async () => {
    const root = makeProbedTree();
    const keys = everyKey();
    const answered = new Set<string>();
    for (const from of ["root", "middle"] as const) {
      for (const key of keys) {
        const label = keyLabel(key);
        if (PREFIXES.includes(label)) {
          for (const second of keys) {
            if (await changesSomething(root, from, [key, second])) {
              answered.add(label + keyLabel(second));
            }
          }
        } else if (await changesSomething(root, from, [key])) {
          answered.add(label);
        }
      }
    }
    const listed = HELP.flatMap((entry) => entry.keys);
    expect([...answered].sort()).toEqual([...listed].sort());
    // Some 900 explorers: past bun's default 5 s on a slow machine.
  }, 30_000);
});
