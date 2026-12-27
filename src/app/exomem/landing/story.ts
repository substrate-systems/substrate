/**
 * What the landing page shows as examples: invented people, things and dates, in the words of the
 * design (docs/exomem-design/reference/pages/evermatter-landing.html). None of it is data about
 * the product or about a person.
 */

/** The apps the examples speak in. */
/** The drawn chats: Claude, and one app without a name, as OpenAI allows no drawn ChatGPT chat. */
export type DemoApp = "claude-ai" | "another";
export const DEMO_APPS: Record<DemoApp, { name: string; inText: string }> = {
  "claude-ai": { name: "Claude", inText: "Claude" },
  another: { name: "Your other AI app", inText: "your other AI app" },
};

export type Chat = {
  app: DemoApp;
  when: string;
  /** How long after, for a chat that asks. */
  later?: string;
  you: string;
  file?: { name: string; pages: string };
  answer: string;
  /** Where the answer comes from. A chat without it is one that tells something. */
  source?: string;
};

/** Three things told, each asked for months later: chats in pairs, with the names kept. */
export const TOPICS: { names: string[]; told: Chat; asked: Chat }[] = [
  {
    names: ["Mum", "Pottery class", "Blue glaze", "22 November"],
    told: {
      app: "claude-ai",
      when: "9 June",
      you: "Mum said she wants to try pottery. She loves anything with a blue glaze.",
      answer: "Lovely. I’ll have that ready when you need it.",
    },
    asked: {
      app: "claude-ai",
      when: "15 November",
      later: "five months later, in a new chat",
      you: "What do I get Mum for her birthday?",
      answer:
        "A pottery class. She told you in June that she wants to try it, and she loves a blue glaze. You have a week left.",
      source: "You said it on 9 June",
    },
  },
  {
    names: ["Boiler", "Norrby Heating", "14 March 2031", "Page 3"],
    told: {
      app: "claude-ai",
      when: "14 March",
      you: "Here is the boiler warranty. Keep it for me.",
      file: { name: "boiler-warranty.pdf", pages: "6 pages" },
      answer: "Got it. You are covered for five years.",
    },
    asked: {
      app: "claude-ai",
      when: "2 January",
      later: "ten months later, in a new chat",
      you: "The boiler stopped! Am I covered?",
      answer: "Yes, until 14 March 2031. Norrby Heating fitted it, so call them first.",
      source: "Page 3 of the warranty",
    },
  },
  {
    names: ["Coffee", "Kenya AA", "9 of 10", "31 tasted"],
    told: {
      app: "claude-ai",
      when: "2 February",
      you: "The Kenyan coffee was the best one yet. 9 out of 10.",
      answer: "Noted. That puts it at the top of the 31 you have tasted.",
    },
    asked: {
      app: "another",
      when: "20 August",
      later: "six months later, in another app",
      you: "Which beans do I order again?",
      answer: "Kenya AA. You gave it 9 out of 10, the best of the 31 you tasted.",
      source: "You said it on 2 February, in Claude",
    },
  },
];

/** The same question, asked of an app with a memory and of one without. */
export type SameQuestion = {
  label: string;
  question: string;
  without: string;
  with: string;
  /** What the answer comes from, when it was said, and in which app. */
  from: { name: string; date: string; app: DemoApp };
  /** Names in the web, the middle one first. */
  names: string[];
};

export const SAME_QUESTIONS: SameQuestion[] = [
  {
    label: "Dinner",
    question: "What do I cook for Anna on Friday?",
    without: "What does she like to eat? Is there anything she can’t have?",
    with: "Your lemon chicken. Everyone liked it in July, and it has no walnuts.",
    from: { name: "Anna", date: "27 May", app: "claude-ai" },
    names: ["Anna", "No walnuts", "Lemon chicken", "July"],
  },
  {
    label: "New boots",
    question: "What size boots do I get Leo?",
    without: "How old is he? Measure his foot and compare it with a size chart.",
    with: "He was a 34 in November, so go for a 35.",
    from: { name: "Leo", date: "6 November", app: "another" },
    names: ["Leo", "Size 34", "Swims", "Birthday in May"],
  },
  {
    label: "A leak",
    question: "The sink is leaking. Who do I call?",
    without: "Look for a plumber near you and read a few reviews first.",
    with: "Marta. She fixed the kitchen leak in an hour, and you kept her number.",
    from: { name: "Marta", date: "18 February", app: "claude-ai" },
    names: ["Marta", "The kitchen leak", "One hour", "Her number"],
  },
  {
    label: "Paint",
    question: "What do I need to repaint the hallway?",
    without: "Take a chip of the old paint to a shop. They can match the colour.",
    with: "Tikkurila F497. You still have two litres on the cellar shelf.",
    from: { name: "Hallway paint", date: "3 May", app: "claude-ai" },
    names: ["Hallway", "Tikkurila F497", "2 litres left", "Cellar"],
  },
];

export const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export type YearEvent = {
  month: number;
  day: number;
  /** How high it stands over the line, 0 to 1. */
  height: number;
  name: string;
  told: string;
  asked: string;
  answer: string;
};

/** Where a day stands in a year, 0 to 1. */
export const partOfYear = ({ month, day }: Pick<YearEvent, "month" | "day">) =>
  (month + (day - 0.5) / DAYS[month]) / 12;

export const dateOf = ({ month, day }: Pick<YearEvent, "month" | "day">) =>
  `${day} ${MONTHS[month]}`;

export const YEAR: YearEvent[] = [
  {
    month: 0,
    day: 8,
    height: 0.3,
    name: "Winter tyres",
    told: "The winter tyres are 205/55 R16.",
    asked: "What tyres do I order?",
    answer: "205/55 R16.",
  },
  {
    month: 0,
    day: 21,
    height: 0.62,
    name: "Swimming",
    told: "Leo swims on Thursdays at five.",
    asked: "When does Leo swim?",
    answer: "Thursdays at five.",
  },
  {
    month: 1,
    day: 2,
    height: 0.44,
    name: "Best coffee",
    told: "The Kenyan one was the best yet. 9 of 10.",
    asked: "Which beans do I order again?",
    answer: "Kenya AA. You gave it 9 of 10.",
  },
  {
    month: 1,
    day: 18,
    height: 0.8,
    name: "The good plumber",
    told: "Marta fixed the leak in an hour. Keep her number.",
    asked: "The sink is leaking. Who do I call?",
    answer: "Marta. She fixed the last leak in an hour.",
  },
  {
    month: 2,
    day: 4,
    height: 0.26,
    name: "Library books",
    told: "The library books go back on the 20th.",
    asked: "When are the books due?",
    answer: "On the 20th.",
  },
  {
    month: 2,
    day: 14,
    height: 0.66,
    name: "Boiler warranty",
    told: "Here is the boiler warranty. Keep it.",
    asked: "The boiler stopped. Am I covered?",
    answer: "Yes, until 14 March 2031. Norrby Heating fitted it.",
  },
  {
    month: 3,
    day: 2,
    height: 0.38,
    name: "A knee",
    told: "My knee hurts when I run downhill.",
    asked: "Which route should I run today?",
    answer: "The flat one by the river. Downhill hurt your knee.",
  },
  {
    month: 3,
    day: 17,
    height: 0.88,
    name: "Hotel Borg",
    told: "We booked Hotel Borg, four nights.",
    asked: "Where are we staying?",
    answer: "Hotel Borg, for four nights.",
  },
  {
    month: 4,
    day: 3,
    height: 0.58,
    name: "Hallway paint",
    told: "The hallway is Tikkurila F497.",
    asked: "What colour was the hallway?",
    answer: "Tikkurila F497. Two litres are left.",
  },
  {
    month: 4,
    day: 22,
    height: 0.32,
    name: "The spare key",
    told: "Anna has our spare key.",
    asked: "I locked myself out!",
    answer: "Anna has your spare key.",
  },
  {
    month: 5,
    day: 9,
    height: 0.74,
    name: "Mum and pottery",
    told: "Mum said she wants to try pottery.",
    asked: "What do I get Mum for her birthday?",
    answer: "A pottery class. She brought it up in June.",
  },
  {
    month: 5,
    day: 27,
    height: 0.46,
    name: "No walnuts",
    told: "Anna can’t have walnuts.",
    asked: "What do I cook for Anna?",
    answer: "Anything without walnuts. The lemon chicken went down well.",
  },
  {
    month: 6,
    day: 11,
    height: 0.92,
    name: "Lemon chicken",
    told: "The lemon chicken was a hit.",
    asked: "What did everyone like in July?",
    answer: "The lemon chicken.",
  },
  {
    month: 6,
    day: 29,
    height: 0.28,
    name: "Bike frame",
    told: "My bike frame is a 56.",
    asked: "Will this bike fit me?",
    answer: "It should. Your frame is a 56.",
  },
  {
    month: 7,
    day: 12,
    height: 0.64,
    name: "The lake",
    told: "The quiet beach is behind the mill.",
    asked: "Where was that quiet beach?",
    answer: "Behind the mill.",
  },
  {
    month: 7,
    day: 30,
    height: 0.4,
    name: "New price",
    told: "We raised the price to 49 on Monday.",
    asked: "What do we charge now?",
    answer: "49, since the end of August.",
  },
  {
    month: 8,
    day: 14,
    height: 0.84,
    name: "Tomatoes",
    told: "The small yellow tomatoes did best.",
    asked: "Which tomatoes do I plant?",
    answer: "The small yellow ones. They did best.",
  },
  {
    month: 9,
    day: 1,
    height: 0.52,
    name: "Squat",
    told: "I squatted 120 today.",
    asked: "What is my best squat?",
    answer: "120 kilos, on 1 October.",
  },
  {
    month: 9,
    day: 20,
    height: 0.3,
    name: "The film",
    told: "Ben said to watch the one about the lighthouse.",
    asked: "What was that film Ben liked?",
    answer: "The one about the lighthouse.",
  },
  {
    month: 10,
    day: 6,
    height: 0.7,
    name: "Shoe size",
    told: "Leo is a 34 now.",
    asked: "What size boots for Leo?",
    answer: "34, as of November. Maybe go one up.",
  },
  {
    month: 10,
    day: 25,
    height: 0.44,
    name: "A promise",
    told: "I promised Ben a day on the boat.",
    asked: "What do I still owe people?",
    answer: "A day on the boat, for Ben.",
  },
];
/** The question the year ends with, and the names that stay in view around it. */
export const YEAR_ASKED = 9;
export const YEAR_KEPT = [2, 5, 12, 14, 17];

export type Kind = {
  name: string;
  /** Its picture, as strokes in a 24 by 24 box. */
  path: string;
  you: string;
  columns: string[];
  rows: string[][];
};

export const KINDS: Kind[] = [
  {
    name: "Recipes",
    path: "M4.500 10.500h15v6.500a3.500 3.500 0 0 1-3.500 3.500H8a3.500 3.500 0 0 1-3.500-3.500zM1.800 10.500h20.400M8.500 7.500c-1.200-1.300 1.200-2.400 0-4M12 7.500c-1.200-1.300 1.200-2.400 0-4M15.500 7.500c-1.200-1.300 1.200-2.400 0-4",
    you: "Keep the recipes that worked.",
    columns: ["Dish", "From", "Again?"],
    rows: [
      ["Lemon chicken", "Grandma", "Yes, less salt"],
      ["Lentil soup", "A blog", "Every week"],
      ["Banana bread", "Ben", "Once was enough"],
    ],
  },
  {
    name: "Films",
    path: "M3 10.500h18v8.500a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 10.500L2.200 6.800 20 3l.8 3.700zM7.500 5.700l2.600 3.300M12.800 4.600l2.600 3.300M10 13.200l4.600 2.600-4.600 2.600z",
    you: "Log the films we watch.",
    columns: ["Film", "With", "Score"],
    rows: [
      ["Two summers", "Everyone", "9 of 10"],
      ["The long way back", "Ben", "8 of 10"],
      ["Snow line", "Alone", "Fell asleep"],
    ],
  },
  {
    name: "Training",
    path: "M8.500 12h7M5.500 6h1.500a1.500 1.500 0 0 1 1.500 1.500v9A1.500 1.500 0 0 1 7 18H5.500A1.500 1.500 0 0 1 4 16.500v-9A1.500 1.500 0 0 1 5.500 6zM17 6h1.500A1.500 1.500 0 0 1 20 7.500v9a1.500 1.500 0 0 1-1.500 1.500H17a1.500 1.500 0 0 1-1.500-1.500v-9A1.500 1.500 0 0 1 17 6zM4 9.200H1.800v5.600H4M20 9.200h2.200v5.600H20",
    you: "Log my training.",
    columns: ["What", "Best", "When"],
    rows: [
      ["Squat", "120 kg", "1 October"],
      ["5 km", "24:10", "18 August"],
      ["Pull-ups", "11", "Last week"],
    ],
  },
  {
    name: "The car",
    path: "M5.200 17.500H4a1.500 1.500 0 0 1-1.500-1.500v-3.200l2.300-1.300L7 7.300A2.200 2.200 0 0 1 9 6h6a2.200 2.200 0 0 1 2 1.300l2.200 4.200 2.300 1.300V16a1.500 1.500 0 0 1-1.500 1.500h-1.200M9.300 17.500h5.400M4.800 11.500h14.400M12 6v5.500M9.300 17.500a2.050 2.050 0 1 1-4.100 0 2.050 2.050 0 0 1 4.100 0zM18.800 17.500a2.050 2.050 0 1 1-4.100 0 2.050 2.050 0 0 1 4.100 0z",
    you: "Keep the car’s history.",
    columns: ["Job", "When", "Cost"],
    rows: [
      ["Oil change", "3 May", "89"],
      ["New brakes", "12 August", "340"],
      ["Inspection", "Due in March", "Not yet"],
    ],
  },
  {
    name: "House plants",
    path: "M6.800 14.500h10.400l-1.300 7H8.100zM12 14.500V8M12 11C7.300 11.400 4.700 8.900 4.500 4.700 9 4.500 11.900 6.900 12 11zM12 8.800c0-3.800 2.600-6.300 7.500-6.300.2 4.500-2.800 6.800-7.500 6.300z",
    you: "Keep track of my plants.",
    columns: ["Plant", "Water", "How it is"],
    rows: [
      ["The big fern", "Sundays", "Happy"],
      ["Lemon tree", "Twice a week", "Four lemons"],
      ["The orchid", "Once in ten days", "Sulking"],
    ],
  },
  {
    name: "Bees",
    path: "M12.00 1.70L16.24 4.15L16.24 9.05L12.00 11.50L7.76 9.05L7.76 4.15ZM7.30 9.90L11.54 12.35L11.54 17.25L7.30 19.70L3.06 17.25L3.06 12.35ZM16.70 9.90L20.94 12.35L20.94 17.25L16.70 19.70L12.46 17.25L12.46 12.35Z",
    you: "Start keeping my bees.",
    columns: ["Hive", "Queen", "Honey"],
    rows: [
      ["By the oak", "Seen 2 June", "14 kg"],
      ["By the shed", "Seen 9 June", "11 kg"],
      ["The new one", "Not yet", "0 kg"],
    ],
  },
];

/** What the list looks like for a name of the visitor's own. */
export const ownKind = (name: string): Omit<Kind, "path"> => ({
  name,
  you: `Keep my ${name}.`,
  columns: ["Name", "When", "Notes"],
  rows: [
    ["The first one", "Today", "Just say it"],
    ["The next one", "Tomorrow", "Or send a photo"],
    ["And so on", "Any day", "Ask any time"],
  ],
});

export type GraphNote = {
  name: string;
  fact: string;
  place: [x: number, y: number, z: number];
  size: number;
};

export const GRAPH_NOTES: GraphNote[] = [
  {
    name: "Mum",
    fact: "Wants to try pottery, and loves a blue glaze.",
    place: [-0.62, -0.3, 0.45],
    size: 9,
  },
  {
    name: "Pottery class",
    fact: "Mum brought it up in June.",
    place: [-0.95, -0.62, 0.1],
    size: 5,
  },
  { name: "Blue glaze", fact: "The glaze Mum always picks.", place: [-0.88, 0.02, 0.62], size: 5 },
  { name: "22 November", fact: "Mum’s birthday.", place: [-0.52, -0.8, 0.25], size: 5 },
  { name: "Iceland", fact: "You, Anna and Leo, from 4 April.", place: [0.02, 0.58, 0.72], size: 9 },
  { name: "Hotel Borg", fact: "Booked for four nights.", place: [-0.32, 0.86, 0.3], size: 5 },
  { name: "4 April", fact: "You fly to Iceland.", place: [0.12, 0.98, 0.25], size: 5 },
  {
    name: "Anna",
    fact: "Has your spare key. Coming to Iceland.",
    place: [0.48, 0.55, 0.62],
    size: 8,
  },
  { name: "No walnuts", fact: "Anna can’t have them.", place: [0.86, 0.72, 0.15], size: 5 },
  {
    name: "Leo",
    fact: "Size 34 in November. Swims on Thursdays.",
    place: [0.3, 0.22, 0.95],
    size: 8,
  },
  { name: "Swims on Thursdays", fact: "Thursdays at five.", place: [0.1, -0.08, 1.02], size: 5 },
  {
    name: "Home",
    fact: "The boiler, the tyres and the hallway belong to it.",
    place: [0.55, -0.35, 0.55],
    size: 9,
  },
  { name: "Boiler", fact: "Covered until 14 March 2031.", place: [0.92, -0.42, -0.05], size: 6 },
  {
    name: "Yearly service",
    fact: "Once a year, before winter.",
    place: [0.88, -0.8, -0.2],
    size: 5,
  },
  {
    name: "Norrby Heating",
    fact: "They fitted the boiler. Call them first.",
    place: [1.05, -0.05, -0.1],
    size: 5,
  },
  {
    name: "Hallway paint",
    fact: "Tikkurila F497. Two litres are left.",
    place: [0.4, -0.82, 0.4],
    size: 5,
  },
  { name: "Winter tyres", fact: "205/55 R16.", place: [0.72, 0.08, 0.75], size: 5 },
  { name: "Coffee", fact: "31 tasted so far.", place: [-0.28, 0.12, 0.98], size: 8 },
  { name: "Kenya AA", fact: "9 of 10, the best yet.", place: [-0.55, 0.34, 0.78], size: 5 },
  { name: "Training", fact: "Squat, 5 km and pull-ups.", place: [-0.7, 0.62, -0.35], size: 8 },
  { name: "Squat, 120 kg", fact: "Your best, on 1 October.", place: [-1, 0.42, -0.3], size: 5 },
  { name: "Work", fact: "The new price starts in January.", place: [0.05, -0.95, -0.2], size: 8 },
  { name: "New price, 49", fact: "A month, from January.", place: [-0.22, -0.72, -0.6], size: 5 },
];
export const GRAPH_LINKS: [number, number][] = [
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 2],
  [4, 5],
  [4, 6],
  [4, 7],
  [4, 9],
  [7, 8],
  [7, 9],
  [9, 10],
  [11, 12],
  [12, 13],
  [12, 14],
  [13, 14],
  [11, 15],
  [11, 16],
  [17, 18],
  [17, 0],
  [19, 20],
  [21, 22],
  [21, 11],
  [19, 17],
  [4, 0],
  [11, 9],
  [5, 7],
];

export type GraphQuestion = {
  question: string;
  app: DemoApp;
  /** The lines that the answer runs along, in order. */
  path: [number, number][];
  answer: string;
};
export const GRAPH_QUESTIONS: GraphQuestion[] = [
  {
    question: "Who is coming to Iceland?",
    app: "claude-ai",
    path: [
      [4, 6],
      [4, 9],
      [4, 7],
      [7, 8],
      [4, 5],
    ],
    answer: "Anna and Leo, on 4 April. Anna can’t have walnuts, so tell Hotel Borg.",
  },
  {
    question: "What do I fix before winter?",
    app: "another",
    path: [
      [11, 12],
      [12, 13],
      [13, 14],
      [11, 16],
    ],
    answer: "Book Norrby Heating for the yearly boiler service, and put the winter tyres on.",
  },
  {
    question: "What would Mum love?",
    app: "claude-ai",
    path: [
      [0, 3],
      [0, 1],
      [1, 2],
    ],
    answer: "A pottery class, with blue glaze. Her birthday is 22 November.",
  },
];

/** How much the memory joins in, from least to most. */
export const LEVELS = [
  { name: "Off", does: "Waits until you ask." },
  { name: "Light", does: "Looks things up when you ask. Saves only when you say so." },
  {
    name: "Balanced",
    does: "Looks things up when the topic fits. Saves what you conclude, quietly.",
  },
  { name: "Maximal", does: "Checks before every real question. Saves every step, and tells you." },
];
/** Things said in a chat, and the first level at which each is kept or looked up unasked. */
export const LEVEL_EXAMPLES = [
  { said: "Keep this: the boiler warranty.", does: "kept", from: 0 },
  { said: "What did we pay for the floor?", does: "looked up", from: 2 },
  { said: "We are going with the oak.", does: "kept", from: 2 },
  { said: "The first quote was far too high.", does: "kept", from: 3 },
];
