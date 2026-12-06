import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { grid, reset } from "../lib/ascii";
import { SCENES } from "../lib/ascii-scenes";
import { PIXEL_SCENES } from "../lib/pixel";
import { Products } from "../components/site/Products";

/** A canvas context that accepts every call, so the pixel scenes can be run without a canvas. */
const fakeCtx = () => new Proxy({}, { get: () => () => undefined, set: () => true }) as unknown as CanvasRenderingContext2D;

// The animation clock can start a hair below zero (a frame timestamp is earlier than the moment the effect recorded as
// the start), so every scene must be safe there as well as across a full minute of its loop.
const TIMES = [-0.05, -0.01, 0, 0.3, 1, 2.5, 6, 9.99, 14, 27.3, 59.9];

describe("animated scenes", () => {
  for (const [name, scene] of Object.entries(SCENES)) {
    it(`ASCII scene ${name} draws at every time without throwing`, () => {
      const g = grid(56, 19);
      for (const t of TIMES) { reset(g); expect(() => scene(g, t)).not.toThrow(); }
      reset(g); scene(g, 3);
      expect(g.ch.some((c) => c !== " ")).toBe(true);
    });
  }
  for (const [name, scene] of Object.entries(PIXEL_SCENES)) {
    it(`pixel scene ${name} draws at every time without throwing`, () => {
      for (const t of TIMES) expect(() => scene(fakeCtx(), t)).not.toThrow();
    });
  }
});

describe("products section", () => {
  afterEach(() => vi.restoreAllMocks());

  it("shows one product at a time and follows the scroll position", async () => {
    const rect = (top: number) => ({ top, height: 2250, bottom: top + 2250, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) });
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect(0));
    vi.stubGlobal("innerHeight", 900);
    render(<Products />);
    const current = () => screen.getByRole("list", { name: "Products" }).querySelector("[aria-current='true']")?.textContent ?? "";
    expect(current()).toContain("Rooms");

    spy.mockReturnValue(rect(-675)); // halfway through the 1350px of scroll
    act(() => { window.dispatchEvent(new Event("scroll")); });
    await waitFor(() => expect(current()).toContain("Agent fleet"));

    spy.mockReturnValue(rect(-1350)); // the end
    act(() => { window.dispatchEvent(new Event("scroll")); });
    await waitFor(() => expect(current()).toContain("Governed account"));
  });

  it("keeps every product in the page for assistive technology, hiding all but the current one", () => {
    render(<Products />);
    const hidden = document.querySelectorAll("article[aria-hidden='true']");
    expect(document.querySelectorAll("article")).toHaveLength(3);
    expect(hidden).toHaveLength(2);
  });
});
