import { and, asc, eq } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Sql } from "postgres";

import { asActorId, asBusinessId, asLocationId, asMembershipId, type ActorId, type BusinessId, type LocationId, type MembershipId } from "../../../shared/primitives/identifiers";
import type { TransactionContext } from "../../../shared/primitives/transaction";
import type { OrganizationBootstrapRepository, OrganizationBootstrapRepositoryFactory } from "../application/commands/bootstrap-business";
import type { AuthoritativeLocation, AuthoritativeMembership } from "../application/execution-context";
import {
  MembershipRepositoryError,
  type MembershipManagementRepository,
  type MembershipManagementRepositoryFactory,
} from "../application/membership-management";
import type { Business, BusinessMembership, Location } from "../domain/entities";
import { isOrganizationRole } from "../../../shared/primitives/organization-role";
import { businessMemberships, businesses, locations, organizationSchema, type OrganizationDatabaseSchema } from "./schema";

type OrganizationDatabase = PostgresJsDatabase<OrganizationDatabaseSchema>;

/**
 * Drizzle repository bound to one transaction supplied by the application
 * transaction manager. It never opens, commits, or rolls back a connection.
 */
export class DrizzleOrganizationRepository implements OrganizationBootstrapRepository, MembershipManagementRepository {
  constructor(private readonly transaction: TransactionContext) {}

  async createBusiness(name: string, actorId: ActorId): Promise<Business> {
    const rows = await this.db
      .insert(businesses)
      .values({ name, createdBy: actorId })
      .returning({ id: businesses.id, name: businesses.name, createdBy: businesses.createdBy });
    const row = rows[0];
    if (!row) throw new Error("Organization repository did not receive the created Business");
    return { id: asBusinessId(row.id), name: row.name, createdBy: asActorId(row.createdBy) };
  }

  async createOwnerMembership(businessId: BusinessId, actorId: ActorId): Promise<BusinessMembership> {
    const rows = await this.db
      .insert(businessMemberships)
      .values({ businessId, userId: actorId, role: "OWNER", isActive: true })
      .returning({ id: businessMemberships.id, businessId: businessMemberships.businessId, userId: businessMemberships.userId, role: businessMemberships.role, isActive: businessMemberships.isActive });
    const row = rows[0];
    if (!row || !isOrganizationRole(row.role)) throw new Error("Organization repository did not receive the created Owner membership");
    return {
      id: asMembershipId(row.id),
      businessId: asBusinessId(row.businessId),
      actorId: asActorId(row.userId),
      role: row.role,
      isActive: row.isActive,
    };
  }

  async createActiveLocation(businessId: BusinessId, name: string): Promise<Location> {
    const rows = await this.db
      .insert(locations)
      .values({ businessId, name, isActive: true })
      .returning({ id: locations.id, businessId: locations.businessId, name: locations.name, isActive: locations.isActive });
    const row = rows[0];
    if (!row) throw new Error("Organization repository did not receive the created Location");
    return { id: asLocationId(row.id), businessId: asBusinessId(row.businessId), name: row.name, isActive: row.isActive };
  }

  async findMembership(actorId: ActorId, businessId: BusinessId): Promise<AuthoritativeMembership | null> {
    const rows = await this.db
      .select({ id: businessMemberships.id, actorId: businessMemberships.userId, businessId: businessMemberships.businessId, role: businessMemberships.role, isActive: businessMemberships.isActive })
      .from(businessMemberships)
      .where(and(eq(businessMemberships.userId, actorId), eq(businessMemberships.businessId, businessId)))
      .limit(1);
    const row = rows[0];
    if (!row || !isOrganizationRole(row.role)) return null;
    return {
      id: asMembershipId(row.id),
      actorId: asActorId(row.actorId),
      businessId: asBusinessId(row.businessId),
      role: row.role,
      isActive: row.isActive,
    };
  }

  async findLocation(businessId: BusinessId, locationId: LocationId): Promise<AuthoritativeLocation | null> {
    const rows = await this.db
      .select({ id: locations.id, businessId: locations.businessId, isActive: locations.isActive })
      .from(locations)
      .where(and(eq(locations.id, locationId), eq(locations.businessId, businessId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    return { id: asLocationId(row.id), businessId: asBusinessId(row.businessId), isActive: row.isActive };
  }

  async findActorMembership(businessId: BusinessId, actorId: ActorId): Promise<BusinessMembership | null> {
    const membership = await this.findMembership(actorId, businessId);
    return membership ? { ...membership } : null;
  }

  async findMembershipById(businessId: BusinessId, membershipId: MembershipId): Promise<BusinessMembership | null> {
    const rows = await this.db
      .select({ id: businessMemberships.id, businessId: businessMemberships.businessId, userId: businessMemberships.userId, role: businessMemberships.role, isActive: businessMemberships.isActive })
      .from(businessMemberships)
      .where(and(eq(businessMemberships.id, membershipId), eq(businessMemberships.businessId, businessId)))
      .limit(1);
    return this.toBusinessMembership(rows[0]);
  }

  async listMemberships(businessId: BusinessId): Promise<readonly BusinessMembership[]> {
    const rows = await this.db
      .select({ id: businessMemberships.id, businessId: businessMemberships.businessId, userId: businessMemberships.userId, role: businessMemberships.role, isActive: businessMemberships.isActive })
      .from(businessMemberships)
      .where(eq(businessMemberships.businessId, businessId))
      .orderBy(asc(businessMemberships.createdAt), asc(businessMemberships.id));
    return rows.flatMap((row) => {
      const membership = this.toBusinessMembership(row);
      return membership ? [membership] : [];
    });
  }

  async addMembership(
    businessId: BusinessId,
    targetActorId: ActorId,
    role: "MANAGER" | "CASHIER",
  ): Promise<BusinessMembership> {
    try {
      const rows = await this.db
        .insert(businessMemberships)
        .values({ businessId, userId: targetActorId, role, isActive: true })
        .returning({ id: businessMemberships.id, businessId: businessMemberships.businessId, userId: businessMemberships.userId, role: businessMemberships.role, isActive: businessMemberships.isActive });
      const membership = this.toBusinessMembership(rows[0]);
      if (!membership) throw new MembershipRepositoryError("UNKNOWN");
      return membership;
    } catch (error) {
      if (error instanceof MembershipRepositoryError) throw error;
      const code = this.postgresCode(error);
      if (code === "23505") throw new MembershipRepositoryError("CONFLICT");
      if (code === "23503") throw new MembershipRepositoryError("TARGET_USER_NOT_FOUND");
      throw new MembershipRepositoryError("UNKNOWN");
    }
  }

  async updateMembership(
    businessId: BusinessId,
    membershipId: MembershipId,
    changes: { readonly role?: "MANAGER" | "CASHIER"; readonly isActive?: boolean },
  ): Promise<BusinessMembership | null> {
    try {
      const rows = await this.db
        .update(businessMemberships)
        .set({ ...changes, updatedAt: new Date() })
        .where(and(eq(businessMemberships.id, membershipId), eq(businessMemberships.businessId, businessId)))
        .returning({ id: businessMemberships.id, businessId: businessMemberships.businessId, userId: businessMemberships.userId, role: businessMemberships.role, isActive: businessMemberships.isActive });
      return this.toBusinessMembership(rows[0]);
    } catch {
      throw new MembershipRepositoryError("UNKNOWN");
    }
  }

  private toBusinessMembership(row: {
    readonly id: string;
    readonly businessId: string;
    readonly userId: string;
    readonly role: string;
    readonly isActive: boolean;
  } | undefined): BusinessMembership | null {
    if (!row || !isOrganizationRole(row.role)) return null;
    return {
      id: asMembershipId(row.id),
      businessId: asBusinessId(row.businessId),
      actorId: asActorId(row.userId),
      role: row.role,
      isActive: row.isActive,
    };
  }

  private postgresCode(error: unknown): string | undefined {
    return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  }

  private get db(): OrganizationDatabase {
    // The opaque driver is the postgres TransactionSql created by the shared
    // adapter. Wrapping it in Drizzle preserves the caller's transaction.
    return drizzle(this.transaction.driver as Sql, { schema: organizationSchema });
  }
}

export class DrizzleOrganizationRepositoryFactory implements OrganizationBootstrapRepositoryFactory, MembershipManagementRepositoryFactory {
  forTransaction(transaction: TransactionContext): DrizzleOrganizationRepository {
    return new DrizzleOrganizationRepository(transaction);
  }
}

export function createDrizzleOrganizationRepositoryFactory(): DrizzleOrganizationRepositoryFactory {
  return new DrizzleOrganizationRepositoryFactory();
}
