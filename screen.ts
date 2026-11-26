/** Where the explorer and its prompts draw. */
export type Screen = {
  /** Height of the terminal, in lines */
  readonly rows: number;
  /** Width of the terminal, in columns */
  readonly columns: number;
  write(text: string): void;
  clear(): void;
  /**
   * Calls `listener` each time the terminal changes size. Returns what stops
   * it.
   */
  onResize(listener: () => void): () => void;
};

/** A colour or style code, or one character (a whole code point). */
const CODE_OR_CHARACTER_RX = /\x1B\[[0-9;?]*[A-Za-z]|[\s\S]/gu;
const CODE_RX = /^\x1B\[/;
const ZERO_WIDTH_RX = /^[\p{Mn}\p{Me}\p{Cf}\u{1160}-\u{11FF}]$/u;
const WIDE_RX =
  /^[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1100}-\u{115F}\u{2E80}-\u{A4CF}\u{AC00}-\u{D7A3}\u{F900}-\u{FAFF}\u{FE30}-\u{FE4F}\u{FF00}-\u{FF60}\u{FFE0}-\u{FFE6}\u{20000}-\u{3FFFD}]$/u;
const RESET = "\x1B[0m";
const CUT_MARK = "…";

/**
 * How many columns a character, or a colour or style code, takes. A rule that
 * errs wide, since a character counted narrower than drawn wraps the line:
 * codes, combining marks, format characters (zero-width joiner, variation
 * selectors) and Hangul vowel and final jamo take none; emoji and other
 * pictographs, flags' halves and East Asian wide characters take two, even
 * those a terminal may draw on one; everything else, accented letters and
 * the icons of a Nerd Font included, takes one. Control characters (a tab,
 * a newline) count as one too, which they are not.
 */
function columnsOf(token: string): number {
  if (CODE_RX.test(token) || ZERO_WIDTH_RX.test(token)) return 0;
  if (WIDE_RX.test(token)) return 2;
  return 1;
}

/**
 * The line as it fits on one row of `columns`: unchanged when it does, else
 * cut, ending on "…", then a reset of the style. Colour and style codes take
 * no column and are kept whole; those after the cut are dropped.
 */
export function cutToWidth(line: string, columns: number): string {
  const tokens = line.match(CODE_OR_CHARACTER_RX) ?? [];
  const total = tokens.reduce((sum, token) => sum + columnsOf(token), 0);
  if (total <= columns) return line;
  // Not even the mark fits.
  if (columns < columnsOf(CUT_MARK)) return "";

  let kept = "";
  let used = 0;
  const room = columns - columnsOf(CUT_MARK);
  for (const token of tokens) {
    used += columnsOf(token);
    if (used > room) break;
    kept += token;
  }
  return kept + CUT_MARK + RESET;
}

/** The real terminal. Not a terminal (a pipe), it has no width limit. */
export const terminalScreen: Screen = {
  get rows() {
    return process.stdout.rows;
  },
  get columns() {
    return process.stdout.columns ?? Infinity;
  },
  write: (text) => {
    process.stdout.write(text);
  },
  clear: () => console.clear(),
  onResize: (listener) => {
    process.stdout.on("resize", listener);
    return () => {
      process.stdout.off("resize", listener);
    };
  },
};
