"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/exomem/Button";
import { Modal } from "@/components/exomem/Modal";
import { TextField } from "@/components/exomem/TextField";
import { Collapse } from "@/components/exomem/Transitions";
import {
  SOURCE_TOKEN_MAX_LENGTH,
  type SourceConnectionBlocked,
  type SourceConnectionOutcome,
} from "@/lib/exomem/cloud-source-connection-contract";
import { productHref } from "@/lib/exomem/product-href";
import {
  changeSourceConnection,
  NOT_RELEASED,
  readSourceConnection,
  SignedOutError,
  type SourceConnectionChange,
} from "./home-api";
import { dayMonthYear } from "./home-format";
import dialog from "./home-storage.module.css";
import styles from "./home.module.css";

const TOKEN_REFUSED = "ListenBrainz did not accept this token. Copy it again and paste it here.";
const NO_ANSWER = "ListenBrainz did not answer, so nothing was connected. Try again in a minute.";
const TOO_MANY = "Too many tries. Wait ten minutes, then try again.";
const UNCONFIRMED = "We could not confirm that. Try again.";
const OLDER_PLAYS = "For older plays, add your ListenBrainz export to Evermatter as a file.";

type Question = Extract<SourceConnectionOutcome, { state: "question" }>;
type Read = Awaited<ReturnType<typeof readSourceConnection>>;
type Step = "form" | "question" | "disconnect" | null;
/** `support` begins a last sentence that ends with a link to write to support. */
type Message = { text: string; error?: boolean; support?: string } | null;

/** What is in the way, and what helps. Nothing is connected after any of these. */
const BLOCKED: Record<SourceConnectionBlocked, NonNullable<Message>> = {
  after_move: {
    text: "Listening history is not ready for your memory yet. Your token is fine, and nothing is connected.",
  },
  title_taken: {
    text: "You already have a list named Music Plays, and your plays need that name. Rename your list, then connect ListenBrainz again. Your token is fine, and nothing is connected yet.",
  },
  title_twice: {
    text: "More than one of your lists is named Music Plays. Keep that name for one list and rename the others, then connect ListenBrainz again. Nothing is connected yet.",
  },
  other_account: {
    text: "This vault already follows another ListenBrainz account, so nothing is connected.",
    support: "To change the account,",
  },
  not_available: {
    text: "ListenBrainz is not available for your account yet, so nothing is connected.",
  },
};
function blockedBy(state: string): NonNullable<Message> | null {
  return Object.hasOwn(BLOCKED, state) ? BLOCKED[state as SourceConnectionBlocked] : null;
}

const OFF = {
  text: "Evermatter has paused fetching from ListenBrainz for now. You are still connected. When it is back, choose Fetch now.",
};
const CONNECTED = {
  off: OFF,
  started: { text: `Connected. Your newest plays are on their way. ${OLDER_PLAYS}` },
  waits: {
    text: "Connected. Your memory is stopped or read-only right now, so the first fetch waits. When it runs again, choose Fetch now.",
  },
  not_started: {
    text: "Connected, but the first fetch has not started. Choose Fetch now.",
    error: true,
    support: "If it still does not start,",
  },
};
const STARTED = {
  off: OFF,
  started: { text: "Started. New plays are on their way." },
  waits: {
    text: "Your memory is stopped or read-only right now, so the fetch waits. When it runs again, choose Fetch now.",
  },
  not_started: {
    text: "The fetch has not started. Try again in a minute.",
    error: true,
    support: "If it still does not start,",
  },
};

/**
 * The "Listening history" row: connect ListenBrainz with its user token, start the fetch again and
 * disconnect (`connect-listenbrainz-on-cloud`). The token stays in this component until ListenBrainz
 * has accepted or refused it, and the account name shown is always the server's.
 */
export function HomeListening({
  csrfToken,
  onSignedOut,
  onShown,
}: {
  csrfToken: string;
  onSignedOut: () => void;
  /** Says whether the row shows, so the heading over the services shows only with a row. */
  onShown: (shown: boolean) => void;
}) {
  const [view, setView] = useState<Read | null>(null);
  const [step, setStep] = useState<Step>(null);
  const [token, setToken] = useState("");
  const [question, setQuestion] = useState<Question | null>(null);
  const [busy, setBusy] = useState<SourceConnectionChange["action"] | "read" | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [message, setMessage] = useState<Message>(null);
  const working = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const next = await readSourceConnection();
      // Someone who never saw the row may never have been offered it, so a failed read shows nothing.
      setView((shown) =>
        next !== NOT_RELEASED && next.state === "unavailable" && (!shown || shown === NOT_RELEASED)
          ? shown
          : next
      );
      return next;
    } catch (error) {
      if (error instanceof SignedOutError) onSignedOut();
      return null;
    }
  }, [onSignedOut]);
  useEffect(() => {
    // The state is set after the answer arrives, not in the effect itself.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [refresh]);

  const shows = view !== null && view !== NOT_RELEASED;
  useLayoutEffect(() => onShown(shows), [shows, onShown]);
  if (view === null || view === NOT_RELEASED) return null;

  function open(next: Step) {
    setMessage(null);
    setTokenError(null);
    setDialogError(null);
    setStep(next);
  }
  function close() {
    if (working.current) return;
    setStep(null);
    setToken("");
    setQuestion(null);
  }

  /** Sends one change; null when the answer did not arrive or was no answer about the change. */
  async function change(body: SourceConnectionChange) {
    if (working.current) return null;
    working.current = true;
    setBusy(body.action);
    setMessage(null);
    setTokenError(null);
    setDialogError(null);
    try {
      return await changeSourceConnection(body, csrfToken);
    } catch (error) {
      if (error instanceof SignedOutError) onSignedOut();
      return { state: "failed" } as const;
    } finally {
      working.current = false;
      setBusy(null);
    }
  }

  async function connect(confirm?: string) {
    const result = await change({
      action: "connect",
      token,
      ...(confirm === undefined ? {} : { confirm }),
    });
    if (!result) return;
    const blocked = blockedBy(result.state);
    if (blocked) {
      close();
      setView({ state: "not_connected" });
      setMessage(blocked);
      return;
    }
    switch (result.state) {
      case "question":
        setQuestion(result);
        setStep("question");
        return;
      case "connected":
        close();
        setView(result.connection);
        setMessage(CONNECTED[result.fetch]);
        return;
      case "token_refused":
        setStep("form");
        setQuestion(null);
        setToken("");
        setTokenError(TOKEN_REFUSED);
        return;
      case "no_answer":
        setDialogError(NO_ANSWER);
        return;
      case "rate_limited":
        setDialogError(TOO_MANY);
        return;
      default: {
        setDialogError(UNCONFIRMED);
        // The answer may have been lost after the connection was made.
        const now = await refresh();
        if (typeof now === "object" && now?.state === "connected" && !now.expiresSoon) {
          close();
          setMessage({ text: "Connected. If no new plays arrive, choose Fetch now." });
        }
      }
    }
  }

  async function startAgain() {
    const result = await change({ action: "start" });
    if (!result) return;
    const blocked = blockedBy(result.state);
    if (blocked) {
      setView({ state: "not_connected" });
      setMessage(blocked);
    } else if (result.state === "connected") {
      setView(result.connection);
      setMessage(STARTED[result.fetch]);
    } else if (result.state === "not_connected") {
      setMessage({ text: "This connection has ended. Connect again to go on.", error: true });
      await refresh();
    } else {
      setMessage({ text: result.state === "rate_limited" ? TOO_MANY : UNCONFIRMED, error: true });
    }
  }

  async function disconnect() {
    const result = await change({ action: "disconnect" });
    if (!result) return;
    if (result.state === "not_connected") {
      close();
      setMessage({ text: "Disconnected. Your saved plays stay in your vault." });
      setView({ state: "not_connected" });
      // Home hides the row when this account is no longer offered a connection.
      await refresh();
    } else {
      setDialogError("That did not finish, so ListenBrainz may still be connected. Try again.");
    }
  }

  const connected = view.state === "connected" ? view : null;
  // After a disconnect, or once the connection ran out, the vault follows nobody.
  const follows = connected ? "follows" : "followed";

  function decline() {
    const previous = question?.previousAccount;
    close();
    setMessage({
      text: `Nothing changed. This vault ${follows} ${previous} on ListenBrainz.`,
      support: "To use a second account,",
    });
  }

  return (
    <div className={styles.rowGroup}>
      <div className={styles.row}>
        <div className={styles.rowText}>
          <span className={styles.rowTitle}>Listening history</span>
          <span className={styles.rowBody}>
            {view.state === "unavailable"
              ? "We can’t check your ListenBrainz connection right now."
              : view.state === "connected"
                ? `ListenBrainz, connected as ${view.account}`
                : view.state === "expired"
                  ? `Your ListenBrainz connection as ${view.account} has run out. Connect again to go on.`
                  : "Save the music you play, from ListenBrainz."}
          </span>
        </div>
        {view.state === "unavailable" && (
          <Button
            size="account"
            working={busy === "read"}
            onClick={async () => {
              setBusy("read");
              await refresh();
              setBusy(null);
            }}
          >
            {busy === "read" ? "Checking…" : "Try again"}
          </Button>
        )}
        {connected?.offered && (
          <Button
            size="account"
            working={busy === "start"}
            disabled={busy !== null}
            onClick={() => void startAgain()}
          >
            {busy === "start" ? "Starting…" : "Fetch now"}
          </Button>
        )}
        {(view.state === "not_connected" || view.state === "expired") && (
          <Button size="account" onClick={() => open("form")}>
            {view.state === "expired" ? "Connect again…" : "Connect…"}
          </Button>
        )}
      </div>
      {connected && (
        <div className={`${styles.row} ${styles.appRow}`}>
          <div className={styles.rowText}>
            <span className={styles.rowMeta}>
              {`${connected.expiresSoon ? "Runs out" : "Connected until"} ${dayMonthYear(connected.expiresAt)}`}
            </span>
          </div>
          <div className={styles.rowActions}>
            {connected.offered && connected.expiresSoon && (
              <Button size="account" disabled={busy !== null} onClick={() => open("form")}>
                Connect again…
              </Button>
            )}
            <button
              type="button"
              className={styles.linkButton}
              disabled={busy !== null}
              onClick={() => open("disconnect")}
            >
              Disconnect…
            </button>
          </div>
        </div>
      )}
      <Collapse open={message !== null}>
        <div className={styles.inlineStatus} role={message?.error ? "alert" : "status"}>
          {message?.text}
          {message?.support && (
            <>
              {` ${message.support} `}
              <a className={styles.inlineButton} href={productHref("/exomem/support")}>
                write to support
              </a>
              .
            </>
          )}
        </div>
      </Collapse>

      <Modal
        open={step === "form"}
        onClose={close}
        title="Connect ListenBrainz"
        width={420}
        placement="top"
        phoneFullWidth
      >
        <form
          className={dialog.content}
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            if (token.trim()) void connect();
          }}
        >
          <p className={dialog.text}>
            {`The first fetch saves only your newest plays. After that, Evermatter looks for new ones every few hours. ${OLDER_PLAYS}`}
          </p>
          <TextField
            label="User token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            code
            maxLength={SOURCE_TOKEN_MAX_LENGTH}
            value={token}
            readOnly={busy !== null}
            error={tokenError}
            hint="We only check it with ListenBrainz and do not keep it."
            onChange={(event) => {
              setToken(event.currentTarget.value);
              setTokenError(null);
            }}
          />
          <p className={dialog.text}>
            Copy the token from your{" "}
            <a
              className={styles.inlineButton}
              href="https://listenbrainz.org/settings/"
              target="_blank"
              rel="noopener noreferrer"
            >
              ListenBrainz settings
            </a>
            . Your plays on ListenBrainz are public. You can disconnect here at any time. A new
            token on ListenBrainz does not do that.
          </p>
          {dialogError && (
            <p className={`${dialog.text} ${dialog.problem}`} role="alert">
              {dialogError}
            </p>
          )}
          <Button
            type="submit"
            variant="primary"
            size="dialog"
            working={busy === "connect"}
            disabled={!token.trim()}
          >
            {busy === "connect" ? "Checking…" : "Connect"}
          </Button>
          <Button variant="ghost" size="dialog" disabled={busy !== null} onClick={close}>
            Cancel
          </Button>
        </form>
      </Modal>

      <Modal
        open={step === "question"}
        onClose={close}
        title="Is this a new name?"
        width={420}
        placement="top"
        phoneFullWidth
      >
        {question && (
          <>
            <p className={styles.dialogText}>
              {`This vault ${follows} ${question.previousAccount} on ListenBrainz. Your token belongs to ${question.account}. Is that the same listener under a new name?`}
            </p>
            <p className={styles.dialogText}>
              {`If you say yes, plays from ${question.account} join the same history.`}
            </p>
            {dialogError && (
              <p className={styles.dialogText} role="alert">
                {dialogError}
              </p>
            )}
            <Button
              variant="primary"
              size="dialog"
              working={busy === "connect"}
              onClick={() => void connect(question.question)}
            >
              {busy === "connect" ? "Connecting…" : "Yes, same listener"}
            </Button>
            <Button variant="ghost" size="dialog" disabled={busy !== null} onClick={decline}>
              No, keep it as it is
            </Button>
          </>
        )}
      </Modal>

      <Modal
        open={step === "disconnect"}
        onClose={close}
        title="Disconnect ListenBrainz?"
        width={400}
        placement="top"
        phoneFullWidth
      >
        <p className={styles.dialogText}>
          Your saved plays stay in your vault. Evermatter stops asking ListenBrainz within five
          minutes. Plays it fetched before then are still saved.
        </p>
        {dialogError && (
          <p className={styles.dialogText} role="alert">
            {dialogError}
          </p>
        )}
        <Button
          variant="primary"
          size="dialog"
          working={busy === "disconnect"}
          onClick={() => void disconnect()}
        >
          {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
        </Button>
        <Button variant="ghost" size="dialog" disabled={busy !== null} onClick={close}>
          Cancel
        </Button>
      </Modal>
    </div>
  );
}
