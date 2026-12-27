/*
 * The small chat demo has no language model behind it: it only runs in the page. To show what a
 * memory would keep, it picks up to two names out of the visitor's own sentence. The two lists
 * hold English words that are never such a name; in another language the demo keeps the longest
 * or capitalised words instead, which is good enough for a demo and decides nothing real.
 */
const COMMON = new Set(
  "a an the and or but of to in on at for from with my our your his her their its is are was were be been am do does did has have had i we you he she it they me us him them this that these those there here as by if so than then too very just not no can could will would should want wants needs need like likes loves hates said says about into out up down over under again still really always never keep remember".split(
    " "
  )
);
const GREETINGS = new Set(
  "hello hi hey yo test testing hallo tere hola ok okay lol yes no thanks thank bye".split(" ")
);
const LONGEST_NAME = 26;

const capital = (word: string | undefined) => word !== undefined && /^\p{Lu}/u.test(word);
const sentenceCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * One or two things worth keeping out of a sentence, in its own words and order, or null when
 * there is nothing: a greeting, or no letters at all.
 */
export function namesIn(sentence: string): string[] | null {
  const words = sentence
    .replace(/[.,!?"“”:;()]/g, "")
    .split(/\s+/)
    .filter(Boolean);
  if (!words.some((word) => /\p{L}/u.test(word) && !GREETINGS.has(word.toLowerCase()))) return null;
  const found: { name: string; weight: number }[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const plain = word.toLowerCase().replace(/['’].*/, "");
    const common = COMMON.has(plain) || GREETINGS.has(plain);
    const next = words[i + 1];
    if (/^\d/.test(word) && next && !COMMON.has(next.toLowerCase())) {
      // A number keeps what it counts.
      found.push({ name: `${word} ${next}`, weight: 3 });
      i++;
    } else if (capital(word) && word.length > 1 && !common) {
      let name = word;
      const first = i === 0;
      while (capital(words[i + 1]) && !COMMON.has(words[i + 1].toLowerCase()))
        name += ` ${words[++i]}`;
      // Every sentence starts with a capital, so a single first word is not a name by that.
      found.push({ name, weight: first && !name.includes(" ") ? name.length / 9 + 1 : 5 });
    } else if (!common) found.push({ name: word, weight: word.length / 9 });
  }
  const best = [...found].sort((a, b) => b.weight - a.weight).slice(0, 2);
  if (!best.length) return null;
  return found
    .filter((item) => best.includes(item))
    .map(({ name }) => sentenceCase(name.slice(0, LONGEST_NAME)));
}
