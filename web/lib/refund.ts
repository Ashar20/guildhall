import { postJson } from "./server";

/**
 * After a job's escrow deadline, ask the room server to relay GuildEscrow.refundExpired on Tachi
 * (POST /jobs/<room>/refund; no signature, anyone may call). Resolves with the Tachi tx hash; throws a
 * ServerError carrying the server's message (e.g. "the job's deadline has not passed (n s left)").
 */
export async function requestRefund(room: string): Promise<{ tx: string }> {
  const { tx } = await postJson<{ jobId: string; tx: string }>(`/jobs/${encodeURIComponent(room)}/refund`, {});
  return { tx };
}
