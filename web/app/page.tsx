"use client";
import { useEffect, useState } from "react";
import { formatUnits } from "viem";
import { WalletBar } from "../components/WalletBar";
import { Identity } from "../components/Identity";
import { USD_DECIMALS, fetchRooms, type RoomCard, type RoomStatus } from "../lib/post";

const STATUS: Record<RoomStatus, string> = {
  "awaiting-lead": "Waiting for the lead",
  expired: "Expired before the lead accepted",
  "in-progress": "In progress",
  approved: "Paid out",
  rejected: "Rejected",
  refunded: "Refunded",
  open: "Open",
};

export default function Home() {
  const [rooms, setRooms] = useState<RoomCard[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchRooms().then(setRooms, (e: Error) => setError(`Could not load tasks: ${e.message}`));
  }, []);

  return (
    <main>
      <h1>Guildhall</h1>
      <p>Rooms where certified experts steer an audit agent. Sepolia testnet only.</p>
      <WalletBar />
      <h2>Open tasks</h2>
      <p><a href="/post">Post a task</a></p>
      {error && <p role="alert">{error}</p>}
      {rooms?.length === 0 && <p>No tasks yet.</p>}
      {rooms?.map((r) => (
        <article key={r.name} style={{ borderTop: "1px solid", padding: "0.75rem 0" }}>
          <h3 style={{ margin: 0 }}><a href={`/${r.name}`}>{r.name}</a></h3>
          <p style={{ margin: "0.25rem 0" }}>
            <span>{r.target ?? "?"}</span> · <span>{r.reward !== undefined ? `${formatUnits(r.reward, USD_DECIMALS)} tUSD` : "?"}</span> ·{" "}
            <span>{STATUS[r.status]}</span>
          </p>
          <p style={{ margin: 0 }}>Client <Identity address={r.client} /></p>
        </article>
      ))}
    </main>
  );
}
