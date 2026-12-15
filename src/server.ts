import { buildApi } from "./api.js";
import { createPool, migrate } from "./db.js";

const pool = createPool();
await migrate(pool);
const app = buildApi(pool);
const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
console.log(`ledger API on http://127.0.0.1:${port}`);
