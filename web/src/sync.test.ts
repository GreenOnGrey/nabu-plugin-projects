import { describe, expect, it } from "vitest";
import { isFreshSnapshot, shouldDeleteLocalOnTombstone } from "./sync";

// FTR.NAB.PRJ-0001 R10, R12 (qa PRJ-82): a fresh mount treats the local folder
// as the master copy and must not delete local files because of old tombstones.
describe("fresh mount sync", () => {
  it("treats a missing or marked snapshot as fresh", () => {
    expect(isFreshSnapshot(null)).toBe(true);
    expect(isFreshSnapshot({ files: {}, fresh: true })).toBe(true);
    expect(isFreshSnapshot({ files: {} })).toBe(false);
  });

  it("never deletes a local file on a fresh mount", () => {
    const tombstones = new Set(["deleted.txt"]);
    expect(shouldDeleteLocalOnTombstone(true, tombstones, "deleted.txt", "old-rev", true)).toBe(false);
    expect(shouldDeleteLocalOnTombstone(false, tombstones, "deleted.txt", undefined, false)).toBe(true);
    expect(shouldDeleteLocalOnTombstone(false, new Set(), "deleted.txt", "old-rev", true)).toBe(true);
    expect(shouldDeleteLocalOnTombstone(false, new Set(), "changed.txt", "old-rev", false)).toBe(false);
  });
});
