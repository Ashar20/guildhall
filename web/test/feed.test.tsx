import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ServerEvent } from "@guildhall/steer";
import { Feed } from "../components/Feed";

const CERT = "alice.certified.guildhall.eth";
const at = Date.UTC(2026, 11, 6, 14, 0);

describe("Feed: device changes", () => {
  it("says who added a device and when it can steer", () => {
    const e = { type: "device.added", at, by: CERT, device: `laptop.${CERT}`, addedAt: at, activeFrom: at + 900_000 } as ServerEvent;
    render(<Feed events={[e]} />);
    expect(screen.getByText(`${CERT} added a device laptop.${CERT}; it can steer from 2026-12-06 14:15 UTC`)).toBeInTheDocument();
  });

  it("omits the time when the server has no activation delay", () => {
    const e = { type: "device.added", at, by: CERT, device: `laptop.${CERT}`, addedAt: at } as ServerEvent;
    render(<Feed events={[e]} />);
    expect(screen.getByText(`${CERT} added a device laptop.${CERT}`)).toBeInTheDocument();
  });

  it("flags a removal as an alert line", () => {
    const e = { type: "device.removed", at, by: CERT, device: `laptop.${CERT}`, removedAt: at } as ServerEvent;
    render(<Feed events={[e]} />);
    const li = screen.getByText(`${CERT} removed the device laptop.${CERT}`).closest("li");
    expect(li).toHaveAttribute("data-tone", "alert");
  });
});
