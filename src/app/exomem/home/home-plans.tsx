"use client";

import Link from "next/link";
import type { CollectionList } from "@/lib/exomem-hosted/cloud-collections";
import type { AllRows } from "./collection-reads";
import { useCollectionRead } from "./collection-state";
import { collectionHref } from "./collection-view";
import { itemsWord } from "./collection-words";
import { useToday } from "./home-collection";
import { byFolder, ListState, useSeen } from "./home-collections";
import { PageHead } from "./home-frame";
import { Grey, Line } from "./home-placeholders";
import { StillLoading } from "./library-parts";
import { Rail } from "./plan-parts";
import { IN_LIST, nextItem, planOf, type Standing } from "./plan-view";
import collections from "./home-collections.module.css";
import styles from "./home-plans.module.css";

const SAYS: Record<Standing, string> = {
  late: "Late",
  now: "Under way",
  next: "Next",
  wait: "Waiting",
  none: "To come",
  idea: "An idea",
  area: "An area",
  done: "Done",
  dropped: "Dropped",
  away: "Put away",
};

function PlanRow({ id, title, count: number }: CollectionList["collections"][number]) {
  const { box, seen } = useSeen<HTMLLIElement>();
  const today = useToday();
  const read = useCollectionRead<AllRows>(
    "collections/all",
    seen && number !== 0 ? { of: "plans", id, ...IN_LIST } : null
  );
  const whole = read.state === "live" && read.value.rows.length === read.value.total;
  const plan = whole ? planOf(read.value.rows, today) : null;
  const next = plan && nextItem(plan);
  return (
    <li ref={box}>
      <Link href={collectionHref("plans", id)} className={styles.plan}>
        <span>
          <b>{title}</b>
          {plan && <Rail plan={plan} most={0} />}
        </span>
        <span>
          {number === 0 ? (
            <small>No items yet</small>
          ) : next ? (
            <>
              <small>{SAYS[next.standing]}</small>
              <span>{next.title}</span>
            </>
          ) : plan ? (
            <small>{plan.done.length > 0 ? "All done" : "Nothing to do"}</small>
          ) : read.state === "live" ? (
            // A part of a plan does not say what comes next in the whole.
            <small>{itemsWord(read.value.total)}</small>
          ) : read.state === "loading" ? null : (
            <small>Can’t be read right now</small>
          )}
        </span>
        <em>{next?.when}</em>
      </Link>
    </li>
  );
}

export function PlansPlaceholder({ first }: { first?: boolean }) {
  return (
    <Grey first={first} className={styles.plans}>
      {[140, 110, 170].map((width) => (
        <span key={width} className={styles.plan}>
          <span>
            <b>
              <Line width={width} />
            </b>
          </span>
          <span>
            <Line width={220} />
          </span>
          <em>
            <Line width={70} />
          </em>
        </span>
      ))}
    </Grey>
  );
}

/** Home's "Plans": each plan with its own next step. Items of two plans never stand together. */
export default function Plans() {
  const read = useCollectionRead<CollectionList>("collections/list", { of: "plans" });
  return (
    <>
      <PageHead page="plans" />
      <ListState
        what="Your plans"
        read={read}
        none="Ask your assistant to keep a plan for you, with what comes next and by when."
      />
      {read.state === "loading" && (
        <>
          <StillLoading />
          <PlansPlaceholder />
        </>
      )}
      {read.state === "live" &&
        byFolder(read.value.collections).map(([folder, all]) => (
          <section key={folder} className={collections.folder}>
            {folder && <h2>{folder}</h2>}
            <ul className={styles.plans}>
              {all.map((each) => (
                <PlanRow key={each.id} {...each} />
              ))}
            </ul>
          </section>
        ))}
    </>
  );
}
