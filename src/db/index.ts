import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { env } from "../env.js";
import * as schema from "./schema.js";

let instance: ReturnType<typeof create> | undefined;

function create() {
  const pool = new pg.Pool({ connectionString: env().DATABASE_URL, max: 5 });
  return drizzle(pool, { schema });
}

export function db() {
  instance ??= create();
  return instance;
}

export { schema };
