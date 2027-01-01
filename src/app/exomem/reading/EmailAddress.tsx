"use client";

import { useHydrated } from "./use-hydrated";

/**
 * An email address that a person can read, select and copy with or without scripts. What the
 * server sends has an unseen space on each side of the @, so no reader of the page's code finds
 * an address in it. Once the scripts run it is whole, and a link unless `plain`.
 */
export function EmailAddress({
  name,
  host,
  plain = false,
}: {
  name: string;
  host: string;
  plain?: boolean;
}) {
  const address = `${name}@${host}`;
  if (!useHydrated())
    return (
      <span>
        {name}
        <span hidden> </span>@<span hidden> </span>
        {host}
      </span>
    );
  return plain ? <span>{address}</span> : <a href={`mailto:${address}`}>{address}</a>;
}
