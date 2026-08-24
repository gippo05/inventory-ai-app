import { sql } from "drizzle-orm";
import { pgEnum, pgTable, timestamp, uuid, boolean, text, index, unique, uniqueIndex } from "drizzle-orm/pg-core";

/** Persistence mirrors for the authoritative Organization migration. */
export const businessMembershipRole = pgEnum("business_membership_role", ["OWNER", "MANAGER", "CASHIER"]);

export const businesses = pgTable("businesses", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  createdBy: uuid("created_by").notNull(),
  bootstrapCompletedAt: timestamp("bootstrap_completed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const locations = pgTable("locations", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  name: text("name").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  businessIdIdx: index("locations_business_id_idx").on(table.businessId),
  idBusinessKey: unique("locations_id_business_key").on(table.id, table.businessId),
  oneActivePerBusiness: uniqueIndex("locations_one_active_per_business").on(table.businessId).where(sql`is_active`),
}));

export const businessMemberships = pgTable("business_memberships", {
  id: uuid("id").primaryKey().defaultRandom(),
  businessId: uuid("business_id").notNull(),
  userId: uuid("user_id").notNull(),
  role: businessMembershipRole("role").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  businessIdIdx: index("business_memberships_business_id_idx").on(table.businessId),
  userIdIdx: index("business_memberships_user_id_idx").on(table.userId),
  businessUserKey: unique("business_memberships_business_user_key").on(table.businessId, table.userId),
}));

export const organizationSchema = { businesses, locations, businessMemberships };
export type OrganizationDatabaseSchema = typeof organizationSchema;
