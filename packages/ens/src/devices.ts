/**
 * Steer devices as ENS names (`<device>.<cert>.certified.guildhall.eth`), minted by DeviceKeeper.
 * Calldata builders for the cert owner's wallet, and reads for the room server and the web.
 *
 * readDevice finds the device registry through `DeviceKeeper.registryOf(certLabel)` (it follows the
 * cert's current owner), never through the cert registry's `getSubregistry`, which can still point at a
 * previous owner's registry. Existence is `findOwner` in that registry: records outlive a delete.
 */
import { encodeFunctionData, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { normalize } from "viem/ens";
import { readDataFrom, readTextFrom, registryAbi, type Call } from "./v2.js";

export const DEVICE_KEYS = { pubkey: "guild.device.pubkey", rpId: "guild.device.rpid", synced: "guild.device.synced" } as const;

export const deviceKeeperAbi = parseAbi([
  "function addDevice(string certLabel, string deviceLabel, bytes pubkey, string rpId, bool synced)",
  "function removeDevice(string certLabel, string deviceLabel)",
  "function devicesOf(string certLabel) view returns (string[])",
  "function registryOf(string certLabel) view returns (address)",
  "function certRegistry() view returns (address)",
  "function deviceResolver() view returns (address)",
  "function MAX_DEVICES() view returns (uint256)",
  "event DeviceAdded(string certLabel, string deviceLabel, address indexed owner)",
  "event DeviceRemoved(string certLabel, string deviceLabel, address indexed owner)",
  "error NotCertOwner()",
  "error InvalidLabel(string label)",
  "error DeviceExists(string deviceLabel)",
  "error NoSuchDevice(string deviceLabel)",
  "error TooManyDevices()",
  "error BadPubkey()",
]);

export function addDeviceCalldata(keeper: Address, certLabel: string, deviceLabel: string, pubkey: Hex, rpId: string, synced: boolean): Call {
  return { to: keeper, data: encodeFunctionData({ abi: deviceKeeperAbi, functionName: "addDevice", args: [certLabel, deviceLabel, pubkey, rpId, synced] }) };
}

export function removeDeviceCalldata(keeper: Address, certLabel: string, deviceLabel: string): Call {
  return { to: keeper, data: encodeFunctionData({ abi: deviceKeeperAbi, functionName: "removeDevice", args: [certLabel, deviceLabel] }) };
}

/** Same rule as `SubnameLabels.valid`: a-z 0-9 '-', 3 to 32 chars, no "--" at positions 3-4. Null when valid. */
export function deviceLabelError(label: string): string | null {
  if (label.length < 3 || label.length > 32) return "device names are 3 to 32 characters";
  if (label.length >= 4 && label[2] === "-" && label[3] === "-") return "device names can't have -- in the third and fourth place";
  if (!/^[a-z0-9-]+$/.test(label)) return "device names use a-z, 0-9 and -";
  return null;
}

/** The device label when `device` is exactly `<label>.<certName>` with a valid label, else null. */
export function splitDeviceName(device: string, certName: string): string | null {
  const suffix = `.${certName}`;
  if (!device.endsWith(suffix)) return null;
  const label = device.slice(0, -suffix.length);
  return deviceLabelError(label) === null ? label : null;
}

export type DeviceRecord = {
  exists: boolean;
  /** Holder of the device name in the cert's device registry. */
  owner: Address | null;
  /** Holder of the cert name itself; the room server checks owner === certOwner. */
  certOwner: Address | null;
  pubkey: Hex | null;
  rpId: string;
  synced: boolean;
};

const MISSING = (certOwner: Address | null = null): DeviceRecord => ({ exists: false, owner: null, certOwner, pubkey: null, rpId: "", synced: false });
const nonZero = (a: Address): Address | null => (a.toLowerCase() === zeroAddress ? null : a);

/** Existence and records of `device` (a full name) under `certName`, via DeviceKeeper's registry for the cert's current owner. */
export async function readDevice(c: PublicClient, keeper: Address, device: string, certName: string): Promise<DeviceRecord> {
  let deviceName: string;
  let cert: string;
  try {
    deviceName = normalize(device);
    cert = normalize(certName);
  } catch {
    return MISSING(); // a malformed name is not a device
  }
  const deviceLabel = splitDeviceName(deviceName, cert);
  if (!deviceLabel) return MISSING();
  const certLabel = cert.split(".")[0]!;

  const certRegistry = await c.readContract({ address: keeper, abi: deviceKeeperAbi, functionName: "certRegistry" });
  const [certOwnerRaw, registry] = await Promise.all([
    c.readContract({ address: certRegistry, abi: registryAbi, functionName: "findOwner", args: [certLabel] }),
    c.readContract({ address: keeper, abi: deviceKeeperAbi, functionName: "registryOf", args: [certLabel] }),
  ]);
  const certOwner = nonZero(certOwnerRaw);
  if (!nonZero(registry)) return MISSING(certOwner);

  const owner = nonZero(await c.readContract({ address: registry, abi: registryAbi, functionName: "findOwner", args: [deviceLabel] }));
  if (!owner) return MISSING(certOwner);
  const resolver = await c.readContract({ address: registry, abi: registryAbi, functionName: "getResolver", args: [deviceLabel] });

  const [pubkey, rpId, synced] = await Promise.all([
    readDataFrom(resolver, deviceName, DEVICE_KEYS.pubkey, c),
    readTextFrom(resolver, deviceName, DEVICE_KEYS.rpId, c),
    readTextFrom(resolver, deviceName, DEVICE_KEYS.synced, c),
  ]);
  return { exists: true, owner, certOwner, pubkey: pubkey === "0x" ? null : pubkey, rpId, synced: synced === "1" };
}

/** Full device names of the cert name's current owner, in add order. */
export async function listDevices(c: PublicClient, keeper: Address, certName: string): Promise<string[]> {
  const cert = normalize(certName);
  const labels = await c.readContract({ address: keeper, abi: deviceKeeperAbi, functionName: "devicesOf", args: [cert.split(".")[0]!] });
  return labels.map((l) => `${l}.${cert}`);
}
