import { mintCodeWrap } from "../../_lock/codes";
import { base64url, keyCheckValue, newRoot } from "../../_lock/lock-format";
import type { LockedRoutes } from "./home-fixture";

/** A sample floor for the guesses that an unlock password must withstand. */
const GUESSES = 10 ** 10;

export const LOCK_CELL = "abcdefghijklmn23";
const LOCK_TENANT = "44444444-4444-4444-8444-444444444444";
export const LOCK_SESSION = "55555555-5555-4555-8555-555555555555";

export async function lockedCellRoutes() {
  const root = newRoot();
  const recovery = await mintCodeWrap({
    kind: "recovery",
    root,
    cellId: LOCK_CELL,
    rootKeyVersion: 1,
    tenantId: LOCK_TENANT,
    codeKeyVersion: 1,
  });
  const routes: LockedRoutes = {
    status: {
      cellId: LOCK_CELL,
      tenantId: LOCK_TENANT,
      ceremonyKeyRegistered: true,
      enabled: true,
      enabledAt: "2026-10-01T09:00:00Z",
      rootKeyVersion: 1,
      savedCodeConfirmed: true,
      totpRequired: false,
      totpLocked: false,
      nextCodeKeyVersion: 2,
      activeCodeKeys: [],
      passwordPausedUntil: null,
      passwordFloorGuesses: GUESSES,
      sessionId: LOCK_SESSION,
      serverNow: new Date().toISOString(),
      readAt: Date.now(),
      waitHours: 168,
      wait: null,
      wraps: [
        {
          wrapId: "00000000-0000-4000-8000-000000000001",
          method: "recovery_code",
          createdAt: "2026-10-01T09:00:00Z",
        },
      ],
    },
    codeWrap: {
      wrapId: "00000000-0000-4000-8000-000000000001",
      wrap: recovery.wrap,
      keyCheckValue: base64url(keyCheckValue(root, LOCK_CELL, 1)),
      rootKeyVersion: 1,
    },
  };
  return { root, recoveryCode: recovery.code, routes };
}
