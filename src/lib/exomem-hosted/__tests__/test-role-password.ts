import { createHash } from "node:crypto";

// The login roles that the PostgreSQL suites create (`substrate_app`, `exomem_gateway`, ...) belong
// to the whole cluster, not to a suite's schema. Every suite sets their password before it
// connects, so two suites that set different ones lock each other out. One password, set by each
// suite, keeps the logins valid whichever suite ran last. Suites run in separate processes, so the
// password is derived from the test database's address, which every process reads the same, and
// no password literal sits in the repository.
export const TEST_ROLE_PASSWORD = createHash("sha256")
  .update(`substrate-test-login-roles:${process.env.EXOMEM_TEST_DATABASE_URL ?? ""}`)
  .digest("hex");
