"use client";
import { useEffect, useState } from "react";
import { formatUnits } from "viem";
import { WalletBar } from "../../components/WalletBar";
import { Identity } from "../../components/Identity";
import styles from "./page.module.css";
import { USD_DECIMALS, fetchRooms, type RoomCard, type RoomStatus } from "../../lib/post";

const STATUS: Record<RoomStatus, string> = {
  "awaiting-lead": "Waiting for the lead",
  expired: "Expired before the lead accepted",
  "in-progress": "In progress",
  approved: "Paid out",
  rejected: "Rejected",
  refunded: "Refunded",
  open: "Open",
};

export default function TasksPage() {
  const [rooms, setRooms] = useState<RoomCard[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchRooms().then(setRooms, (e: Error) => setError(`Could not load tasks: ${e.message}`));
  }, []);

  return (
    <main>
      <header className={`page-head ${styles.head}`}>
        <div>
          <h1>Open tasks</h1>
          <p>Rooms where certified experts steer an audit agent. Sepolia testnet only.</p>
        </div>
        <a className="btn btn-primary" href="/post">Post a task</a>
      </header>
      <div className={styles.wallet}><WalletBar /></div>
      {error && <p role="alert">{error}</p>}
      {rooms === null && !error && <p role="status">Loading tasks…</p>}
      {rooms?.length === 0 && <p className={styles.empty}>No tasks yet. Post the first one and pick a certified lead.</p>}
      {rooms && rooms.length > 0 && (
        <ul className={styles.list} aria-label="Tasks">
          {rooms.map((r) => (
            <li key={r.name}>
              <article className={`card ${styles.task}`}>
                <div className={styles.top}>
                  <h2 className={styles.name}><a href={`/${r.name}`}>{r.name}</a></h2>
                  <span className={styles.status} data-status={r.status}>{STATUS[r.status]}</span>
                </div>
                <dl className={styles.meta}>
                  <div><dt>Contract</dt><dd>{r.target ?? "?"}</dd></div>
                  <div><dt>Reward</dt><dd>{r.reward !== undefined ? `${formatUnits(r.reward, USD_DECIMALS)} tUSD` : "?"}</dd></div>
                  <div><dt>Client</dt><dd><Identity address={r.client} /></dd></div>
                </dl>
              </article>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
