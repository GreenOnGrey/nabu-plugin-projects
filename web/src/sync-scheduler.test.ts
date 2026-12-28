import { describe, expect, it } from "vitest";
import { SyncScheduler } from "./sync-scheduler";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// FTR.NAB.PRJ-0001 R10, R13 (qa PRJ-78): background sync passes are single-flight
// and cancellation aborts the active pass.
describe("SyncScheduler", () => {
  it("coalesces overlapping triggers into one running pass", async () => {
    let starts = 0;
    let active = 0;
    let maxActive = 0;
    let release: (() => void) | null = null;
    const scheduler = new SyncScheduler(async () => {
      starts++;
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => { release = resolve; });
      active--;
    });
    scheduler.trigger();
    scheduler.trigger();
    scheduler.trigger();
    await tick();
    expect(starts).toBe(1);
    expect(maxActive).toBe(1);
    release!();
    await tick();
    await tick();
    expect(starts).toBe(2);
    expect(maxActive).toBe(1);
    release!();
    await tick();
    scheduler.stop();
  });

  it("can abort an active pass and still run a later pass", async () => {
    let passes = 0;
    let aborted = false;
    const scheduler = new SyncScheduler(async (signal) => {
      passes++;
      if (passes > 1) return;
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    scheduler.trigger();
    await tick();
    scheduler.abort();
    await tick();
    expect(aborted).toBe(true);
    scheduler.trigger();
    await tick();
    expect(passes).toBe(2);
    scheduler.stop();
  });

  it("aborts the active pass and ignores triggers after stop", async () => {
    let aborted = false;
    let started = false;
    const scheduler = new SyncScheduler(async (signal) => {
      started = true;
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    scheduler.trigger();
    await tick();
    expect(started).toBe(true);
    scheduler.stop();
    await tick();
    expect(aborted).toBe(true);
    scheduler.trigger();
    await tick();
    expect(started).toBe(true);
  });
});
