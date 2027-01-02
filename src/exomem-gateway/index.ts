import { limitQueryTime } from "../lib/db/pg-sql";
import { gatewayCloudUpstream } from "./cloud-upstream";
import { adoptSettingAliases } from "./env-aliases";
import { createGatewayServer, drainGatewayServer, validateGatewayEnvironment } from "./server";

// The gateway's queries read or write a few rows by an index, so a normal one ends far below this. It
// is also as long as a call may wait for its slot. A query that never ends would keep its slot for good.
const QUERY_LIMIT_MS = 10_000;

adoptSettingAliases();
limitQueryTime(QUERY_LIMIT_MS);
validateGatewayEnvironment();
// The D5 hold and timeout settings: a missing or invalid one stops the start here.
gatewayCloudUpstream();
const port = Number(process.env.EXOMEM_GATEWAY_PORT ?? 8080);
if (!Number.isInteger(port) || port < 1 || port > 65_535)
  throw new Error("EVERMATTER_GATEWAY_PORT (or EXOMEM_GATEWAY_PORT) is invalid");

const server = createGatewayServer();
server.listen(port, "0.0.0.0");
process.once("SIGTERM", () => void drainGatewayServer(server));
process.once("SIGINT", () => void drainGatewayServer(server));
