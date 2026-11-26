import { describe, expect, test } from "bun:test";
import { promptText } from "./InputField";
import { decodeKeys, Keyboard } from "./keyboard";
import { fakeScreen } from "./terminal.testkit";

/**
 * A prompt reading a keyboard that never touches stdin, drawing nowhere.
 * `send` gives it the raw bytes a terminal would, `answer` is what it returns.
 */
function openPrompt(defaultValue = "") {
  const keyboard = Keyboard.manual();
  const answer = promptText("> ", defaultValue, {
    keyboard,
    screen: fakeScreen(),
  });
  const send = (...packets: string[]) => {
    for (const packet of packets)
      for (const key of decodeKeys(new TextEncoder().encode(packet)))
        keyboard.press(key);
  };
  return { send, answer };
}

const LEFT = "\x1B[D";
const RIGHT = "\x1B[C";
const BACKSPACE = "\x7F";
const DELETE = "\x1B[3~";
const RETURN = "\r";

describe("typing characters longer than one byte in a prompt", () => {
  test("accented letters, upper case included, are inserted as typed", async () => {
    const p = openPrompt();
    p.send("É", "t", "é", " ", "ç", "a", " ", "ñ", "€", RETURN);
    expect(await p.answer).toBe("Été ça ñ€");
  });

  test("backspace after é removes the whole character, and the caret stays where it was", async () => {
    const p = openPrompt();
    p.send("c", "a", "f", "é", BACKSPACE, "e", RETURN);
    expect(await p.answer).toBe("cafe");
  });

  test("backspace in the middle removes the character before the caret", async () => {
    const p = openPrompt();
    p.send("a", "é", "b", LEFT, BACKSPACE, "x", RETURN);
    expect(await p.answer).toBe("axb");
  });

  test("a character outside the basic plane is one character for the caret, backspace and delete", async () => {
    const p = openPrompt();
    p.send("a", "😀", "b", LEFT, LEFT, "x", RIGHT, BACKSPACE, "y");
    p.send(LEFT, LEFT, DELETE, RETURN);
    expect(await p.answer).toBe("ayb");
  });

  test("the caret moves over an emoji in a default value", async () => {
    const p = openPrompt("😀😀");
    p.send(LEFT, BACKSPACE, RETURN);
    expect(await p.answer).toBe("😀");
  });
});
