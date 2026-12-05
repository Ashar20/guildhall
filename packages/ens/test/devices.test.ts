import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeFunctionData,
  encodeAbiParameters,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import {
  DEVICE_KEYS,
  addDeviceCalldata,
  deviceKeeperAbi,
  deviceLabelError,
  listDevices,
  readDevice,
  removeDeviceCalldata,
  splitDeviceName,
} from "../src/index.js";

const CERT = "alice.certified.guildhall.eth";
const KEEPER = "0x00000000000000000000000000000000000000a1" as Address;
const CERT_REG = "0x00000000000000000000000000000000000000c1" as Address;
const DEV_REG = "0x00000000000000000000000000000000000000d1" as Address;
const DEV_RES = "0x00000000000000000000000000000000000000e1" as Address;
const ALICE = "0x00000000000000000000000000000000000a11ce" as Address;
const PUBKEY = ("0x04" + "11".repeat(32) + "22".repeat(32)) as Hex;

test("splitDeviceName returns the label only for <label>.<certName>", () => {
  assert.equal(splitDeviceName(`laptop.${CERT}`, CERT), "laptop");
  assert.equal(splitDeviceName(`a.b.${CERT}`, CERT), null);
  assert.equal(splitDeviceName("laptop.bob.certified.guildhall.eth", CERT), null);
  assert.equal(splitDeviceName(`la.${CERT}`, CERT), null);
  assert.equal(splitDeviceName(CERT, CERT), null);
});

test("deviceLabelError matches SubnameLabels.valid", () => {
  assert.equal(deviceLabelError("laptop"), null);
  assert.equal(deviceLabelError("a-b"), null);
  assert.notEqual(deviceLabelError("ab"), null);
  assert.notEqual(deviceLabelError("ab--cd"), null);
  assert.equal(deviceLabelError("a-b--c"), null); // "--" only barred at positions 3-4
  assert.notEqual(deviceLabelError("Laptop"), null);
  assert.notEqual(deviceLabelError("lap.top"), null);
  assert.equal(deviceLabelError("a".repeat(32)), null);
  assert.notEqual(deviceLabelError("a".repeat(33)), null);
});

test("addDeviceCalldata and removeDeviceCalldata decode back to their args", () => {
  const add = addDeviceCalldata(KEEPER, "alice", "laptop", PUBKEY, "localhost", true);
  assert.equal(add.to, KEEPER);
  const d = decodeFunctionData({ abi: deviceKeeperAbi, data: add.data });
  assert.equal(d.functionName, "addDevice");
  assert.deepEqual(d.args, ["alice", "laptop", PUBKEY, "localhost", true]);
  const rm = removeDeviceCalldata(KEEPER, "alice", "laptop");
  const r = decodeFunctionData({ abi: deviceKeeperAbi, data: rm.data });
  assert.equal(r.functionName, "removeDevice");
  assert.deepEqual(r.args, ["alice", "laptop"]);
});

const textAbi = parseAbi(["function text(bytes32 node, string key) view returns (string)"]);
const dataAbi = parseAbi(["function data(bytes32 node, string key) view returns (bytes)"]);

type World = { registryOf?: Address; deviceOwner?: Address; certOwner?: Address; records?: Record<string, string>; devices?: string[] };
function stub(w: World) {
  const calls: string[] = [];
  const records = w.records ?? { [DEVICE_KEYS.pubkey]: PUBKEY, [DEVICE_KEYS.rpId]: "localhost", [DEVICE_KEYS.synced]: "1" };
  const client = {
    async readContract({ address, functionName, args }: { address: Address; functionName: string; args: readonly unknown[] }) {
      calls.push(`${address}:${functionName}`);
      switch (functionName) {
        case "certRegistry": return CERT_REG;
        case "registryOf": return w.registryOf ?? DEV_REG;
        case "devicesOf": return w.devices ?? [];
        case "findOwner":
          if (address === CERT_REG) return w.certOwner ?? ALICE;
          assert.equal(address, DEV_REG);
          assert.equal(args[0], "laptop");
          return w.deviceOwner ?? ALICE;
        case "getResolver":
          assert.equal(address, DEV_REG);
          return DEV_RES;
        case "resolve": {
          assert.equal(address, DEV_RES);
          const inner = args[1] as Hex;
          try {
            const q = decodeFunctionData({ abi: dataAbi, data: inner });
            return encodeAbiParameters([{ type: "bytes" }], [records[q.args[1]] as Hex]);
          } catch {
            const q = decodeFunctionData({ abi: textAbi, data: inner });
            return encodeAbiParameters([{ type: "string" }], [records[q.args[1]] ?? ""]);
          }
        }
        default: throw new Error(`unexpected ${functionName}`);
      }
    },
  };
  return { client: client as unknown as PublicClient, calls };
}

test("readDevice walks registryOf -> findOwner -> getResolver -> records", async () => {
  const { client, calls } = stub({});
  const dev = await readDevice(client, KEEPER, `laptop.${CERT}`, CERT);
  assert.deepEqual(dev, { exists: true, owner: ALICE, certOwner: ALICE, pubkey: PUBKEY, rpId: "localhost", synced: true });
  const at = (k: string) => calls.indexOf(k);
  assert.ok(at(`${KEEPER}:registryOf`) >= 0 && at(`${KEEPER}:registryOf`) < at(`${DEV_REG}:findOwner`));
  assert.ok(at(`${DEV_REG}:findOwner`) < at(`${DEV_REG}:getResolver`));
  assert.ok(at(`${DEV_REG}:getResolver`) < at(`${DEV_RES}:resolve`));
  assert.ok(at(`${CERT_REG}:findOwner`) >= 0);
  const order = calls.map((c) => c.split(":")[1]);
  assert.ok(!order.includes("getSubregistry"));
});

test("readDevice reports synced=false for \"0\" and the cert owner separately", async () => {
  const BOB = "0x0000000000000000000000000000000000000b0b" as Address;
  const { client } = stub({ certOwner: BOB, records: { [DEVICE_KEYS.pubkey]: PUBKEY, [DEVICE_KEYS.rpId]: "x.org", [DEVICE_KEYS.synced]: "0" } });
  const dev = await readDevice(client, KEEPER, `laptop.${CERT}`, CERT);
  assert.equal(dev.synced, false);
  assert.equal(dev.rpId, "x.org");
  assert.equal(dev.owner, ALICE);
  assert.equal(dev.certOwner, BOB);
});

test("readDevice: no registry or no owner means the device does not exist", async () => {
  for (const w of [{ registryOf: zeroAddress }, { deviceOwner: zeroAddress }] as World[]) {
    const { client, calls } = stub(w);
    const dev = await readDevice(client, KEEPER, `laptop.${CERT}`, CERT);
    assert.equal(dev.exists, false);
    assert.equal(dev.owner, null);
    assert.equal(dev.pubkey, null);
    assert.equal(dev.rpId, "");
    assert.equal(dev.synced, false);
    assert.ok(!calls.some((c) => c.endsWith(":resolve")), "records are never read for a missing device");
  }
});

test("readDevice rejects a device name outside the cert name", async () => {
  const { client } = stub({});
  const dev = await readDevice(client, KEEPER, "laptop.bob.certified.guildhall.eth", CERT);
  assert.equal(dev.exists, false);
});

test("listDevices returns full device names in add order", async () => {
  const { client } = stub({ devices: ["laptop", "phone"] });
  assert.deepEqual(await listDevices(client, KEEPER, CERT), [`laptop.${CERT}`, `phone.${CERT}`]);
});

test("readDevice treats a malformed name as missing, never throws", async () => {
  const { client, calls } = stub({});
  for (const [dev, cert] of [[`a..b.${CERT}`, CERT], ["lap top." + CERT, CERT], [`laptop.${CERT}`, "al..ice.certified.guildhall.eth"]]) {
    const r = await readDevice(client, KEEPER, dev!, cert!);
    assert.equal(r.exists, false);
  }
  assert.equal(calls.length, 0);
});
