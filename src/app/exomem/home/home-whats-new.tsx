"use client";

import { useId, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { Modal } from "@/components/exomem/Modal";
import { Collapse } from "@/components/exomem/Transitions";
import { Chevron } from "./home-rows";
import type { WhatsNewFold, WhatsNewItem, WhatsNewSectionView } from "./home-view";
import styles from "./home.module.css";

/** One change: its title opens the full sentence underneath. A note with no title shows its sentence. */
function Change({ item }: { item: WhatsNewItem }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (item.title === null) {
    return (
      <li>
        <p className={styles.whatsNewUntitled}>{item.text}</p>
      </li>
    );
  }
  return (
    <li>
      <button
        type="button"
        className={`${styles.row} ${styles.rowOpens} ${styles.rowUnfolds}`}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={`${styles.rowText} ${styles.rowTitle}`}>{item.title}</span>
        <Chevron />
      </button>
      <Collapse open={open}>
        <p id={id} className={styles.whatsNewText}>
          {item.text}
        </p>
      </Collapse>
    </li>
  );
}

function Changes({ items }: { items: WhatsNewItem[] }) {
  return (
    <ul className={styles.whatsNewList}>
      {items.map((item) => (
        <Change key={item.key} item={item} />
      ))}
    </ul>
  );
}

/** One row that opens the changes behind it: a group, or the older days. */
function Fold({ fold }: { fold: WhatsNewFold }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={styles.whatsNewFold}>
      <button
        type="button"
        className={`${styles.row} ${styles.rowOpens} ${styles.rowUnfolds}`}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        <span
          className={`${styles.rowText} ${fold.count === null ? styles.rowMeta : styles.whatsNewGroup}`}
        >
          {fold.label}
        </span>
        {fold.count !== null && <span className={styles.rowMeta}>{fold.count}</span>}
        <Chevron />
      </button>
      <Collapse open={open}>
        <div id={id} className={fold.count === null ? undefined : styles.whatsNewInside}>
          <Changes items={fold.items} />
        </div>
      </Collapse>
    </div>
  );
}

/** What the last releases changed: one title per change. The newest are open, the rest folded. */
export function WhatsNewPane({
  view,
  unread,
  working,
  failed,
  onRead,
  onClose,
}: {
  view: WhatsNewSectionView;
  /** Whether "Got it" still has something to say to the server. */
  unread: boolean;
  /** That is on its way. */
  working: boolean;
  /** The last one did not save; the dot in the menu stays until one does. */
  failed: boolean;
  onRead: () => void;
  onClose: () => void;
}) {
  return (
    <Modal open onClose={onClose} title="What’s new" meta={view.days} placement="side">
      <Changes items={view.items} />
      {view.folds.length > 0 && (
        <div className={styles.whatsNewFolds}>
          {view.folds.map((fold) => (
            <Fold key={fold.key} fold={fold} />
          ))}
        </div>
      )}
      {failed && (
        <p className={styles.dialogText} role="alert">
          Couldn’t save. Try again.
        </p>
      )}
      {unread && (
        <div className={styles.paneActions}>
          <Button variant="primary" size="row" working={working} onClick={onRead}>
            {working ? "Saving…" : "Got it"}
          </Button>
        </div>
      )}
    </Modal>
  );
}
