// The recording screen: braille waves that follow the voice, the clock, the
// mic listened to, the key hint and, while text is typed, its input line, drawn
// in the alternate screen. Also the one line shown while the last pieces are
// transcribed.

type RGB = [number, number, number];

/** Back to front. Mid-saturated so they show on light and dark themes alike. */
const WAVES: { color: RGB; cycles: number; speed: number; amp: number; breath: number }[] = [
  { color: [236, 64, 122], cycles: 1.3, speed: -1.7, amp: 0.55, breath: 0.5 },
  { color: [0, 172, 193], cycles: 2.9, speed: 3.3, amp: 0.65, breath: 1.7 },
  { color: [171, 71, 188], cycles: 2.2, speed: -2.6, amp: 0.85, breath: 1.1 },
  { color: [66, 133, 244], cycles: 1.6, speed: 2.1, amp: 1.0, breath: 0.8 },
];

/** The clock's orange, to stand out from the dim hints. */
const INDICATION_STYLE = "\x1b[38;2;245;160;40m";

/** Braille dot bits by [row][column] in a 2x4 cell. */
const DOTS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

/**
 * Draws the waves in the alternate screen, following `target` (0 to 1). The
 * clock shows `talkSeconds()` and turns orange in the last 15 s before
 * `maxSeconds`. `mic`, when known, is shown at the top left.
 */
export class WaveScreen {
  target = 0;
  /** The line being typed, shown on the bottom row; null while recording. */
  typedLine: string | null = null;
  /** Whether an indication is being given: the hint says so. */
  indication = false;
  private level = 0;
  private startedAt = 0;
  private timer: Timer | undefined;
  private size = "";

  constructor(
    private maxSeconds: number,
    private talkSeconds: () => number,
    private mic: string | null = null,
  ) {}

  start() {
    this.startedAt = performance.now();
    this.resume();
  }

  /** Stops drawing and clears the screen, cursor at the top, for another program (fzf). */
  suspend() {
    clearInterval(this.timer);
    write("\x1b[2J\x1b[H\x1b[?25h");
  }

  /**
   * Draws again from a blank alternate screen, after start() or suspend():
   * the program run meanwhile may have left it or drawn on it.
   */
  resume() {
    this.size = "";
    enterScreen();
    this.timer = setInterval(() => this.draw(), 1000 / 30);
  }

  /** Shows `message` for a moment when given, then restores the screen. */
  async stop(message: string | null) {
    clearInterval(this.timer);
    if (message) {
      drawMessage(message);
      await Bun.sleep(400);
    }
    leaveScreen();
  }

  private draw() {
    // Rises fast, falls slowly, like a VU meter.
    this.level += (this.target - this.level) * (this.target > this.level ? 0.5 : 0.12);
    const t = (performance.now() - this.startedAt) / 1000;
    const { cols, rows } = dims();
    let out = "\x1b[?2026h";
    if (`${cols}x${rows}` !== this.size) {
      this.size = `${cols}x${rows}`;
      out += "\x1b[2J";
    }

    const talked = this.talkSeconds();
    const elapsed = Math.floor(talked);
    const clock = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
    const dot = Math.floor(t * 2) % 2 ? "\x1b[38;2;120;40;40m●" : "\x1b[38;2;235;60;60m●";
    const clockColor = this.maxSeconds - talked < 15 ? "\x1b[38;2;245;160;40m" : "\x1b[39m";
    const clockColumn = Math.floor((cols - clock.length - 2) / 2) + 1;
    out += "\x1b[1;1H\x1b[K";
    // A fixed mid grey, faint on light and dark themes alike (the theme's grey,
    // colour 90, is near black on light ones); cut short of the clock.
    if (this.mic) out += `\x1b[38;2;165;165;165m${fit(this.mic, clockColumn - 2)}\x1b[0m`;
    out += `\x1b[1;${clockColumn}H${dot} ${clockColor}${clock}\x1b[0m`;

    const waveRows = Math.max(1, rows - 3);
    const lines = this.waves(cols, waveRows, t);
    lines.forEach((line, i) => (out += `\x1b[${i + 2};1H${line}\x1b[0m\x1b[K`));

    if (this.typedLine === null) {
      out += this.hint(rows - 1, cols, "⏎ stop · esc cancel · ␣ pause/text");
      out += this.indication
        ? this.hint(rows, cols, "● indication, not in the text · i end", INDICATION_STYLE)
        : this.hint(rows, cols, "p path · s placeholder · i indication");
    } else {
      // The row above the input line is free: the waves stop short of it.
      out += this.hint(rows - 1, cols, this.typedLine ? "⏎ insert · esc drop" : "␣ resume · ⏎ insert · esc drop");
      // The end of the text when it is too long, then a block cursor.
      let shown = this.typedLine;
      while (Bun.stringWidth(shown) > cols - 3) shown = Array.from(shown).slice(1).join("");
      out += `\x1b[${rows};1H\x1b[K› ${shown}\x1b[7m \x1b[0m`;
    }
    write(out + "\x1b[?2026l");
  }

  private hint(row: number, cols: number, hint: string, style = "\x1b[2m"): string {
    return `\x1b[${row};1H\x1b[K\x1b[${row};${centred(hint, cols)}H${style}${hint}\x1b[0m`;
  }

  /** One string per terminal row, with truecolor escapes. */
  private waves(cols: number, rows: number, t: number): string[] {
    const width = cols * 2;
    const height = rows * 4;
    const bits = new Uint8Array(cols * rows);
    const owner = new Int8Array(cols * rows).fill(-1);
    const mid = (height - 1) / 2;
    // A faint ripple even in silence.
    const level = 0.06 + 0.94 * this.level;

    WAVES.forEach((wave, w) => {
      const breath = 0.72 + 0.28 * Math.sin(t * wave.breath + w * 1.9);
      let prev: number | null = null;
      for (let x = 0; x < width; x++) {
        const u = x / (width - 1);
        // Pinned at both ends, widest in the middle.
        const envelope = Math.sin(Math.PI * u) ** 1.75;
        const amp = mid * Math.min(1, level * 1.1) * wave.amp * breath * envelope;
        const y = Math.round(mid + amp * Math.sin(2 * Math.PI * wave.cycles * u + t * wave.speed));
        // Fills down/up to just short of the previous column's dot, so steep
        // parts have no gaps.
        let from = y;
        let to = y;
        if (prev !== null && y > prev + 1) from = prev + 1;
        if (prev !== null && y < prev - 1) to = prev - 1;
        for (let yy = from; yy <= to; yy++) {
          const cell = Math.floor(yy / 4) * cols + (x >> 1);
          bits[cell] |= DOTS[yy % 4][x & 1];
          owner[cell] = w;
        }
        prev = y;
      }
    });

    // Greyer when quiet, full colour when loud.
    const vivid = 0.35 + 0.65 * this.level;
    const colors = WAVES.map(({ color }) =>
      color.map((c) => Math.round(128 + (c - 128) * vivid)).join(";"),
    );
    const lines: string[] = [];
    for (let r = 0; r < rows; r++) {
      let line = "";
      let current = -1;
      for (let c = 0; c < cols; c++) {
        const cell = r * cols + c;
        if (!bits[cell]) {
          line += " ";
          continue;
        }
        if (owner[cell] !== current) {
          current = owner[cell];
          line += `\x1b[38;2;${colors[current]}m`;
        }
        line += String.fromCharCode(0x2800 + bits[cell]);
      }
      lines.push(line);
    }
    return lines;
  }
}

/** Shows `message` alone in the alternate screen until `work` settles, then restores the screen. */
export async function showWhile<T>(message: string, work: Promise<T>): Promise<T> {
  enterScreen();
  drawMessage(message);
  try {
    return await work;
  } finally {
    leaveScreen();
  }
}

/** Clears the screen and writes `message` in its middle. */
function drawMessage(message: string) {
  const { cols, rows } = dims();
  write(`\x1b[2J\x1b[${Math.ceil(rows / 2)};${centred(message, cols)}H${message}`);
}

/** The alternate screen, cursor hidden. */
function enterScreen() {
  write("\x1b[?1049h\x1b[?25l");
}

function leaveScreen() {
  write("\x1b[?25h\x1b[?1049l");
}

function dims() {
  return { cols: process.stdout.columns || 60, rows: process.stdout.rows || 14 };
}

function write(text: string) {
  // The terminal may be gone (window closed).
  try {
    process.stdout.write(text);
  } catch {}
}

/** `text`, cut with an ellipsis to fit in `cols` columns. */
function fit(text: string, cols: number): string {
  if (cols < 1) return "";
  if (Bun.stringWidth(text) <= cols) return text;
  let cut = text;
  while (cut && Bun.stringWidth(cut) > cols - 1) cut = Array.from(cut).slice(0, -1).join("");
  return cut + "…";
}

/** The column at which `text` starts when centred on a row `cols` wide. */
function centred(text: string, cols: number): number {
  return Math.max(1, Math.floor((cols - text.length) / 2) + 1);
}
