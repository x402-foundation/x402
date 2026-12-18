import {
  HttpHandler,
  ParamDictionaryIdentifier,
  ParamDictionaryIdentifierURef,
  RpcClient,
} from "casper-js-sdk";
import type { StateGetDictionaryResult } from "casper-js-sdk";
import {
  activeContract,
  cep18AllowanceKey,
  cep18BalanceKey,
  dictionaryURef,
  isDictionaryItemMissing,
  latestBlock,
  PERMIT2_PAUSED_KEY,
  permit2NonceKey,
} from "../../chainstate";
import type { UptoContracts } from "../../types";
import { hexToBytes } from "../../utils";

/** Chain state the verify checks need, read at one state root. */
export type ChainView = {
  chainTime: bigint;
  nonceUsed: boolean;
  paused: boolean;
  allowance: bigint;
  balance: bigint;
};

export type ChainReader = (
  rpcUrl: string,
  contracts: UptoContracts,
  asset: string,
  owner: Uint8Array,
  nonce: bigint,
) => Promise<ChainView>;

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Runs `fn`, rethrowing any failure with `prefix`. */
async function prefixed<T>(prefix: string, fn: () => Promise<T> | T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw new Error(`${prefix}: ${errorMessage(err)}`, { cause: err });
  }
}

/** Reads one dictionary item by seed URef; undefined when the node reports it absent. */
async function readItem(
  rpc: RpcClient,
  stateRoot: string,
  seedUref: string,
  itemKey: string,
): Promise<StateGetDictionaryResult | undefined> {
  try {
    return await rpc.getDictionaryItemByIdentifier(
      stateRoot,
      new ParamDictionaryIdentifier(
        undefined,
        undefined,
        new ParamDictionaryIdentifierURef(itemKey, seedUref),
      ),
    );
  } catch (err) {
    if (isDictionaryItemMissing(err)) return undefined;
    throw err;
  }
}

/** Decodes an Odra state value holding a bool: List<U8> of exactly one byte, 0 or 1. */
function odraBool(result: StateGetDictionaryResult): boolean {
  const elements = result.storedValue.clValue?.list?.elements;
  if (!elements || elements.length !== 1 || !elements[0].ui8) {
    throw new Error("expected one byte");
  }
  const byte = elements[0].ui8.toNumber();
  if (byte !== 0 && byte !== 1) throw new Error("byte is not a bool");
  return byte === 1;
}

async function readU256(
  rpc: RpcClient,
  stateRoot: string,
  seedUref: string,
  itemKey: string,
): Promise<bigint> {
  const result = await readItem(rpc, stateRoot, seedUref, itemKey);
  if (!result) return 0n;
  const value = result.storedValue.clValue?.ui256?.toString();
  if (!value || !/^\d+$/.test(value)) throw new Error("missing U256 value");
  return BigInt(value);
}

/**
 * Reads the latest block once and, at its state root, the Permit2 used_nonces
 * entry for (owner, nonce), Permit2's is_paused flag, and the token's allowance
 * (owner to Permit2) and balance of owner. Missing dictionary items mean an
 * unused nonce, an unpaused Permit2, and a zero allowance or balance.
 *
 * @param rpcUrl - Casper node RPC URL.
 * @param contracts - Permit2 and proxy packages of the network.
 * @param asset - Token contract package hash (hex).
 * @param owner - Owner as a 33-byte serialized Key.
 * @param nonce - Permit2 nonce.
 * @returns Chain time, nonce state, pause state, allowance and balance.
 */
export const readChainView: ChainReader = async (rpcUrl, contracts, asset, owner, nonce) => {
  const rpc = new RpcClient(new HttpHandler(rpcUrl));
  const block = await latestBlock(rpc);

  const permit2Contract = await prefixed("permit2", () =>
    activeContract(rpc, block, contracts.permit2Package),
  );
  const usedNonces = await prefixed("permit2", () =>
    dictionaryURef(permit2Contract, "used_nonces"),
  );
  const nonceItem = await prefixed("permit2 used_nonces", async () => {
    const item = await readItem(rpc, block.stateRoot, usedNonces, permit2NonceKey(owner, nonce));
    if (item && item.storedValue.clValue?.bool === undefined) throw new Error("missing Bool value");
    return item;
  });
  const nonceUsed = nonceItem?.storedValue.clValue?.bool?.getValue() === true;

  const odraState = await prefixed("permit2", () => dictionaryURef(permit2Contract, "state"));
  // Odra stores each state field as List<U8> holding its bytesrepr.
  const paused = await prefixed("permit2 is_paused", async () => {
    const item = await readItem(rpc, block.stateRoot, odraState, PERMIT2_PAUSED_KEY);
    return item ? odraBool(item) : false;
  });

  const tokenContract = await prefixed("token", () => activeContract(rpc, block, asset));
  const allowances = await prefixed("token", () => dictionaryURef(tokenContract, "allowances"));
  const balances = await prefixed("token", () => dictionaryURef(tokenContract, "balances"));

  // Permit2 pulls the tokens, so the CEP-18 spender is its package as a Key::Hash.
  const spender = new Uint8Array([0x01, ...hexToBytes(contracts.permit2Package)]);

  const allowance = await prefixed("token allowances", () =>
    readU256(rpc, block.stateRoot, allowances, cep18AllowanceKey(owner, spender)),
  );
  const balance = await prefixed("token balances", () =>
    readU256(rpc, block.stateRoot, balances, cep18BalanceKey(owner)),
  );
  return { chainTime: block.chainTime, nonceUsed, paused, allowance, balance };
};
