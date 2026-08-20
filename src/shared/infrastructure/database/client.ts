import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";

import * as schema from "./schema";

export const LOCAL_DATABASE_URL = "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
export type AppDatabase = PostgresJsDatabase<typeof schema>;

export interface DatabaseConnection {
  readonly sql: Sql;
  readonly db: AppDatabase;
  close(): Promise<void>;
}

export function createDatabaseConnection(connectionString = process.env.DATABASE_URL ?? LOCAL_DATABASE_URL): DatabaseConnection {
  const sql = postgres(connectionString, { max: 5, connect_timeout: 5 });
  const db = drizzle(sql, { schema });

  return {
    sql,
    db,
    close: () => sql.end({ timeout: 5 }),
  };
}
