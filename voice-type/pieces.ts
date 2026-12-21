// Joining a recording's pieces into one text, with the punctuation and the
// capitals cleaned up at each seam around an insertion. The rules will need
// tuning on real dictations: they are all in ENDS_ASKING, joinStretch and
// keepsCapital.

export const PLACEHOLDER = "PLACEHOLDER";

// Around what is said about the text rather than in it, for the AI round (indications.ts).
export const INDICATION_OPEN = "<info>";
export const INDICATION_CLOSE = "</info>";

// A `?` or `!` ending the text, maybe followed by closing quotes or brackets (`« tu vois ? »`).
const ENDS_ASKING = /[?!][\s»"”’)\]]*$/u;

/** A recording's piece once transcribed: what was said, or what a key inserted; `indication` when about the text. */
export type Piece = ({ said: string } | { inserted: string }) & { indication: boolean };

/**
 * The pieces joined into the text, each run of indication pieces between
 * INDICATION_OPEN and INDICATION_CLOSE; `hasIndications` tells whether there is
 * any. The seams around an indication are left to the AI round, which removes it.
 */
export function joinPieces(pieces: Piece[], terms: string[]): { text: string; hasIndications: boolean } {
  const stretches: { indication: boolean; pieces: Piece[] }[] = [];
  for (const piece of pieces) {
    // An empty one must not split the stretch around it.
    if (!("inserted" in piece ? piece.inserted : piece.said).trim()) continue;
    const last = stretches.at(-1);
    if (last?.indication === piece.indication) last.pieces.push(piece);
    else stretches.push({ indication: piece.indication, pieces: [piece] });
  }
  const texts = stretches.map(({ indication, pieces }) => {
    const text = joinStretch(pieces, terms);
    return indication ? `${INDICATION_OPEN}${text}${INDICATION_CLOSE}` : text;
  });
  return { text: texts.join(" "), hasIndications: stretches.some((s) => s.indication) };
}

/**
 * The pieces joined with one space. Before an insertion, a trailing `.` or `…`
 * is dropped (`?` and `!` are kept); after it, the next text's first letter is
 * lowercased, unless the text before ended with `?` or `!` (closing quotes or
 * brackets after it allowed), or the first word is all caps or a vocabulary
 * term (`terms`).
 *
 * A `.` or `…` does not keep the capital: the model ends every piece with one,
 * as if each stopped a sentence (`Regarde le fichier.` | `Et dis-moi.` gives
 * `Regarde le fichier PLACEHOLDER et dis-moi.`).
 */
function joinStretch(pieces: Piece[], terms: string[]): string {
  let text = "";
  let afterInsertion = false;
  // The start counts as a sentence end: a text after a leading insertion keeps its capital.
  let sentenceEnded = true;
  for (const piece of pieces) {
    if ("inserted" in piece) {
      const inserted = piece.inserted.trim();
      if (text && !afterInsertion) {
        sentenceEnded = ENDS_ASKING.test(text);
        text = text.replace(/[.…]+$/, "").trimEnd();
      }
      text = text ? `${text} ${inserted}` : inserted;
      afterInsertion = true;
    } else {
      let said = piece.said.trim();
      if (afterInsertion && !sentenceEnded && !keepsCapital(said, terms)) {
        said = said.charAt(0).toLowerCase() + said.slice(1);
      }
      text = text ? `${text} ${said}` : said;
      afterInsertion = false;
    }
  }
  return text;
}

/** Whether `said` starts with an all-caps word (two letters or more) or a vocabulary term. */
function keepsCapital(said: string, terms: string[]): boolean {
  const word = said.match(/^[\p{L}\p{N}]+/u)?.[0] ?? "";
  if (word.length >= 2 && word === word.toUpperCase() && word !== word.toLowerCase()) return true;
  return terms.some((term) => said.startsWith(term) && !/[\p{L}\p{N}]/u.test(said.charAt(term.length)));
}
