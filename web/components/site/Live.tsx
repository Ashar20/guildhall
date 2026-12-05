"use client";
import { useEffect, useState } from "react";
import { fetchStats, type Stats } from "../../lib/stats";
import { LiveNumbers } from "./LiveNumbers";
import { Proof } from "./Proof";

/** Fetches GET /stats once after mount (the page stays static), then renders the numbers and the recorded run. */
export function Live() {
  const [stats, setStats] = useState<Stats | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    fetchStats().then((s) => live && setStats(s), () => live && setStats(null));
    return () => {
      live = false;
    };
  }, []);
  return (
    <>
      <LiveNumbers stats={stats} />
      <Proof stats={stats} />
    </>
  );
}
