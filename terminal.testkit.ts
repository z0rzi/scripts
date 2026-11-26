// Stand-ins for the terminal in a `bun test`: keys written by name, and a
// screen that records instead of drawing. Nothing here loads the explorer.

import { Key } from "./keyboard";
import { Screen } from "./screen";

/** "j", "return", "shift+j", "ctrl+p", "alt+shift+x", "+"... as a decoded key. */
export function parseKey(description: string): Key {
  const parts = description === "+" ? ["+"] : description.split("+");
  const key = parts.pop()!;
  return {
    key,
    ctrl: parts.includes("ctrl"),
    shift: parts.includes("shift"),
    alt: parts.includes("alt"),
  };
}

export type FakeScreen = Screen & {
  /** Everything written since the last clear. */
  readonly written: string;
  /**
   * Gives it a new size, in rows and columns, and tells whoever listens that
   * it changed, as a real terminal does on its own.
   */
  resize(size: { rows?: number; columns?: number }): void;
};

/** A screen of that size, 40 rows by 80 columns by default, drawing nowhere. */
export function fakeScreen(
  initialSize: { rows?: number; columns?: number } = {}
): FakeScreen {
  let written = "";
  const size = {
    rows: initialSize.rows ?? 40,
    columns: initialSize.columns ?? 80,
  };
  const resizeListeners = new Set<() => void>();
  return {
    get rows() {
      return size.rows;
    },
    get columns() {
      return size.columns;
    },
    get written() {
      return written;
    },
    write: (text) => {
      written += text;
    },
    clear: () => {
      written = "";
    },
    onResize: (listener) => {
      resizeListeners.add(listener);
      return () => resizeListeners.delete(listener);
    },
    resize: (newSize) => {
      Object.assign(size, newSize);
      for (const listener of [...resizeListeners]) listener();
    },
  };
}
