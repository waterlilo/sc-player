/**
 * Voice- and typo-tolerant query matching for headless search. Voice assistants with Cyrillic or monolingual speech
 * recognition often transcribe Latin artist and track names phonetically ("вильям" for "VILLIAN", "лузинг май релиджин"
 * for "Losing My Religion", "smolcar big wils" for "Small Car With Big Wheels") or split compound names ("копса из" for
 * "CUPSIZE"), while SoundCloud artists frequently write digits in place of letters ("madk1d", "d0llywood1").
 */

const RU_NUMS: Record<string, string> = {
  ноль: "0",
  один: "1",
  одна: "1",
  первый: "1",
  первая: "1",
  два: "2",
  две: "2",
  второй: "2",
  вторая: "2",
  три: "3",
  третий: "3",
  третья: "3",
  четыре: "4",
  четвертый: "4",
  четвертая: "4",
  пять: "5",
  пятый: "5",
  шесть: "6",
  семь: "7",
  восемь: "8",
  девять: "9",
  десять: "10",
};

const TRANSLIT_MAP: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  д: "d",
  е: "e",
  ё: "e",
  ж: "zh",
  з: "z",
  и: "i",
  й: "y",
  к: "k",
  л: "l",
  м: "m",
  н: "n",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  у: "u",
  ф: "f",
  х: "h",
  ц: "ts",
  ч: "ch",
  ш: "sh",
  щ: "sch",
  ъ: "",
  ы: "y",
  ь: "",
  э: "e",
  ю: "yu",
  я: "ya",
};

export const STOP_WORDS = new Set([
  "trek",
  "track",
  "трек",
  "треку",
  "песня",
  "песню",
  "song",
  "official",
  "audio",
  "video",
  "prod",
  "by",
  "feat",
  "ft",
]);

/**
 * Replaces leet digits inside words ("madk1d" -> "madkid", "d0llywood1" -> "dollywood", "s1lence" -> "silence") while
 * keeping standalone numbers ("8 миля", "812") and multi-digit suffixes ("lovv66") as they are.
 */
export function deLeetWord(w: string): string {
  if (/^\d+$/.test(w)) return w;
  if (!/[a-zа-я]/i.test(w) || !/\d/.test(w)) return w;
  return w
    .replace(/(?<=[a-z])1(?=[a-z])/g, "i")
    .replace(/(?<=[a-z])0(?=[a-z])/g, "o")
    .replace(/(?<=[a-z])3(?=[a-z])/g, "e")
    .replace(/(?<=[a-z])4(?=[a-z])/g, "a")
    .replace(/(?<=[a-z])5(?=[a-z])/g, "s")
    .replace(/(?<=[a-z])7(?=[a-z])/g, "t")
    .replace(/(?<=[a-z]{4,})1$/, "");
}

/**
 * Normalizes a title or query for comparison: collapses dotted initials ("R.E.M." -> "rem"), strips diacritics and
 * punctuation, turns Russian number words into digits, and de-leets alphanumeric tokens.
 */
export function normText(s: string): string {
  const collapsed = s.replace(/\b([a-zA-Zа-яА-Я])(?:\.([a-zA-Zа-яА-Я]))+\.?/g, (m) => m.replace(/\./g, ""));
  return collapsed
    .normalize("NFKC")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/\$/g, "s")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => deLeetWord(RU_NUMS[w] ?? w))
    .join(" ");
}

/** Transliterates Cyrillic letters into plain Latin equivalents so cross-script titles can be compared. */
export function translit(s: string): string {
  let out = "";
  for (const ch of s) out += TRANSLIT_MAP[ch] ?? ch;
  return out;
}

/**
 * Builds a coarse phonetic key that aligns Cyrillic speech-to-text output with English spelling ("лузинг май релиджин"
 * and "losing my religion", "smolcar big wils" and "small car with big wheels").
 */
export function phoneticKey(s: string): string {
  return translit(normText(s))
    .replace(/dzh|dge/g, "j")
    .replace(/ph/g, "f")
    .replace(/wh/g, "v")
    .replace(/ck/g, "k")
    .replace(/qu/g, "kv")
    .replace(/ght/g, "t")
    .replace(/th/g, "z")
    .replace(/w/g, "v")
    .replace(/x/g, "ks")
    .replace(/\b(m|b|sk|fl|cr|tr|dr|v)y\b/g, "$1ai")
    .replace(/i([zsnkmltvdf])e\b/g, "ai$1")
    .replace(/ay/g, "ai")
    .replace(/g(?=[eiy])/g, "j")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/(?<=[aeiou])s(?=[aeiou])/g, "z")
    .replace(/all|oll/g, "ol")
    .replace(/jion/g, "jin")
    .replace(/oo/g, "u")
    .replace(/ee|ea/g, "i")
    .replace(/ou|ow/g, "au")
    .replace(/iy|yy|yi|ii/g, "i")
    .replace(/([a-z])\1+/g, "$1");
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const padded = ` ${s} `;
  for (let i = 0; i < padded.length - 1; i++) {
    const bg = padded.slice(i, i + 2);
    m.set(bg, (m.get(bg) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice coefficient over character bigrams (0..1). */
export function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ba = bigrams(a);
  const bb = bigrams(b);
  let overlap = 0;
  let totalA = 0;
  let totalB = 0;
  for (const v of ba.values()) totalA += v;
  for (const v of bb.values()) totalB += v;
  for (const [k, va] of ba) {
    const vb = bb.get(k) ?? 0;
    overlap += Math.min(va, vb);
  }
  return (2 * overlap) / (totalA + totalB);
}

/**
 * Similarity score (0..1) between a search query and a candidate string across exact text, transliteration, phonetic
 * form, and space-collapsed phonetic form (for compound names split by speech recognition).
 */
export function textSimilarity(query: string, candidate: string): number {
  const a = normText(query);
  const b = normText(candidate);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const direct = diceSimilarity(a, b);
  const tr = diceSimilarity(translit(a), translit(b));
  const phA = phoneticKey(a);
  const phB = phoneticKey(b);
  const ph = diceSimilarity(phA, phB) * 0.96;
  const phNoSpace = diceSimilarity(phA.replace(/\s+/g, ""), phB.replace(/\s+/g, "")) * 0.92;
  const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
  let subBonus = 0;
  if (a.length >= 3 && (b.includes(a) || a.includes(b))) subBonus = 0.68 + 0.27 * ratio;
  else if (a.length >= 3 && (phB.includes(phA) || phA.includes(phB))) subBonus = 0.65 + 0.25 * ratio;
  return Math.max(direct, tr, ph, phNoSpace, subBonus);
}

/** Extracts individual artist names from combined SoundCloud credits ("Artist A & Artist B (prod. C)"). */
export function splitArtistNames(raw: string): string[] {
  if (!raw) return [];
  return raw
    .replace(/\(.*?\)|\[.*?\]/g, " ")
    .split(/[,&/;+]|\s+(?:x|х|vs\.?|feat\.?|ft\.?|prod\.?(?:\s+by)?|w\/)\s+/i)
    .map((s) => s.normalize("NFKC").trim())
    .filter((s) => s.length >= 2 && s.length <= 34 && !/^(prod|feat|ft|official|archive|unreleased|music)$/i.test(s));
}
