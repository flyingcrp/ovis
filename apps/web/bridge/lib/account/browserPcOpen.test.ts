import { expect, it } from "bun:test";
import { memoryAccountStore, newKey, type AccountStore } from "../../../../../packages/account/store.ts";
import { indexedDeviceStore, type RelayDeviceStore } from "../relay/device.ts";
import type { OtherPcCandidate } from "../relay/otherPc.ts";
import { openRelayTransport, RelayTransport } from "../relay/transport.ts";
import { browserPcOpen } from "./browserPcOpen.ts";

const id = "a".repeat(32);
const lan = "ws://192.168.1.8:7319";
const tailnet = "ws://100.64.0.8:7319";
const browser = { account: "one", signInId: "first", serverPublicKey: "pc-key" };
const pc = { server_id: id, name: "Desk", relay: "wss://relay.ovis.sh", browser };

async function signedIn() {
  const accounts = memoryAccountStore();
  const owner = { account: browser.account, sign_in_id: browser.signInId };
  await accounts.set("session", { ...owner, service: "https://account.example", provider: "github", access_token: "access", refresh_token: "refresh", expires_at: Date.now() + 60_000 });
  await accounts.set("signin_key", { ...owner, key: await newKey(), no: 1 });
  return accounts;
}

// Capture exactly the store the transport reads before racing its first direct and relay channels.
async function open(accounts: AccountStore, candidate: OtherPcCandidate = pc) {
  let row!: RelayDeviceStore;
  const connect = browserPcOpen(accounts, async (offer, options) => {
    expect(options?.accountOpensAll).toBe(true);
    row = options!.store!;
    return new RelayTransport(offer, options);
  }, indexedDeviceStore);
  const transport = await connect(candidate.server_id, new AbortController().signal, () => {}, candidate);
  transport.close();
  return {
    device: await row.get(candidate.server_id),
    admit: (direct: string[]) => row.update(candidate.server_id, (current) => ({ ...current!, direct })),
  };
}

it("reopens an account PC with its last authenticated routes, including an empty answer", async () => {
  const accounts = await signedIn();
  const first = await open(accounts);
  expect(first.device?.direct).toBeUndefined();
  await first.admit([lan, tailnet]);
  const second = await open(accounts);
  expect(second.device?.direct).toEqual([lan, tailnet]);
  expect(second.device?.device_id).toBe(first.device?.device_id);
  expect((await open(accounts, { ...pc, server_id: "b".repeat(32) })).device?.direct).toBeUndefined();
  expect((await open(accounts, { ...pc, browser: { ...browser, serverPublicKey: "other" } })).device?.direct).toBeUndefined();
  await second.admit([]);
  expect((await open(accounts, { ...pc, saved: { serverPublicKey: browser.serverPublicKey, direct: [lan] } })).device?.direct).toEqual([]);
});

it("can start with a matching pairing's addresses while still using the sign-in key", async () => {
  const accounts = await signedIn();
  const saved = { serverPublicKey: browser.serverPublicKey, direct: [lan] };
  const first = await open(accounts, { ...pc, saved });
  expect(first.device?.direct).toEqual([lan]);
  expect(first.device?.public_spki).toBe((await accounts.get("signin_key"))!.key.public_spki);
  expect((await open(accounts, { ...pc, saved: { ...saved, serverPublicKey: "other" } })).device?.direct).toBeUndefined();
});

it("tries the remembered LAN address first and falls back to the relay when the address is stale", async () => {
  const accounts = await signedIn();
  await (await open(accounts)).admit([lan]);
  const attempts: string[] = [];
  const connect = browserPcOpen(accounts, (offer, options) => openRelayTransport(offer, {
    ...options,
    directSocket: () => { throw new Error("unexpected socket"); },
    openChannel: async (_, channel) => {
      attempts.push(channel?.direct ?? "relay");
      throw new Error("unreachable");
    },
  }), indexedDeviceStore);
  await expect(connect(id, new AbortController().signal, () => {}, pc)).rejects.toThrow("unreachable");
  expect(attempts).toEqual([lan, "relay"]);
});

it("a late admission cannot write into another sign-in or bring back a signed-out key", async () => {
  const accounts = await signedIn();
  const old = await open(accounts);
  const next = { ...(await accounts.get("signin_key"))!, sign_in_id: "new", key: await newKey() };
  await accounts.set("signin_key", next);
  await old.admit([lan]);
  expect(await accounts.get("signin_key")).toEqual(next);
  await accounts.clear();
  await old.admit([tailnet]);
  expect(await accounts.get("signin_key")).toBeUndefined();
});

it("ignores invalid hints and lets admission finish when local storage fails", async () => {
  const accounts = await signedIn();
  const saved = { serverPublicKey: browser.serverPublicKey, direct: ["ws://203.0.113.1:7319"] };
  const first = await open({ ...accounts, update: async () => { throw new Error("quota"); } }, { ...pc, saved });
  expect(first.device?.direct).toBeUndefined();
  expect((await first.admit([lan])).direct).toEqual([lan]);
  expect((await open(accounts)).device?.direct).toBeUndefined();
});
