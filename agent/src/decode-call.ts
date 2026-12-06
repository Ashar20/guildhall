// Full decoding of a time-locked request's call for the owner's review: every argument unclipped, DNS names read,
// and nested calls (a multicall's bytes[], a deployProxy's initialize data and its record calls, a setter selector)
// decoded against the ENS v2 ABIs the fleet account calls. What the owner approves must be readable in full: a
// summary that hides the tail of a multicall hides the part that matters.
import { decodeAbiParameters, decodeFunctionData, hexToBytes, parseAbiItem, toFunctionSelector, toFunctionSignature, type Abi, type AbiFunction, type AbiParameter, type Hex } from "viem";
import { factoryAbi, registryAbi, resolverAbi } from "@guildhall/ens";

/** One decoded argument: `value` is the full text; a bytes argument that is itself a known call carries it as `call`. */
export type DecodedArg = { name: string; type: string; value: string; call?: DecodedCall; calls?: DecodedCall[] };
/** A decoded call: `fn` is the signature (or the bare selector when unknown, then `raw` holds the undecoded bytes). */
export type DecodedCall = { fn: string; args: DecodedArg[]; raw?: Hex };

/** Labels of a DNS wire-format name ("0x05alice03eth00" -> "alice.eth"); undefined when it is not one. */
export function dnsDecode(hex: Hex): string | undefined {
  const b = hexToBytes(hex);
  const labels: string[] = [];
  let i = 0;
  while (i < b.length) {
    const n = b[i]!;
    if (n === 0) return i === b.length - 1 && labels.length ? labels.join(".") : undefined;
    if (i + 1 + n > b.length) return undefined;
    labels.push(new TextDecoder().decode(b.slice(i + 1, i + 1 + n)));
    i += 1 + n;
  }
  return undefined;
}

const KNOWN = ([...resolverAbi, ...registryAbi, ...factoryAbi] as Abi).filter((x): x is AbiFunction => x.type === "function");
const BY_SELECTOR = new Map(KNOWN.map((f) => [toFunctionSelector(f).toLowerCase(), f] as const));
const MAX_DEPTH = 4;

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

function decodeArg(p: AbiParameter, v: unknown, depth: number): DecodedArg {
  const base = { name: p.name ?? "", type: p.type };
  if (p.type === "bytes" && typeof v === "string") {
    const call = depth < MAX_DEPTH ? knownCall(v as Hex, depth + 1) : undefined;
    if (call) return { ...base, value: v, call };
    const name = dnsDecode(v as Hex);
    return { ...base, value: name ? `${name} (${v})` : v };
  }
  if (p.type === "bytes[]" && Array.isArray(v)) {
    return { ...base, value: `${v.length} call(s)`, calls: (v as Hex[]).map((x) => (depth < MAX_DEPTH ? decodeCalldata(x, depth + 1) : { fn: x.slice(0, 10), args: [], raw: x })) };
  }
  if (typeof v === "string") return { ...base, value: p.type === "string" ? JSON.stringify(v) : v };
  if (typeof v === "bigint" || typeof v === "number" || typeof v === "boolean") return { ...base, value: String(v) };
  return { ...base, value: json(v) };
}

function args(fn: AbiFunction, values: readonly unknown[], depth: number): DecodedArg[] {
  return fn.inputs.map((p, i) => decodeArg(p, values[i], depth));
}

/** `data` (selector + arguments) when it is a call to a known ENS function that decodes; undefined otherwise. */
function knownCall(data: Hex, depth: number): DecodedCall | undefined {
  if (data.length < 10) return undefined;
  const fn = BY_SELECTOR.get(data.slice(0, 10).toLowerCase());
  if (!fn) return undefined;
  try {
    const { args: values } = decodeFunctionData({ abi: [fn], data });
    return { fn: toFunctionSignature(fn), args: args(fn, (values ?? []) as readonly unknown[], depth) };
  } catch {
    return undefined;
  }
}

/** Full calldata (selector + arguments), decoded against the known ENS ABIs; the bare selector and raw bytes otherwise. */
export function decodeCalldata(data: Hex, depth = 0): DecodedCall {
  return knownCall(data, depth) ?? { fn: data.length >= 10 ? data.slice(0, 10) : data, args: [], raw: data };
}

/** A request's `executionParams` (arguments without the selector) decoded against `signature`; raw when that fails. */
export function decodeParams(signature: string, params: Hex): DecodedCall {
  try {
    const fn = parseAbiItem(`function ${signature}`) as AbiFunction;
    return { fn: signature, args: args(fn, decodeAbiParameters(fn.inputs, params), 0) };
  } catch {
    return { fn: signature, args: [], raw: params };
  }
}

/** The decoded call as indented lines, nothing clipped (the CLI's review). */
export function formatDecoded(c: DecodedCall, indent = ""): string[] {
  const out = [`${indent}${c.fn}`];
  if (c.raw !== undefined && c.raw !== "0x") out.push(`${indent}  raw ${c.raw}`);
  for (const a of c.args) {
    const label = `${indent}  ${a.name || "arg"} (${a.type})`;
    if (a.calls) {
      out.push(`${label}: ${a.value}`);
      a.calls.forEach((x, i) => {
        const lines = formatDecoded(x, `${indent}    `);
        lines[0] = `${indent}    [${i}] ${x.fn}`;
        out.push(...lines);
      });
    } else if (a.call) {
      out.push(`${label}:`);
      out.push(...formatDecoded(a.call, `${indent}    `));
    } else out.push(`${label}: ${a.value}`);
  }
  return out;
}
