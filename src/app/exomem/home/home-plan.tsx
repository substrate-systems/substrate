"use client";

import type { CollectionFields } from "@/lib/exomem-hosted/cloud-collections";
import { SegmentedSwitch } from "@/components/exomem/SegmentedSwitch";
import type { AllRows } from "./collection-reads";
import { useCollectionRead, useCollectionView } from "./collection-state";
import { RowsTable } from "./collection-table";
import { Chosen, ExportTool, FilterTool } from "./collection-tools";
import { asFilters, chosen, FIRST_VIEW, nameOf, orderOf, plansHref } from "./collection-view";
import { itemsWord } from "./collection-words";
import { NameFind, useKnownTitle, useToday } from "./home-collection";
import { count } from "./home-format";
import { PageHead } from "./home-frame";
import { ListPlaceholder, OutOfReach, StillLoading } from "./library-parts";
import { PlanBoard, PlanLine, PlanTimeline } from "./plan-parts";
import { ON_PAGE, planFields, planOf } from "./plan-view";
import library from "./home-library.module.css";
import collections from "./home-collections.module.css";

const LOOKS = [
  { value: "plan", label: "Plan" },
  { value: "timeline", label: "Timeline" },
  { value: "board", label: "Board" },
  { value: "table", label: "Table" },
] as const;

/** One plan: a line through time first, and the same items as a timeline, a board or a table. */
export default function OnePlan({ id }: { id: string }) {
  const { view, show } = useCollectionView();
  const today = useToday();
  const about = useCollectionRead<CollectionFields>("collections/fields", { id });
  const named = [
    ...view.filters.map(({ field }) => field),
    ...(view.sort ? [view.sort.field] : []),
  ];
  const read = useCollectionRead<AllRows>("collections/all", {
    of: "plans",
    id,
    ...chosen({ ...FIRST_VIEW, filters: view.filters }, []),
    ...ON_PAGE,
  });
  const known = useKnownTitle("plans", id);
  const title = about.state === "live" ? about.value.title : (known ?? "Plan");
  const rows = read.state === "live" ? read.value.rows : [];
  const total = read.state === "live" ? read.value.total : null;
  const fields = planFields(rows, named);
  const as = LOOKS.find(({ value }) => value === view.as)?.value ?? "plan";
  const plan = planOf(rows, today);
  return (
    <>
      <PageHead
        page="plans"
        title={title}
        through={[{ href: plansHref(), title: "Plans" }]}
        aside={total === null ? "" : itemsWord(total)}
      />
      {/* Words behind the "#" are shown only for a plan that the memory has. */}
      {about.state === "live" && (
        <>
          <div className={collections.tools}>
            <NameFind field={nameOf({ fields, key: [] })} view={view} show={show} />
            <FilterTool fields={fields} view={view} show={show} />
            <ExportTool
              // A file holds the items of one question, and a new one ends it.
              key={JSON.stringify(view.filters.concat(view.days ? asFilters(view.days) : []))}
              of="plans"
              id={id}
              title={title}
              fields={fields}
              view={view}
              order={orderOf({ fields, key: [] }, "plans", view)}
              total={total}
              failed={read.state === "failed" || read.state === "refused"}
            />
            <div className={collections.switch} data-four="">
              <SegmentedSwitch
                size="row"
                label="Show as"
                value={as}
                onChange={(next) => show({ as: next === "plan" ? null : next })}
                options={LOOKS}
              />
            </div>
          </div>
          <Chosen fields={fields} view={view} show={show} />
        </>
      )}
      {read.state === "loading" ? (
        <>
          <StillLoading />
          <ListPlaceholder look="rows" />
        </>
      ) : read.state === "refused" && read.why === "absent" ? (
        <p className={library.empty}>This plan could not be found in your memory.</p>
      ) : read.state === "refused" && read.why === "no_field" ? (
        <p className={library.empty}>Nothing matches these filters.</p>
      ) : read.state !== "live" ? (
        <OutOfReach what="This plan" again={read.again} />
      ) : read.value.total === 0 ? (
        <p className={library.empty}>
          {view.filters.length > 0
            ? "Nothing matches these filters."
            : "This plan has no items yet."}
        </p>
      ) : (
        <>
          {as !== "table" && rows.length < read.value.total && (
            <p className={library.late} role="status">
              These are {count(rows.length)} of {count(read.value.total)} items. The table has the
              rest.
            </p>
          )}
          {as === "plan" ? (
            <PlanLine id={id} plan={plan} today={today} />
          ) : as === "timeline" ? (
            <PlanTimeline id={id} plan={plan} today={today} />
          ) : as === "board" ? (
            <PlanBoard id={id} plan={plan} />
          ) : (
            <RowsTable
              of="plans"
              id={id}
              about={{ fields, key: [] }}
              view={{ ...view, days: null }}
              show={show}
            />
          )}
        </>
      )}
    </>
  );
}
