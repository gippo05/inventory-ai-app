import { afterEach, describe, expect, it } from "vitest";

import {
  getSidebarCollapsedServerSnapshot,
  getSidebarCollapsedSnapshot,
  setSidebarCollapsedState,
  subscribeSidebarCollapsed,
  toggleSidebarCollapsedState,
} from "../../src/app/presentation/app-shell";

afterEach(() => {
  setSidebarCollapsedState(false);
});

describe("AppShell desktop sidebar collapsed state store", () => {
  it("preserves collapsed state across unmount and remount while keeping SSR snapshot false", () => {
    expect(getSidebarCollapsedServerSnapshot()).toBe(false);
    expect(getSidebarCollapsedSnapshot()).toBe(false);

    let firstMountNotifications = 0;
    const unmountFirstShell = subscribeSidebarCollapsed(() => {
      firstMountNotifications += 1;
    });

    toggleSidebarCollapsedState();
    expect(getSidebarCollapsedSnapshot()).toBe(true);
    expect(firstMountNotifications).toBe(1);

    unmountFirstShell();
    expect(getSidebarCollapsedSnapshot()).toBe(true);

    let secondMountNotifications = 0;
    const unmountSecondShell = subscribeSidebarCollapsed(() => {
      secondMountNotifications += 1;
    });

    toggleSidebarCollapsedState();
    expect(getSidebarCollapsedSnapshot()).toBe(false);
    expect(firstMountNotifications).toBe(1);
    expect(secondMountNotifications).toBe(1);

    unmountSecondShell();
  });
});
