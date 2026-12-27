"use client";

import { CopyLine } from "../../landing/CopyLine";
import { EmailAddress } from "../../reading/EmailAddress";
import { useHydrated } from "../../reading/use-hydrated";
import styles from "./support.module.css";

/** The address to copy, and a button that opens the visitor's own mail program with it. */
export function WriteToUs({ name, host }: { name: string; host: string }) {
  const address = `${name}@${host}`;
  return (
    <div className={styles.write}>
      <CopyLine what="the email address" text={address}>
        <EmailAddress name={name} host={host} plain />
      </CopyLine>
      <a
        className={styles.button}
        // Not in what the server sends: programs that collect addresses read that.
        href={useHydrated() ? `mailto:${address}` : undefined}
      >
        Write an email
      </a>
    </div>
  );
}
