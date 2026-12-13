import { execFile } from "node:child_process";
import { join } from "node:path";
import { z } from "zod";

const MARKUP_CHECK_DEADLINE_MS = 2_000;
const MAX_ACTIVE_CHECKS = 2;
const CheckResult = z.enum(["plain", "markup", "too_complex"]);
type MarkupCheck = z.infer<typeof CheckResult> | "busy" | "unavailable";

let activeChecks = 0;

export async function homePasteMarkup(text: string): Promise<MarkupCheck> {
  // Bound parser CPU and memory without holding a queue of owner text.
  if (activeChecks >= MAX_ACTIVE_CHECKS) return "busy";
  activeChecks += 1;
  return new Promise<MarkupCheck>((resolve) => {
    const deadline = performance.now() + MARKUP_CHECK_DEADLINE_MS;
    let child: ReturnType<typeof execFile>;
    try {
      child = execFile(
        process.execPath,
        [
          "--max-old-space-size=96",
          // Next traces this static path. The build bundles the parser and its dependencies here.
          join(process.cwd(), "dist/home-paste-check.mjs"),
        ],
        {
          encoding: "utf8",
          env: { NODE_ENV: "production" },
          timeout: MARKUP_CHECK_DEADLINE_MS,
          killSignal: "SIGKILL",
          maxBuffer: 64,
        },
        (error, stdout) => {
          // V8 aborts at the heap cap above, so SIGABRT means the text was too large to parse,
          // not that the checker is down.
          if (
            (error?.killed && error.signal === "SIGKILL") ||
            error?.signal === "SIGABRT" ||
            performance.now() >= deadline
          ) {
            resolve("too_complex");
            return;
          }
          const result = CheckResult.safeParse(stdout);
          resolve(!error && result.success ? result.data : "unavailable");
        }
      );
    } catch {
      activeChecks -= 1;
      resolve("unavailable");
      return;
    }
    // A signaling error can reach the callback before the child closes.
    child.once("close", () => {
      activeChecks -= 1;
    });
    // The callback reports failed startup and exit. A closed pipe must not crash the web process.
    child.stdin?.on("error", () => {});
    child.stdin?.end(text);
  });
}
