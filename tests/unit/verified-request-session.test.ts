import { describe, expect, it } from "vitest";

import {
  composeVerifiedRequestSession,
  withVerifiedRequestSession,
  type RequestBoundSupabaseClient,
  type VerifiedRequestSession,
} from "../../src/modules/organization";
import { createCatalogRequestRuntimeFromSession } from "../../src/modules/catalog";
import { createInventoryRequestRuntimeFromSession } from "../../src/modules/inventory";
import { createSalesRequestRuntimeFromSession } from "../../src/modules/sales";
import {
  loadComposedPosWorkspaceViewModel,
  loadComposedWholesaleWorkspaceViewModel,
  loadComposedInventoryWorkspaceViewModel,
} from "../../src/app/server/composed-workspace-queries";
import { asActorId, asBusinessId, asLocationId, asMembershipId } from "../../src/shared/primitives/identifiers";
import type { TransactionContext } from "../../src/shared/primitives/transaction";
type SessionContext = Awaited<ReturnType<VerifiedRequestSession["getExecutionContext"]>>;
const SELECTION = { businessId: asBusinessId("business-1"), locationId: asLocationId("location-1") };
interface HarnessCounters { resolves: number; closes: number; actorTransactions: number }
interface Harness { readonly session: VerifiedRequestSession; readonly counters: HarnessCounters; readonly context: SessionContext }
function fakeTransactionContext(): TransactionContext {
  return {
    kind: "transaction",
    driver: { options: { serializers: {}, parsers: {} }, unsafe: () => ({ values: () => [] }) },
    query: (statement: string) => Promise.resolve(statement.includes("public.locations") ? [{ name: "Main Street" }] : statement.includes("as count from order_summary") ? [{ count: 0 }] : []),
    withOperationScope: (_operation, work) => work(fakeTransactionContext()),
  };
}
function fakeHarness(role: SessionContext["role"], failQueries = false, business = "business-1", location = "location-1", actor = "actor-1"): Harness {
  const counters: HarnessCounters = { resolves: 0, closes: 0, actorTransactions: 0 };
  const context: SessionContext = {
    actorId: asActorId(actor),
    businessId: asBusinessId(business),
    locationId: asLocationId(location),
    membershipId: asMembershipId(`membership-${actor}`),
    role,
  };
  const run = <T>(work: (transaction: TransactionContext) => Promise<T>): Promise<T> =>
    failQueries ? Promise.reject(new Error("query exploded")) : work(fakeTransactionContext());
  const session = composeVerifiedRequestSession(SELECTION, {
    transactions: {
      withinTransaction: (work) => run(work),
      withinActorTransaction: (_actorId, work) => {
        counters.actorTransactions += 1;
        return run(work);
      },
    },
    resolveContext: () => {
      counters.resolves += 1;
      return Promise.resolve(context);
    },
    close: () => {
      counters.closes += 1;
      return Promise.resolve();
    },
  });
  return { session, counters, context };
}
function recordingSession(base: Harness, close: () => Promise<void>): VerifiedRequestSession {
  return composeVerifiedRequestSession(SELECTION, {
    transactions: base.session.transactions,
    resolveContext: () => Promise.resolve(base.context),
    close,
  });
}
function unusedSupabase(): RequestBoundSupabaseClient {
  // SAFETY: The loaders only reach auth through the injected session factory; the fake exposes exactly the surface the provider reads.
  return Object.assign({} as RequestBoundSupabaseClient, {
    auth: { getUser: () => Promise.resolve({ data: { user: null }, error: null }) },
  });
}
describe("VerifiedRequestSession single-flight and disposal", () => {
  it("memoizes context resolution single-flight and disposes exactly once", async () => {
    const base = fakeHarness("MANAGER");
    let resolveCalls = 0; let closeCalls = 0;
    const session = composeVerifiedRequestSession(SELECTION, {
      transactions: base.session.transactions,
      resolveContext: () => {
        resolveCalls += 1;
        return Promise.resolve(base.context);
      },
      close: () => {
        closeCalls += 1;
        return Promise.resolve();
      },
    });
    const [first, second] = await Promise.all([session.getExecutionContext(), session.getExecutionContext()]);
    expect(resolveCalls).toBe(1);
    expect(first).toBe(second);
    await Promise.all([session.close(), session.close()]);
    await session.close();
    expect(closeCalls).toBe(1);
    await expect(session.getExecutionContext()).rejects.toThrow("VerifiedRequestSession is closed");
    await expect(session.transactions.withinTransaction(() => Promise.resolve("x"))).rejects.toThrow("VerifiedRequestSession is closed");
    await expect(session.transactions.withinActorTransaction(asActorId("actor-1"), () => Promise.resolve("x")))
      .rejects.toThrow("VerifiedRequestSession is closed");
  });
});
describe("VerifiedRequestSession failure paths", () => {
  it("disposes once on success, preserves the primary error on failure, and skips work when the factory fails", async () => {
    const base = fakeHarness("MANAGER");
    let workCalls = 0; let closeCalls = 0;
    const quietFactory = () => Promise.resolve(recordingSession(base, () => {
      closeCalls += 1;
      return Promise.resolve();
    }));
    const result = await withVerifiedRequestSession(unusedSupabase(), SELECTION, () => {
      workCalls += 1;
      return Promise.resolve("ok");
    }, quietFactory);
    expect(result).toBe("ok");
    expect(workCalls).toBe(1);
    expect(closeCalls).toBe(1);
    const primary = new Error("primary failure");
    const explodingFactory = () => Promise.resolve(recordingSession(base, () => {
      closeCalls += 1;
      return Promise.reject(new Error("close exploded"));
    }));
    await expect(withVerifiedRequestSession(unusedSupabase(), SELECTION, () => {
      workCalls += 1;
      return Promise.reject(primary);
    }, explodingFactory)).rejects.toBe(primary);
    expect(closeCalls).toBe(2);
    await expect(withVerifiedRequestSession(unusedSupabase(), SELECTION, () => {
      workCalls += 1;
      return Promise.resolve("ok");
    }, () => Promise.resolve(recordingSession(base, () => {
      closeCalls += 1;
      return Promise.reject(new Error("close exploded after success"));
    })))).rejects.toThrow("close exploded after success");
    expect(workCalls).toBe(3);
    expect(closeCalls).toBe(3);

    workCalls = 0;
    await expect(withVerifiedRequestSession(unusedSupabase(), SELECTION, () => {
      workCalls += 1;
      return Promise.resolve(null);
    }, () => Promise.reject(new Error("factory exploded")))).rejects.toThrow("factory exploded");
    expect(workCalls).toBe(0);
    expect(closeCalls).toBe(3);
  });
});
describe("borrowed module runtimes", () => {
  it("never dispose the shared session and keep sibling runtimes usable", async () => {
    const harness = fakeHarness("MANAGER");
    const catalog = createCatalogRequestRuntimeFromSession(harness.session);
    const inventory = createInventoryRequestRuntimeFromSession(harness.session);
    const sales = createSalesRequestRuntimeFromSession(harness.session);
    await Promise.all([catalog.close(), inventory.close(), sales.close(), catalog.close()]);
    expect(harness.counters.closes).toBe(0);
    expect(await catalog.getExecutionContext()).toBe(harness.context);
    expect(await inventory.queries.snapshot(harness.context.businessId, harness.context.locationId)).toMatchObject({ locationLabel: "Main Street" });
    expect(await catalog.queries.listProducts(harness.context.businessId)).toEqual([]);
    expect(await sales.orders.listOrders({ businessId: harness.context.businessId, locationId: harness.context.locationId })).toMatchObject({ rows: [], totalRows: 0 });
    expect(harness.counters.actorTransactions).toBe(3);
    await harness.session.close();
    expect(harness.counters.closes).toBe(1);
  });
});
describe("POS loader composition", () => {
  it("composes POS with one session, one context resolution, and one disposal for Manager and Cashier", async () => {
    const manager = fakeHarness("MANAGER");
    let managerFactoryCalls = 0;
    const managerView = await loadComposedPosWorkspaceViewModel({
      supabase: unusedSupabase(),
      selection: SELECTION,
      actorDisplayName: "Ada Manager",
      createSession: () => {
        managerFactoryCalls += 1;
        return Promise.resolve(manager.session);
      },
    });
    expect(managerFactoryCalls).toBe(1);
    expect(manager.counters).toEqual({ resolves: 1, closes: 1, actorTransactions: 3 });
    expect(managerView.actor.roleLabel).toBe("Manager");
    expect(managerView.actor.canApplyManualDiscount).toBe(true);
    expect(JSON.stringify(managerView)).not.toContain("cost");
    const cashier = fakeHarness("CASHIER");
    const cashierView = await loadComposedPosWorkspaceViewModel({
      supabase: unusedSupabase(),
      selection: SELECTION,
      actorDisplayName: "Cat Cashier",
      createSession: () => Promise.resolve(cashier.session),
    });
    expect(cashier.counters).toEqual({ resolves: 1, closes: 1, actorTransactions: 3 });
    expect(cashierView.actor.roleLabel).toBe("Cashier");
    expect(cashierView.actor.canApplyManualDiscount).toBe(false);
    expect(JSON.stringify(cashierView)).not.toContain("cost");
  });
});
describe("Wholesale loader composition", () => {
  it("enforces the Wholesale capability and disposes the session exactly once on denial", async () => {
    const manager = fakeHarness("MANAGER");
    const wholesale = await loadComposedWholesaleWorkspaceViewModel({
      supabase: unusedSupabase(),
      selection: SELECTION,
      actorDisplayName: "Ada Manager",
      createSession: () => Promise.resolve(manager.session),
    });
    expect(wholesale.state).toBe("EMPTY");
    expect(manager.counters).toEqual({ resolves: 1, closes: 1, actorTransactions: 3 });
    const cashier = fakeHarness("CASHIER");
    await expect(loadComposedWholesaleWorkspaceViewModel({
      supabase: unusedSupabase(),
      selection: SELECTION,
      actorDisplayName: "Cat Cashier",
      createSession: () => Promise.resolve(cashier.session),
    })).rejects.toThrow("Wholesale management capability is required");
    expect(cashier.counters).toEqual({ resolves: 1, closes: 1, actorTransactions: 0 });
  });
});
describe("Inventory loader composition", () => {
  it("composes the Inventory workspace through the borrowed runtimes", async () => {
    const harness = fakeHarness("MANAGER");
    const viewModel = await loadComposedInventoryWorkspaceViewModel({
      supabase: unusedSupabase(),
      selection: SELECTION,
      actorDisplayName: "Ada Manager",
      createSession: () => Promise.resolve(harness.session),
    });
    expect(viewModel.locationLabel).toBe("Main Street");
    expect(viewModel.state).toBe("EMPTY");
    expect(harness.counters).toEqual({ resolves: 1, closes: 1, actorTransactions: 3 });
  });
});
describe("loader failure disposal", () => {
  it("disposes once on auth failure and on query failure", async () => {
    await expect(loadComposedPosWorkspaceViewModel({
      supabase: unusedSupabase(),
      selection: SELECTION,
      actorDisplayName: "Ada",
      createSession: () => Promise.reject(new Error("auth exploded")),
    })).rejects.toThrow("auth exploded");
    const failing = fakeHarness("MANAGER", true);
    await expect(loadComposedPosWorkspaceViewModel({
      supabase: unusedSupabase(),
      selection: SELECTION,
      actorDisplayName: "Ada",
      createSession: () => Promise.resolve(failing.session),
    })).rejects.toThrow("PERSISTENCE_FAILED");
    expect(failing.counters).toEqual({ resolves: 1, closes: 1, actorTransactions: 3 });
    const inventoryFailing = fakeHarness("MANAGER", true);
    await expect(loadComposedInventoryWorkspaceViewModel({
      supabase: unusedSupabase(),
      selection: SELECTION,
      actorDisplayName: "Ada",
      createSession: () => Promise.resolve(inventoryFailing.session),
    })).rejects.toThrow("PERSISTENCE_FAILED");
    expect(inventoryFailing.counters).toEqual({ resolves: 1, closes: 1, actorTransactions: 3 });
  });
});
describe("concurrent composed request isolation", () => {
  it("keeps two interleaved composed requests fully isolated", async () => {
    const harnessA = fakeHarness("MANAGER");
    const harnessB = fakeHarness("OWNER", false, "business-2", "location-2", "actor-2");
    const selectionB = { businessId: asBusinessId("business-2"), locationId: asLocationId("location-2") };
    let releaseB: (() => void) | undefined;
    const barrierB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const [viewModelA, viewModelB] = await Promise.all([
      withVerifiedRequestSession(unusedSupabase(), SELECTION, async (session) => {
        const viewModel = await loadComposedPosWorkspaceViewModel({
          supabase: unusedSupabase(),
          selection: SELECTION,
          actorDisplayName: "Actor A",
          createSession: () => Promise.resolve(session),
        });
        await session.close();
        await expect(harnessA.session.getExecutionContext()).rejects.toThrow("VerifiedRequestSession is closed");
        releaseB?.();
        return viewModel;
      }, () => Promise.resolve(harnessA.session)),
      withVerifiedRequestSession(unusedSupabase(), selectionB, async (session) => {
        await barrierB;
        expect((await session.getExecutionContext()).businessId).toBe(selectionB.businessId);
        return loadComposedPosWorkspaceViewModel({
          supabase: unusedSupabase(),
          selection: selectionB,
          actorDisplayName: "Actor B",
          createSession: () => Promise.resolve(session),
        });
      }, () => Promise.resolve(harnessB.session)),
    ]);
    expect(viewModelA.selection?.businessId).toBe("business-1");
    expect(viewModelB.selection?.businessId).toBe("business-2");
    expect(harnessA.counters).toEqual({ resolves: 1, closes: 1, actorTransactions: 3 });
    expect(harnessB.counters).toEqual({ resolves: 1, closes: 1, actorTransactions: 3 });
  });
});