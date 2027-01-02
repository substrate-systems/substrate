import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { after, afterEach, before, describe, it } from "node:test";
import { __resetPgSqlPoolForTests, limitQueryTime, sql } from "../pg-sql";

/**
 * A stand-in database: it accepts every connection, answers a query that holds `works`, and never
 * answers another one.
 */
const connections: Socket[] = [];
const database = createServer((socket) => {
  connections.push(socket);
  socket.on("error", () => undefined);
  let started = false;
  socket.on("data", (data) => {
    if (!started) {
      started = true;
      // AuthenticationOk, then ReadyForQuery.
      socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]));
    } else if (data.includes("works")) {
      // CommandComplete, then ReadyForQuery.
      const done = Buffer.from("SELECT 0\0");
      socket.write(Buffer.from([0x43, 0, 0, 0, 4 + done.length]));
      socket.write(Buffer.concat([done, Buffer.from([0x5a, 0, 0, 0, 5, 0x49])]));
    }
  });
});

describe("the time limit for a query of the shared pool", () => {
  const previousUrl = process.env.DATABASE_URL;
  before(async () => {
    database.listen(0, "127.0.0.1");
    await once(database, "listening");
    const address = database.address();
    assert.ok(address && typeof address !== "string");
    process.env.DATABASE_URL = `postgres://gateway@127.0.0.1:${address.port}/test?sslmode=disable`;
  });
  afterEach(async () => {
    for (const connection of connections.splice(0)) connection.destroy();
    await __resetPgSqlPoolForTests();
  });
  after(() => {
    database.close();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
  });

  // This one runs first, because the limit stays for the whole process.
  it("does not exist for a process that sets none, such as the web app", async () => {
    let ended = false;
    const query = sql`SELECT never`.finally(() => (ended = true));
    query.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(ended, false);
    connections[0].destroy();
    await assert.rejects(query);
  });

  it("ends a query that never answers, closes its connection and serves the next query", async () => {
    limitQueryTime(200);
    await assert.rejects(sql`SELECT never`, /Query read timeout/);
    if (!connections[0].destroyed) await once(connections[0], "close");
    assert.equal((await sql`SELECT works`).rowCount, 0);
    assert.equal(connections.length, 2, "the next query got a new connection");
  });
});
