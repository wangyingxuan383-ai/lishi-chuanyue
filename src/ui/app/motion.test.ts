import { afterEach, expect, it, vi } from "vitest";
import { withViewTransition } from "./motion";

afterEach(() => vi.unstubAllGlobals());

it.each(["ready", "updateCallbackDone", "finished"] as const)("keeps navigation and clears styling when transition %s rejects", async (rejected) => {
  const root = { dataset: { motion: "rich", bookOpen: "1" } as Record<string, string> };
  const named = { style: { viewTransitionName: "book" }, dataset: { vtNamed: "1" } as Record<string, string> };
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("document", {
    documentElement: root,
    querySelectorAll: () => [named],
    startViewTransition(update: () => void) {
      update();
      const transition = { ready: Promise.resolve(), updateCallbackDone: Promise.resolve(), finished: Promise.resolve() };
      transition[rejected] = Promise.reject(new Error("Transition was aborted because of timeout in DOM update"));
      return transition;
    },
  });
  const update = vi.fn();
  const prepare = vi.fn();
  withViewTransition("push", update, prepare);
  // Let rejected animation promises settle: an unhandled rejection is a test failure.
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(update).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(root.dataset.vt).toBeUndefined();
  expect(root.dataset.bookOpen).toBeUndefined();
  expect(named.style.viewTransitionName).toBe("");
  expect(named.dataset.vtNamed).toBeUndefined();
});
