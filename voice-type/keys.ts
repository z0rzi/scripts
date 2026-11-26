// The keys pressed in the recording terminal, one at a time.

/** Stands for the window being closed (SIGHUP), SIGTERM or SIGINT. */
export const CLOSED = Symbol("closed");
export type Key = string | typeof CLOSED;

export const ENTER = "\r";
export const ESCAPE = "\x1b";
export const CTRL_C = "\x03";

// SIGINT: Ctrl+C once the terminal is out of raw mode, as while the last pieces are transcribed.
const CLOSING_SIGNALS = ["SIGHUP", "SIGTERM", "SIGINT"] as const;

/**
 * Catches the window being closed (SIGHUP), SIGTERM and SIGINT, which then no
 * longer end the process, until stop(): `closed` resolves on any of them.
 */
export function catchClosing(): { closed: Promise<typeof CLOSED>; stop: () => void } {
  const { promise, resolve } = Promise.withResolvers<typeof CLOSED>();
  const onClosed = () => resolve(CLOSED);
  for (const signal of CLOSING_SIGNALS) process.on(signal, onClosed);
  return {
    closed: promise,
    stop: () => {
      for (const signal of CLOSING_SIGNALS) process.off(signal, onClosed);
    },
  };
}

/**
 * Reads this terminal's keys in raw mode, from creation until close(). A
 * chunk of input is split into its characters, each a key, except that an
 * Escape followed by more is the terminal reporting something (wezterm.lua
 * sends the color scheme), not a key press: the chunk is dropped from there.
 */
export class Keys {
  /** Resolves once the window is closed or SIGTERM or SIGINT comes, also while suspended. */
  readonly whenClosed: Promise<typeof CLOSED>;
  private queue: Key[] = [];
  private waiting: { promise: Promise<Key>; resolve: (key: Key) => void } | null = null;
  private onData = (chunk: Buffer) => {
    let text = chunk.toString("utf8");
    const report = text.indexOf(ESCAPE);
    if (report !== -1 && report < text.length - 1) text = text.slice(0, report);
    for (const char of text) this.push(char === "\n" ? ENTER : char);
  };
  private closing = catchClosing();

  constructor() {
    this.whenClosed = this.closing.closed;
    this.whenClosed.then(() => this.push(CLOSED));
    process.stdin.setRawMode(true);
    process.stdin.on("data", this.onData);
  }

  /**
   * Stops reading the terminal, so that another program run in it (fzf) gets
   * the keys; closing the window, SIGTERM and SIGINT are still caught.
   */
  suspend() {
    process.stdin.off("data", this.onData);
    process.stdin.pause();
  }

  /** Reads the terminal again, in raw mode, after suspend(). */
  resume() {
    // The terminal may be gone (window closed).
    try {
      process.stdin.setRawMode(true);
    } catch {}
    process.stdin.on("data", this.onData);
    process.stdin.resume();
  }

  /**
   * The next key, waiting for it if none is pending. Called again before that
   * key came, it gives the same promise: a key raced against something else
   * that won is not lost.
   */
  next(): Promise<Key> {
    if (this.waiting) return this.waiting.promise;
    const key = this.queue.shift();
    if (key !== undefined) return Promise.resolve(key);
    const { promise, resolve } = Promise.withResolvers<Key>();
    this.waiting = { promise, resolve };
    return promise;
  }

  /** Gives the terminal back, and no longer catches the window closing, SIGTERM or SIGINT. */
  close() {
    process.stdin.off("data", this.onData);
    this.closing.stop();
    process.stdin.setRawMode(false);
    process.stdin.pause();
  }

  private push(key: Key) {
    const waiting = this.waiting;
    this.waiting = null;
    if (waiting) waiting.resolve(key);
    else this.queue.push(key);
  }
}
