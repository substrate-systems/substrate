import { collectionRow } from "@/lib/exomem-hosted/collection-row";
import type {
  CollectionGroups,
  CollectionRows,
  Refused,
} from "@/lib/exomem-hosted/cloud-collections";

/** One question to the memory: its answer, or an error when there is none. */
export type Ask = (operation: string, body: Record<string, unknown>) => Promise<unknown>;

export const refused = <T extends object>(answer: T | Refused): answer is Refused =>
  "refused" in answer;

type Body = Record<string, unknown>;
export type AllRows = Pick<CollectionRows, "rows" | "total">;
export type RowsPage = AllRows & { continuation: string | null };

/** The most rows of one answer. The memory gives fewer where the rows are large. */
const IN_ONE = 200;
/** A page of a table waits for no more answers than this, and then shows what it has. */
const FOR_A_PAGE = 6;
/** One row can take many answers; past this it is no row that a page could show. */
const FOR_A_ROW = 100;

type Reach = {
  most: number;
  answers: number;
  /** The next read goes on where this one ends, so it never ends inside a row. */
  goesOn?: boolean;
  from?: string | null;
};

/** Rows from a mark on, in as many answers as `most` rows take, or as `answers` allows. */
async function readRows(
  ask: Ask,
  body: Body,
  { most, answers, goesOn = false, from = null }: Reach,
  onPart?: (read: number) => void
): Promise<RowsPage | Refused> {
  const rows: AllRows["rows"] = [];
  let continuation = from;
  let text = "";
  /** Where the part of a large row ended, and how many answers that row has taken. */
  let inside = { end: 0, asked: 0 };
  for (let asked = 1; ; asked += 1) {
    const answer = (await ask("collections/rows", {
      ...body,
      limit: Math.min(IN_ONE, most - rows.length),
      ...(continuation && { continuation }),
    })) as CollectionRows | Refused;
    if (refused(answer)) return answer;
    const { part } = answer;
    if (part) {
      if (part.start !== inside.end || inside.asked >= FOR_A_ROW) throw new Error("no whole row");
      text += part.text;
      inside = { end: part.end, asked: inside.asked + 1 };
      if (part.end >= part.total) {
        rows.push(collectionRow((JSON.parse(text) as { row: Body }).row));
        text = "";
        inside = { end: 0, asked: 0 };
      }
    }
    rows.push(...answer.rows);
    continuation = answer.continuation;
    onPart?.(rows.length);
    const whole = inside.end === 0;
    if (!continuation || (whole && rows.length >= most) || (asked >= answers && (whole || !goesOn)))
      return { rows, total: answer.total, continuation };
    if (!part && answer.rows.length === 0) throw new Error("no rows, and more to come");
  }
}

/** One page of a table. It can hold fewer rows than asked for, and then says where it ended. */
export const readPage = (
  ask: Ask,
  { limit, continuation, ...body }: Body
): Promise<RowsPage | Refused> => {
  const from = typeof continuation === "string" ? continuation : null;
  const read = () =>
    readRows(ask, body, { most: Number(limit), answers: FOR_A_PAGE, goesOn: true, from });
  return from ? read() : twice(read);
};

/** What changed while it was read is read again from its beginning, once. */
async function twice<T extends object>(read: () => Promise<T | Refused>): Promise<T | Refused> {
  const first = await read();
  return refused(first) && first.refused === "changed" ? read() : first;
}

/**
 * The rows of one question, up to `most` and in up to `answers` answers; `total` says whether these
 * are all. Rows of two states of a collection never stand together: the memory refuses to go on
 * after a change. An `onPart` that throws ends the read.
 */
export const everyRow = (
  ask: Ask,
  { most, answers, ...body }: Body & { most: number; answers: number },
  onPart?: (read: number) => void
): Promise<AllRows | Refused> => twice(() => readRows(ask, body, { most, answers }, onPart));

/** The server's own ceiling is 1,000 groups, 200 in one answer. */
const ANSWERS = 5;
/** How long to wait before each new try, while the memory is busy with another long count. */
const WAITS = [500, 1_000, 2_000];

/**
 * Every group of one question. The memory first counts with its short time limit. Only where that
 * is not enough is it asked for the longer one, which it gives to one question at a time: the
 * `small` bars of a card and of the strip of days, which nobody asked for, go without.
 */
export async function everyGroup(
  ask: Ask,
  { small, ...body }: Body,
  waits = WAITS
): Promise<CollectionGroups | Refused> {
  const first = await groupsOf(ask, body);
  if (small || body.plain || !refused(first) || first.refused !== "too_long") return first;
  const long = () => groupsOf(ask, { ...body, long: true });
  let answer = await long();
  for (const wait of waits) {
    if (!refused(answer) || answer.refused !== "busy") break;
    await new Promise((done) => setTimeout(done, wait));
    answer = await long();
  }
  return answer;
}

const groupsOf = (ask: Ask, body: Body): Promise<CollectionGroups | Refused> =>
  twice(async () => {
    const groups: CollectionGroups["groups"] = [];
    let continuation: string | null = null;
    for (let part = 1; ; part += 1) {
      const answer = (await ask("collections/groups", {
        ...body,
        ...(continuation && { continuation }),
      })) as CollectionGroups | Refused;
      if (refused(answer)) return answer;
      groups.push(...answer.groups);
      continuation = answer.continuation;
      if (!continuation || part === ANSWERS)
        return {
          ...answer,
          groups: oneEmpty(groups, (body.measure as { op: string }).op),
          continuation: null,
          cut: answer.cut || continuation !== null,
        };
    }
  });

/** No field, no value and an empty text are three groups of the memory, and one for a person. */
const isEmpty = (value: unknown) => value === null || value === "";
function oneEmpty(groups: CollectionGroups["groups"], op: string): CollectionGroups["groups"] {
  const empty = groups.filter(({ value }) => isEmpty(value));
  if (empty.length < 2) return groups;
  const held = empty.flatMap(({ measured }) => (measured === null ? [] : [measured]));
  const sum = held.reduce((all, each) => all + each, 0);
  const measured = {
    min: Math.min(...held),
    max: Math.max(...held),
    // Two averages make no average.
    avg: held.length === 1 ? held[0] : null,
  }[op];
  const one = {
    value: null,
    rows: empty.reduce((all, { rows }) => all + rows, 0),
    measured: held.length === 0 ? null : measured === undefined ? sum : measured,
  };
  // The memory gives the largest first, and the joined one has grown.
  const joined = groups.flatMap((group) =>
    group === empty[0] ? [one] : isEmpty(group.value) ? [] : [group]
  );
  const size = ({ measured }: { measured: number | null }) => measured ?? -Infinity;
  return joined.sort((one, other) => (size(one) === size(other) ? 0 : size(other) - size(one)));
}
