import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { Ledger, LedgerError } from "./ledger.js";

const STATUS: Record<LedgerError["code"], number> = {
  insufficient_funds: 422,
  not_found: 404,
  currency_mismatch: 422,
  idempotency_conflict: 409,
  invalid: 400,
  hold_not_active: 409,
  already_reversed: 409,
};

const cents = z.number().int().refine(Number.isSafeInteger, "must be a safe integer");
const accountBody = z.object({
  id: z.string().regex(/^[a-z0-9:_-]{1,64}$/),
  name: z.string().min(1).max(200),
  type: z.enum(["asset", "liability", "equity", "revenue", "expense"]),
  currency: z.string().regex(/^[A-Z]{3}$/),
  allowNegative: z.boolean().optional(),
});
const transferBody = z.union([
  z.object({ from: z.string(), to: z.string(), amount: cents.positive(), description: z.string().max(500).optional() }),
  z.object({
    legs: z
      .array(z.object({ account: z.string(), amount: cents }))
      .min(2)
      .max(50),
    description: z.string().max(500).optional(),
  }),
]);
const holdBody = z.object({
  account: z.string(),
  amount: cents.positive(),
  ttlSeconds: z.number().int().positive().optional(),
});
const captureBody = z.object({ to: z.string(), amount: cents.positive().optional() });
const idemKey = z.string().min(8).max(200);

export function buildApi(pool: pg.Pool): FastifyInstance {
  const app = Fastify({ logger: false });
  const ledger = new Ledger(pool);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof LedgerError)
      return reply.status(STATUS[err.code]).send({ error: err.code, message: err.message });
    if (err instanceof z.ZodError) return reply.status(400).send({ error: "invalid", issues: err.issues });
    const code = (err as { code?: string }).code;
    if (code === "23505") return reply.status(409).send({ error: "conflict", message: "already exists" });
    if (code === "23514")
      return reply.status(422).send({ error: "rejected", message: "a ledger invariant would be broken" });
    return reply.status(500).send({ error: "internal" });
  });

  const key = (headers: Record<string, unknown>) => idemKey.parse(headers["idempotency-key"]);

  app.get("/health", async () => ({ ok: true }));

  app.post("/accounts", async (req, reply) => {
    await ledger.createAccount(accountBody.parse(req.body));
    return reply.status(201).send(await ledger.account(accountBody.parse(req.body).id));
  });

  app.get<{ Params: { id: string } }>("/accounts/:id", async (req) => ledger.account(req.params.id));

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>("/accounts/:id/statement", async (req) => {
    await ledger.account(req.params.id);
    return ledger.statement(req.params.id, Math.min(Number(req.query.limit ?? 50) || 50, 500));
  });

  // Idempotency-Key is required on every money-moving request: clients must be able to retry safely.
  app.post("/transfers", async (req, reply) => {
    const body = transferBody.parse(req.body);
    const k = key(req.headers);
    const r =
      "legs" in body
        ? await ledger.post({ idempotencyKey: k, legs: body.legs, description: body.description ?? "" })
        : await ledger.move(body.from, body.to, body.amount, k, body.description ?? "");
    return reply
      .status(r.replayed ? 200 : 201)
      .header("idempotent-replayed", String(r.replayed))
      .send(r);
  });

  app.post("/holds", async (req, reply) => {
    const b = holdBody.parse(req.body);
    const r = await ledger.hold({
      idempotencyKey: key(req.headers),
      account: b.account,
      amount: b.amount,
      ttlSeconds: b.ttlSeconds,
    });
    return reply.status(r.replayed ? 200 : 201).send(r);
  });

  app.post<{ Params: { id: string } }>("/holds/:id/capture", async (req, reply) => {
    const b = captureBody.parse(req.body);
    const r = await ledger.capture(req.params.id, b.to, b.amount);
    return reply.status(r.replayed ? 200 : 201).send(r);
  });

  app.post<{ Params: { id: string } }>("/holds/:id/release", async (req, reply) => {
    await ledger.release(req.params.id);
    return reply.status(204).send();
  });

  app.post<{ Params: { id: string } }>("/entries/:id/reverse", async (req, reply) => {
    const r = await ledger.reverse(req.params.id, key(req.headers));
    return reply.status(r.replayed ? 200 : 201).send(r);
  });

  return app;
}
