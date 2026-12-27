"use client";

import { useLayoutEffect, useRef, useState } from "react";

// A signature can still be discarded. Once the request leaves, only its answer can settle it.
export function useLockGate(onClose: () => void) {
  const attempt = useRef<AbortController | null>(null);
  const sending = useRef(false);
  const [sent, setSent] = useState(false);

  useLayoutEffect(() => {
    attempt.current = new AbortController();
    return () => attempt.current?.abort();
  }, []);

  function active() {
    return attempt.current?.signal.aborted === false;
  }

  function close() {
    if (sending.current || !active()) return false;
    attempt.current?.abort();
    onClose();
    return true;
  }

  function restart() {
    if (sending.current || !active()) return false;
    attempt.current?.abort();
    attempt.current = new AbortController();
    return true;
  }

  async function send<T>(request: () => Promise<T>) {
    if (sending.current || !active()) return;
    sending.current = true;
    setSent(true);
    try {
      return await request();
    } finally {
      sending.current = false;
      setSent(false);
    }
  }

  return { active, close, restart, signal: () => attempt.current!.signal, send, sent };
}
