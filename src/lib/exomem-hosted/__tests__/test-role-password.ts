// The login roles that the PostgreSQL suites create (`substrate_app`, `exomem_gateway`, ...) belong
// to the whole cluster, not to a suite's schema. Every suite sets their password before it
// connects, so two suites that set different ones lock each other out. One password, set by each
// suite, keeps the logins valid whichever suite ran last.
export const TEST_ROLE_PASSWORD = "exomem-suite-role-test";
