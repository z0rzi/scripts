import { isNamedKey, KbSubscription, Key, Keyboard } from "./keyboard";
import child_process from "child_process";
import { Screen, terminalScreen } from "./screen";

/**
 * Where a prompt, or the explorer, reads its keys and draws, and how it ends
 * the program. What is left out is filled by `withTerminalDefaults`.
 */
export type PromptIO = {
  /** Where the keys come from. Defaults to the terminal's keyboard. */
  keyboard?: Keyboard;
  /** Where to draw. Defaults to the terminal. */
  screen?: Screen;
  /**
   * Ends the program, on Ctrl+C (and `q` in the explorer). Defaults to
   * `process.exit`.
   */
  quit?: (code: number) => void;
};

/** `io`, with the terminal and `process.exit` for what it leaves out. */
export function withTerminalDefaults(io: PromptIO = {}): Required<PromptIO> {
  return {
    keyboard: io.keyboard ?? Keyboard.getInstance(),
    screen: io.screen ?? terminalScreen,
    quit: io.quit ?? ((code) => process.exit(code)),
  };
}

export class InputField {
  input = "";

  /** idx of the carret in the search string */
  carret = 0;

  protected kb: Keyboard;
  private screen: Screen;
  private quit: (code: number) => void;
  private kbSub: KbSubscription;
  /** Answered or left: the prompt no longer draws. */
  private closed = false;

  constructor(
    private prompt: string,
    private returnCb: (input: string) => void,
    io: PromptIO = {},
    /** Called on Escape, instead of `returnCb`. */
    private cancelCb: () => void = () => {}
  ) {
    const resolved = withTerminalDefaults(io);
    this.kb = resolved.keyboard;
    this.screen = resolved.screen;
    this.quit = resolved.quit;

    // Removing cursor
    this.screen.write("\x1B[?25l");
    process.on("exit", () => {
      this.screen.write("\x1B[?25h");
    });

    this.screen.clear();
    this.screen.write(prompt + "█");

    this.kbSub = this.kb.subscribe((evt) => {
      this.onKeyHit(evt);
    });
  }

  left() {
    this.carret -= this.charLengthBefore();
  }

  right() {
    this.carret += this.charLengthAfter();
  }

  /**
   * UTF-16 length of the character before the caret: 2 for one outside the
   * basic plane (an emoji), 1 otherwise, 0 at the start.
   */
  private charLengthBefore(): number {
    if (this.carret === 0) return 0;
    if (this.carret === 1) return 1;
    return utf16Length(this.input.codePointAt(this.carret - 2)!);
  }

  /** UTF-16 length of the character after the caret, 0 at the end. */
  private charLengthAfter(): number {
    const cp = this.input.codePointAt(this.carret);
    return cp === undefined ? 0 : utf16Length(cp);
  }

  protected handleKey(evt: Key) {
    if (evt.ctrl && (evt.key === "c" || evt.key === "d")) {
      this.quit(1);
      return;
    }
    if (evt.key === "escape") {
      this.cancelCb();
      return;
    }

    if (evt.ctrl) {
      if (evt.key === "a") this.carret = 0;
      if (evt.key === "e") this.carret = this.input.length;
      if (evt.key === "u") {
        // Removes everything before the carret, keeps what's after
        this.input = this.input.substring(this.carret);
        this.carret = 0;
      }
      if (evt.key === "v") {
        const clipContent = child_process.execSync("wl-paste --no-newline").toString();
        this.input =
          this.input.substring(0, this.carret) +
          clipContent +
          this.input.substring(this.carret);
        this.carret += clipContent.length;
      }
      if (evt.key === "w" || evt.key === "h") {
        // 'h' because on `st`, <C-w> is perceived as <C-h>...
        // Removes the word before the carret, keeps what's after
        const after = this.input.substring(this.carret);
        let before = this.input.substring(0, this.carret);

        while (before.endsWith(" ")) before = before.slice(0, -1);
        const lastSpace = before.lastIndexOf(" ");
        before = lastSpace === -1 ? "" : before.slice(0, lastSpace + 1);

        this.input = before + after;
        this.carret = before.length;
      }
    } else if (isNamedKey(evt.key)) {
      if (evt.key === "backspace") {
        const removed = this.charLengthBefore();
        this.input =
          this.input.substring(0, this.carret - removed) +
          this.input.substring(this.carret);
        this.carret -= removed;
      }
      if (evt.key === "delete") {
        this.input =
          this.input.substring(0, this.carret) +
          this.input.substring(this.carret + this.charLengthAfter());
      }
      if (evt.key === "return") {
        this.returnCb(this.input);
      }
      if (evt.key === "left") {
        this.left();
      }
      if (evt.key === "right") {
        this.right();
      }
    } else {
      let cara = evt.key;
      if (evt.shift) cara = cara.toUpperCase();

      this.input =
        this.input.substring(0, this.carret) +
        cara +
        this.input.substring(this.carret);
      this.carret += cara.length;
    }
  }

  protected onKeyHit(evt: Key) {
    this.handleKey(evt);

    if (!this.closed) this.draw();
  }

  public async draw() {
    this.screen.clear();
    const underCarret = this.input.slice(
      this.carret,
      this.carret + this.charLengthAfter()
    );
    const str =
      this.prompt +
      this.input.slice(0, this.carret) +
      "\x1B[7m" +
      (underCarret || " ") +
      "\x1B[0m" +
      this.input.slice(this.carret + underCarret.length);
    this.screen.write(str + "\n");
  }

  destroy() {
    this.closed = true;
    this.kbSub.unsubscribe();
  }
}

/** 2 for a code point outside the basic plane (an emoji), 1 otherwise. */
function utf16Length(codePoint: number): number {
  return codePoint > 0xffff ? 2 : 1;
}

/** The text typed, or null when the prompt was left with Escape. */
export async function promptText(
  prompt: string,
  defaultValue = "",
  io: PromptIO = {}
): Promise<string | null> {
  return new Promise((resolve) => {
    const finish = (input: string | null) => {
      field.destroy();
      setTimeout(() => {
        resolve(input);
      }, 100);
    };
    const field = new InputField(prompt, finish, io, () => finish(null));

    if (defaultValue) {
      field.input = defaultValue;
      field.carret = defaultValue.length;
      field.draw();
    }
  });
}

/** True for "y"; false for "n", or when the prompt was left with Escape. */
export async function promptConfirm(
  prompt: string,
  io: PromptIO = {}
): Promise<boolean> {
  let text = prompt + " (y/n) ";
  let answer = await promptText(text, "", io);
  while (answer !== null && answer !== "y" && answer !== "n") {
    text += answer + "\nPlease, answer with (y/n) ";
    answer = await promptText(text, "", io);
  }
  return answer === "y";
}
