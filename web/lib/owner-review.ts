/**
 * The fleet account's owner approves or cancels a held request from their own wallet: the room server builds the
 * unsigned owner meta-tx from the account's views (POST /fleet/account/meta-tx/prepare), the wallet signs its EIP-712
 * typed data, and the server's broadcaster relays the signed meta-tx (POST /fleet/account/meta-tx) after checking it.
 * The owner key never leaves the wallet; the server cannot approve anything the owner did not sign.
 *
 * The server is not trusted to say what is signed: the typed data is rebuilt here from the meta-tx (owner-typed-data.ts),
 * must equal what the server sent, and the meta-tx must be the clicked action on the clicked request, for this
 * account, chain and wallet. Only then does the wallet see it.
 */
import { getAddress, type Address, type Hex, type WalletClient } from "viem";
import { postJson } from "./server";
import { buildOwnerTypedData, canonical, ownerActionOfMeta, META_TX_DOMAIN_NAME, type OwnerAction, type OwnerMetaTx } from "./owner-typed-data";

export type { OwnerAction } from "./owner-typed-data";

type Prepared = {
  metaTx: OwnerMetaTx & Record<string, unknown>;
  typedData: { domain: { name?: string; version?: string; chainId: number | bigint; verifyingContract: Address }; types: unknown; primaryType: string; message: unknown };
};

/** What the owner clicked, as the page shows it: the request id and, when known, where it pays or calls. */
export type ReviewedRequest = { txId: bigint; target?: Address; value?: bigint };

const same = (a: string, b: string) => getAddress(a) === getAddress(b);

/** Throws unless the server's prepared meta-tx and typed data are exactly the clicked action on the clicked request. */
export function checkPrepared(p: Prepared, o: { account: Address; signer: Address; chainId?: number; request: ReviewedRequest; action: OwnerAction }) {
  const { metaTx, typedData } = p;
  const m = metaTx?.params, r = metaTx?.txRecord;
  if (!m || !r?.params || !r.payment) throw new Error("the server prepared an incomplete meta-tx");
  if (!same(typedData.domain.verifyingContract, o.account) || !same(m.handlerContract, o.account)) throw new Error("the server prepared a meta-tx for another account");
  if (!same(m.signer, o.signer)) throw new Error("the server prepared a meta-tx for another signer");
  if (r.txId !== o.request.txId) throw new Error(`the server prepared a meta-tx for request #${r.txId}`);
  const action = ownerActionOfMeta(m);
  if (action !== o.action) throw new Error(`the server prepared ${action === "approve" ? "an approve" : action === "cancel" ? "a cancel" : "an unknown action"}, not the ${o.action} you clicked`);
  if (o.chainId !== undefined && BigInt(m.chainId) !== BigInt(o.chainId)) throw new Error(`the server prepared a meta-tx for chain ${m.chainId}`);
  if (o.request.target && !same(r.params.target, o.request.target)) throw new Error(`the server's request #${r.txId} calls ${r.params.target}, not ${o.request.target}`);
  if (o.request.value !== undefined && r.params.value !== o.request.value) throw new Error(`the server's request #${r.txId} moves a different value`);
  if (typedData.domain.name !== META_TX_DOMAIN_NAME || typeof typedData.domain.version !== "string") throw new Error("the server prepared typed data for another domain");
  const local = buildOwnerTypedData(metaTx, o.account, typedData.domain.version);
  if (canonical(local) !== canonical(typedData)) throw new Error("the server's typed data does not match its meta-tx");
  return local;
}

/** Prepare, check, sign with `wallet` (the owner), relay. Resolves with the relayed tx hash; throws a ServerError or the wallet's error. */
export async function ownerReview(wallet: WalletClient, account: Address, request: ReviewedRequest | bigint, action: OwnerAction): Promise<{ hash: Hex }> {
  const me = wallet.account;
  if (!me) throw new Error("Wallet not connected");
  const req = typeof request === "bigint" ? { txId: request } : request;
  const prepared = await postJson<Prepared>("/fleet/account/meta-tx/prepare", { txId: req.txId, action });
  const typedData = checkPrepared(prepared, { account, signer: me.address, chainId: wallet.chain?.id, request: req, action });
  const signature = await wallet.signTypedData({ account: me, ...typedData } as unknown as Parameters<WalletClient["signTypedData"]>[0]);
  const { hash } = await postJson<{ hash: Hex }>("/fleet/account/meta-tx", { metaTx: { ...prepared.metaTx, signature } });
  return { hash };
}
