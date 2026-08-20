import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

export const platformHealth = pgTable("platform_health", {
  id: text("id").primaryKey(),
  status: text("status").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
