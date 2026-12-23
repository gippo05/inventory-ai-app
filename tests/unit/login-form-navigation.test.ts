import { describe, expect, it } from "vitest";

import { completePasswordSignIn, type SignInCredentials } from "../../src/app/login/login-form";

function createNavigationSpy() {
  const replaced: string[] = [];
  let refreshCalls = 0;
  return {
    replaced,
    refreshCount: () => refreshCalls,
    navigation: {
      replace(href: string) {
        replaced.push(href);
      },
      refresh() {
        refreshCalls += 1;
      },
    },
  };
}

describe("LoginForm post-authentication navigation", () => {
  it("replaces the route once without issuing a racing refresh after sign-in", async () => {
    const authCalls: SignInCredentials[] = [];
    const spy = createNavigationSpy();

    const signedIn = await completePasswordSignIn(
      (credentials) => {
        authCalls.push(credentials);
        return Promise.resolve({ error: null });
      },
      spy.navigation,
      { email: "owner@example.test", password: "Password-123!" },
      "/?businessId=b1&locationId=l1",
    );

    expect(signedIn).toBe(true);
    expect(authCalls).toEqual([{ email: "owner@example.test", password: "Password-123!" }]);
    expect(spy.replaced).toEqual(["/?businessId=b1&locationId=l1"]);
    expect(spy.refreshCount()).toBe(0);
  });

  it("does not navigate when password authentication fails", async () => {
    const spy = createNavigationSpy();

    const signedIn = await completePasswordSignIn(
      () => Promise.resolve({ error: { message: "Invalid login credentials" } }),
      spy.navigation,
      { email: "owner@example.test", password: "wrong" },
      "/?businessId=b1&locationId=l1",
    );

    expect(signedIn).toBe(false);
    expect(spy.replaced).toEqual([]);
    expect(spy.refreshCount()).toBe(0);
  });
});
