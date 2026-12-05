import { useEffect, useState } from "react";
import type { Address } from "viem";
import { cached, canApproveMembers, isMember, meets, readCertification, type RoomRules } from "@guildhall/ens";
import type { ServerEvent } from "@guildhall/steer";
import { browserEnsClient } from "./ens-client";
import { fetchCertName } from "./post";
import type { RoomSnapshot } from "./room-client";

export type ViewerRole = "client" | "lead" | "steerer" | "applicant" | "certified" | "visitor";

/** What ENS says about the viewer in this room. */
export type ViewerEns = {
  /** The viewer's certification name (recorded by the room server), if any. */
  certName: string | null;
  /** The certification is active and meets the room's guild.steer minimum. */
  certified: boolean;
  /** alice.<room> resolves to the viewer: an approved member. */
  member: boolean;
  /** Holds ROLE_REGISTRAR on the room's member registry: may approve applicants. */
  canApprove: boolean;
};

export const NO_ENS: ViewerEns = { certName: null, certified: false, member: false, canApprove: false };

const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The viewer's highest role in the room, in this order: client, lead (the evaluator), steerer, applicant, certified, visitor. */
export function viewerRole(state: Pick<RoomSnapshot, "client" | "evaluator" | "applications">, ens: ViewerEns, me: Address | undefined): ViewerRole {
  if (!me) return "visitor";
  if (same(me, state.client)) return "client";
  if (same(me, state.evaluator)) return "lead";
  if (ens.member) return "steerer";
  if (state.applications.some((a) => a.status === "pending" && same(a.wallet, me))) return "applicant";
  if (ens.certName && ens.certified) return "certified";
  return "visitor";
}

// ---- ENS reads, cached ≤ 30 s (the server's rule too) ----

const TTL = 30_000;
const key = (...parts: string[]) => parts.join("\n");

function createViewerCache() {
  return {
    certName: cached(TTL, (me) => fetchCertName(me as Address)),
    certified: cached(TTL, async (k) => {
      const [certName, me, skill, minScore] = k.split("\n") as [string, Address, string, string];
      return meets(await readCertification(browserEnsClient(), certName, me), { skill, minScore: Number(minScore) });
    }),
    member: cached(TTL, (k) => {
      const [room, certName, me] = k.split("\n") as [string, string, Address];
      return isMember(browserEnsClient(), room, certName, me);
    }),
    approve: cached(TTL, (k) => {
      const [room, who] = k.split("\n") as [string, Address];
      return canApproveMembers(room, who, browserEnsClient());
    }),
  };
}

let cache = createViewerCache();

/** For tests: forget every cached read. */
export const resetViewerCache = () => void (cache = createViewerCache());

/** Membership changed (member.approved): the next read goes to ENS. */
export const invalidateMember = (room: string, certName: string, wallet: string) => cache.member.invalidate(key(room, certName, wallet.toLowerCase()));

/** The registrar role changed (hand-off / take-back): the next read goes to ENS. */
export const invalidateApprover = (room: string, who: string) => cache.approve.invalidate(key(room, who.toLowerCase()));

/** Whether `who` may approve applicants in `room` (cached ≤ 30 s). */
export const canApprove = (room: string, who: Address) => cache.approve(key(room, who.toLowerCase()));

/**
 * The viewer's ENS facts for the room. Re-read when a member.approved event names the viewer (the
 * cache entry is dropped first), when `refresh` changes, and every 30 s (a hand-off by the client
 * shows up for the lead without a reload).
 */
export function useViewer(room: string, me: Address | undefined, rules: RoomRules | null, events: ServerEvent[], refresh = 0): ViewerEns {
  const [ens, setEns] = useState<ViewerEns>(NO_ENS);
  const [tick, setTick] = useState(0);
  const approvedMe = events.filter((e) => e.type === "member.approved" && same(e.wallet, me)).length;

  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), TTL);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!me) {
      setEns(NO_ENS);
      return;
    }
    let live = true;
    (async () => {
      const certName = await cache.certName(me.toLowerCase()).catch(() => null);
      if (certName && approvedMe) invalidateMember(room, certName, me);
      const steer = rules?.steer;
      const [certified, member, approve] = await Promise.all([
        certName && steer ? cache.certified(key(certName, me.toLowerCase(), steer.skill, String(steer.minScore))).catch(() => false) : false,
        certName ? cache.member(key(room, certName, me.toLowerCase())).catch(() => false) : false,
        canApprove(room, me).catch(() => false),
      ]);
      if (live) setEns({ certName, certified, member, canApprove: approve });
    })();
    return () => { live = false; };
  }, [room, me, rules, approvedMe, refresh, tick]);

  return ens;
}
