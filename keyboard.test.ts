import { describe, expect, test } from "bun:test";
import { decodeKeys, isNamedKey } from "./keyboard";
import { parseKey } from "./terminal.testkit";

/** The bytes the terminal sends for the text, as one packet. */
function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe("decoding the bytes of escape sequences and control keys", () => {
  test.each([
    ["\x1B[A", "up"],
    ["\x1B[B", "down"],
    ["\x1B[C", "right"],
    ["\x1B[D", "left"],
    ["\x1B[H", "home"],
    ["\x1B[F", "end"],
    ["\x1B[3~", "delete"],
    ["\x1B[5~", "pgup"],
    ["\x1B[6~", "pgdown"],
    ["\x1BOP", "f1"],
    ["\x1BOQ", "f2"],
    ["\x1BOR", "f3"],
    ["\x1BOS", "f4"],
    ["\x1B[15~", "f5"],
    ["\x1B[17~", "f6"],
    ["\x1B[18~", "f7"],
    ["\x1B[19~", "f8"],
    ["\x1B[20~", "f9"],
    ["\x1B[21~", "f10"],
    ["\x1B[23~", "f11"],
    ["\x1B[24~", "f12"],
    ["\x1B[Z", "shift+tab"],
    ["\x1B[1;5A", "ctrl+up"],
    ["\x1B[1;2D", "shift+left"],
    ["\x1B[1;3C", "alt+right"],
    ["\x1B[3;5~", "ctrl+delete"],
    ["\t", "tab"],
    ["\r", "return"],
    ["\x7F", "backspace"],
    ["\x1B", "escape"],
    ["\x01", "ctrl+a"],
    ["\x10", "ctrl+p"],
    ["\x17", "ctrl+w"],
    ["\x1Bx", "alt+x"],
    ["\x1BX", "alt+shift+x"],
    ["a", "a"],
    ["R", "shift+r"],
    [".", "."],
  ])("%j decodes to %s", (sent, expected) => {
    expect(decodeKeys(bytes(sent))).toEqual([parseKey(expected)]);
  });

  test("several ASCII keys in one packet arrive as separate keys", () => {
    expect(decodeKeys(bytes("aB."))).toEqual([
      parseKey("a"),
      parseKey("shift+b"),
      parseKey("."),
    ]);
  });
});

describe("decoding the bytes of characters longer than one byte", () => {
  test.each([
    ["é", [0xc3, 0xa9]],
    ["ç", [0xc3, 0xa7]],
    ["ñ", [0xc3, 0xb1]],
    ["€", [0xe2, 0x82, 0xac]],
    ["😀", [0xf0, 0x9f, 0x98, 0x80]],
  ])("%s decodes to one key holding it", (cara, sent) => {
    expect(decodeKeys(new Uint8Array(sent))).toEqual([parseKey(cara)]);
  });

  test("an upper-case accented letter arrives as typed", () => {
    expect(decodeKeys(new Uint8Array([0xc3, 0x89]))).toEqual([parseKey("É")]);
  });

  test("characters of any length in one packet arrive as separate keys", () => {
    expect(decodeKeys(bytes("aé€Z"))).toEqual([
      parseKey("a"),
      parseKey("é"),
      parseKey("€"),
      parseKey("shift+z"),
    ]);
  });

  test("alt with an accented letter", () => {
    expect(decodeKeys(bytes("\x1Bé"))).toEqual([parseKey("alt+é")]);
  });
});

describe("telling a named key from a character", () => {
  test.each(["return", "backspace", "left", "f5", "pgup"])(
    "%s is a named key",
    (name) => {
      expect(isNamedKey(name)).toBe(true);
    }
  );

  test.each(["a", ".", "é", "€", "😀"])(
    "%s, one character however many UTF-16 units it takes, is not",
    (cara) => {
      expect(isNamedKey(cara)).toBe(false);
    }
  );
});

describe("decoding bytes that are not UTF-8", () => {
  test("are dropped, and the characters around them still arrive", () => {
    expect(decodeKeys(new Uint8Array([0x61, 0xff, 0xc3, 0x62]))).toEqual([
      parseKey("a"),
      parseKey("b"),
    ]);
  });

  test("alone give no key", () => {
    expect(decodeKeys(new Uint8Array([0xc3]))).toEqual([]);
  });
});
