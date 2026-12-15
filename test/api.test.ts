import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApi } from "../src/api.js";
import { setup, wallets } from "./helpers.js";

let pool: pg.Pool;
let app: FastifyInstance;
let ids: string[];

beforeAll(async () => {
  const s = await setup("api");
  pool = s.pool;
  ids = await wallets(s.ledger, "api:", 2, 10_000);
  app = buildApi(pool);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const post = (url: string, payload: unknown, key?: string) =>
  app.inject({ method: "POST", url, payload: payload as object, headers: key ? { "idempotency-key": key } : {} });

it("creates accounts and rejects bad input", async () => {
  const ok = await post("/accounts", { id: "api:new", name: "New", type: "liability", currency: "USD" });
  expect(ok.statusCode).toBe(201);
  expect(ok.json()).toMatchObject({ id: "api:new", balance: 0, available: 0 });
  expect((await post("/accounts", { id: "api:new", name: "Dup", type: "liability", currency: "USD" })).statusCode).toBe(
    409,
  );
  expect((await post("/accounts", { id: "BAD ID", name: "x", type: "liability", currency: "USD" })).statusCode).toBe(
    400,
  );
});

it("requires an idempotency key and replays retries", async () => {
  const body = { from: ids[0], to: ids[1], amount: 1_500 };
  expect((await post("/transfers", body)).statusCode).toBe(400);
  const first = await post("/transfers", body, "api-transfer-0001");
  const again = await post("/transfers", body, "api-transfer-0001");
  expect(first.statusCode).toBe(201);
  expect(again.statusCode).toBe(200);
  expect(again.headers["idempotent-replayed"]).toBe("true");
  expect(again.json().entryId).toBe(first.json().entryId);
  expect((await post("/transfers", { ...body, amount: 1 }, "api-transfer-0001")).statusCode).toBe(409);
});

it("maps ledger errors to HTTP statuses", async () => {
  const r = await post("/transfers", { from: ids[0], to: ids[1], amount: 10_000_000 }, "api-transfer-0002");
  expect(r.statusCode).toBe(422);
  expect(r.json().error).toBe("insufficient_funds");
  expect((await app.inject({ method: "GET", url: "/accounts/api:missing" })).statusCode).toBe(404);
});

it("runs the hold lifecycle and serves a statement", async () => {
  const h = await post("/holds", { account: ids[0], amount: 1_000 }, "api-hold-00001");
  expect(h.statusCode).toBe(201);
  const cap = await post(`/holds/${h.json().holdId}/capture`, { to: ids[1], amount: 400 });
  expect(cap.statusCode).toBe(201);
  const st = await app.inject({ method: "GET", url: `/accounts/${ids[0]}/statement` });
  expect(st.json()[0]).toMatchObject({ amount: -400, running_balance: 10_000 - 1_500 - 400 });
});
