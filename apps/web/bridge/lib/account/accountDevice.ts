/**
 * Signing in to a PC as the account's device (device table T34, T40; Track D's account-joined rows): the row is
 * accountDeviceId(server_id, sign-in key) on that PC, signed with the sign-in key and pinned to the PC's own key.
 * The key never moves: an account-joined row is not relinked, so the store refuses any change to it.
 */
import type { AccountStore, SignInKey } from "../../../../../packages/account/store.ts";
import { accountDeviceId } from "../../../../../packages/crypto/account-records.ts";
import { isDirectCarrier, MAX_DIRECT_CARRIERS } from "../../../../../packages/mux/relay-mux.ts";
import type { RelayOffer } from "../../../../../packages/mux/relay-offer.ts";
import type { RelayDevice, RelayDeviceStore } from "../relay/device.ts";

export function accountDevice(offer: RelayOffer, key: { readonly private_key: CryptoKey; readonly public_spki: string }): RelayDevice {
  return {
    server_id: offer.server_id, server_public_key: offer.server_public_key, relay: offer.relay,
    ...(offer.name === undefined ? {} : { name: offer.name }),
    device_id: accountDeviceId(offer.server_id, key.public_spki), private_key: key.private_key, public_spki: key.public_spki, label: "Device",
  };
}

export class AccountRowImmutableError extends Error {
  constructor() {
    super("An account-joined row keeps its sign-in key");
    this.name = "AccountRowImmutableError";
  }
}

/**
 * `store`, with `device` answered for its PC: every other PC's saved pairing stays as it is. The channel's admission
 * update (direct carriers) is kept; a change to the row's key or id is refused (T40).
 */
export function withAccountDevice(store: RelayDeviceStore, device: RelayDevice, admitted?: (direct: readonly string[]) => void): RelayDeviceStore {
  let current: RelayDevice = { ...device };
  return {
    get: async (serverId) => serverId === device.server_id ? current : store.get(serverId),
    list: async () => [...(await store.list()).filter((saved) => saved.server_id !== device.server_id), current],
    remove: (serverId) => serverId === device.server_id ? Promise.resolve() : store.remove(serverId),
    update: async (serverId, change, source) => {
      if (serverId !== device.server_id) return store.update(serverId, change, source);
      const next = change(current);
      if (next.public_spki !== device.public_spki || next.private_key !== device.private_key || next.device_id !== device.device_id || next.server_id !== device.server_id || next.server_public_key !== device.server_public_key) throw new AccountRowImmutableError();
      const changed = next.direct !== current.direct;
      current = next;
      if (changed && next.direct) admitted?.(next.direct);
      return next;
    },
  };
}

/** Keep the addresses with the sign-in that learned them. The account row never becomes a saved pairing. */
export function accountDeviceStore(accounts: AccountStore, devices: RelayDeviceStore, offer: RelayOffer, key: SignInKey, paired?: readonly string[]): RelayDeviceStore {
  const { server_id: id, server_public_key } = offer;
  const cached = key.direct_by_pc?.[id];
  const hints = cached?.server_public_key === server_public_key ? cached.carriers : paired;
  const direct = Array.isArray(hints) && hints.length <= MAX_DIRECT_CARRIERS
    && hints.every((hint) => typeof hint === "string" && isDirectCarrier(hint)) ? hints : undefined;
  return withAccountDevice(devices, { ...accountDevice(offer, key.key), direct }, (carriers) => {
    // Admission must not wait for a cache write. Merge concurrent PCs and never revive a replaced sign-in.
    void accounts.update("signin_key", (now) => {
      if (now?.account !== key.account || now.sign_in_id !== key.sign_in_id || now.key.public_spki !== key.key.public_spki) return now;
      const previous = now.direct_by_pc?.[id];
      if (previous?.server_public_key === server_public_key && Array.isArray(previous.carriers)
        && previous.carriers.length === carriers.length && carriers.every((value, i) => value === previous.carriers[i])) return now;
      return { ...now, direct_by_pc: { ...now.direct_by_pc, [id]: { server_public_key, carriers } } };
    }).catch(() => {});
  });
}
