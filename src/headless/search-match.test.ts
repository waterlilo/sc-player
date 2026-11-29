import assert from "node:assert/strict";
import { test } from "node:test";
import { deLeetWord, normText, phoneticKey, splitArtistNames, textSimilarity } from "./search-match.ts";

test("normText collapses dotted initials, Russian number words and leet spellings", () => {
  assert.equal(normText("R.E.M. - Losing My Religion"), "rem losing my religion");
  assert.equal(deLeetWord("madk1d"), "madkid");
  assert.equal(deLeetWord("d0llywood1"), "dollywood");
  assert.equal(normText("8 миля — трек один"), "8 миля трек 1");
});

test("phoneticKey bridges Cyrillic voice transcripts and English titles", () => {
  assert.ok(textSimilarity("лузинг май релиджин", "Losing My Religion") > 0.72);
  assert.ok(textSimilarity("копса из", "CUPSIZE") > 0.68);
  assert.equal(phoneticKey("wheels"), phoneticKey("wils"));
  assert.ok(textSimilarity("smolcar big wils", "Small Car With Big Wheels") > 0.68);
});

test("unrelated single-word hits stay well below matching candidates", () => {
  const right = textSimilarity("Enjoy Small Car With Big Wheels", "Enjoy Small Car With Big Wheels");
  const phonetic = textSimilarity("Enjoy Smokar With Big Wills", "Enjoy Small Car With Big Wheels");
  const wrong = textSimilarity("Enjoy Smokar With Big Wills", "SALUKI BIIG");
  assert.equal(right, 1);
  assert.ok(phonetic > 0.72);
  assert.ok(wrong < 0.45);
});

test("splitArtistNames separates collaborations and drops bracketed production tags", () => {
  assert.deepEqual(splitArtistNames("VILLIAN & madk1d (prod. someone) [Official Audio]"), ["VILLIAN", "madk1d"]);
});
