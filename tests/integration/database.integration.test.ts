import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDatabaseConnection, type DatabaseConnection } from "../../src/shared/infrastructure/database/client";
import { platformHealth } from "../../src/shared/infrastructure/database/schema";
import { DrizzleTransactionManager } from "../../src/shared/infrastructure/database/transaction-manager";

describe("local PostgreSQL integration", () => {
  let connection: DatabaseConnection;

  beforeAll(async () => {
    connection = createDatabaseConnection();
    try {
      await connection.sql`select 1`;
    } catch (error) {
      await connection.close();
      throw new Error(`Local PostgreSQL is not reachable. Run "npm run db:start" first. ${String(error)}`, { cause: error });
    }
  });

  afterAll(async () => {
    await connection?.close();
  });

  it("writes and reads through the Drizzle infrastructure adapter", async () => {
    const id = `integration-${Date.now()}`;
    await connection.db.insert(platformHealth).values({ id, status: "ready" });
    const rows = await connection.db.select().from(platformHealth).where(eq(platformHealth.id, id));

    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("ready");

    await connection.db.delete(platformHealth).where(eq(platformHealth.id, id));
  });

  it("rolls back a failed caller-owned transaction", async () => {
    const id = `rollback-${Date.now()}`;

    await expect(
      connection.db.transaction(async (transaction) => {
        await transaction.insert(platformHealth).values({ id, status: "ready" });
        throw new Error("intentional rollback");
      }),
    ).rejects.toThrow("intentional rollback");

    const rows = await connection.db.select().from(platformHealth).where(eq(platformHealth.id, id));
    expect(rows).toHaveLength(0);
  });

  it("binds the shared transaction contract to one PostgreSQL transaction", async () => {
    const id = `manager-rollback-${Date.now()}`;
    const transactionManager = new DrizzleTransactionManager(connection);

    await expect(
      transactionManager.withinTransaction(async (transaction) => {
        await transaction.query("insert into platform_health (id, status) values ($1, $2)", [id, "ready"]);
        throw new Error("intentional manager rollback");
      }),
    ).rejects.toThrow("intentional manager rollback");

    const rows = await connection.db.select().from(platformHealth).where(eq(platformHealth.id, id));
    expect(rows).toHaveLength(0);
  });
});
