"use client";

import { useId, useState } from "react";
import { Button } from "@/components/exomem/Button";
import { Modal } from "@/components/exomem/Modal";
import { Collapse } from "@/components/exomem/Transitions";
import { Chevron } from "./home-rows";
import type { WhatsNewItem, WhatsNewSectionView } from "./home-view";
import styles from "./home.module.css";

const OLDER_ID = "home-whats-new-older";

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

/** What the last releases changed: one title per change, newest days first, older days folded. */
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
  const [olderOpen, setOlderOpen] = useState(false);
  return (
    <Modal open onClose={onClose} title="What’s new" meta={view.days} placement="side">
      <Changes items={view.items} />
      {view.older && (
        <div className={styles.whatsNewOlder}>
          <button
            type="button"
            className={`${styles.row} ${styles.rowOpens} ${styles.rowUnfolds}`}
            aria-expanded={olderOpen}
            aria-controls={OLDER_ID}
            onClick={() => setOlderOpen((value) => !value)}
          >
            <span className={`${styles.rowText} ${styles.rowMeta}`}>{view.older.label}</span>
            <Chevron />
          </button>
          <Collapse open={olderOpen}>
            <div id={OLDER_ID}>
              <Changes items={view.older.items} />
            </div>
          </Collapse>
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
