import { describe, expect, it } from "vitest";
import { pickHolders } from "../../scripts/lib/cert-snapshot";

const A = "0x00000000000000000000000000000000000000a1" as const;
const B = "0x00000000000000000000000000000000000000b2" as const;
const C = "0x00000000000000000000000000000000000000c3" as const;
const Z = "0x0000000000000000000000000000000000000000" as const;

describe("pickHolders", () => {
  it("keeps live holders and revoked (now unowned) ones, skips labels now owned by someone else", () => {
    const r = pickHolders(
      [{ owner: A, label: "alice" }, { owner: B, label: "bad" }, { owner: C, label: "moved" }],
      new Map([["alice", A], ["bad", Z], ["moved", A]]),
    );
    expect(r.owners).toEqual([A, B]);
    expect(r.labels).toEqual(["alice", "bad"]);
    expect(r.skipped).toHaveLength(1);
  });
  it("one label per wallet, preferring one it still owns", () => {
    const r = pickHolders(
      [{ owner: A, label: "old1" }, { owner: A, label: "old2" }, { owner: A, label: "live" }],
      new Map([["old1", Z], ["old2", Z], ["live", A]]),
    );
    expect(r).toMatchObject({ owners: [A], labels: ["live"] });
  });
  it("first label when none is live; a label missing from the map counts as unowned", () => {
    expect(pickHolders([{ owner: A, label: "x" }, { owner: A, label: "y" }], new Map())).toMatchObject({ owners: [A], labels: ["x"] });
  });
});
