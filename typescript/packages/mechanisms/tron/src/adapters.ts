import { TronWeb, utils } from "tronweb";
import type {
  ClientTronSigner,
  ContractCall,
  FacilitatorTronSigner,
  PreparedTransaction,
} from "./types";
import { NETWORKS } from "./constants";
import { normalizeAddress, normalizeTxID, publicAddress } from "./utils";
import { record } from "./validation";

/**
 * Adapt a caller-owned TronWeb wallet; keys remain in that instance.
 *
 * @param tronWeb - Wallet instance with a configured default account.
 * @param network - Exact canonical network served by the wallet's RPC.
 * @returns Typed-data client signer.
 */
export function createClientTronSigner(tronWeb: TronWeb, network: string): ClientTronSigner {
  if (!Object.hasOwn(NETWORKS, network)) throw new Error("invalid_exact_tron_network_mismatch");
  const address = publicAddress(String(tronWeb.defaultAddress.base58));
  return {
    address,
    network,
    signTypedData: async data =>
      tronWeb.trx._signTypedData(
        data.domain,
        Object.fromEntries(Object.entries(data.types).map(([k, v]) => [k, [...v]])),
        data.message,
      ) as `0x${string}`,
  };
}

export interface TronWebFacilitatorOptions {
  /** Maximum energy fee, in SUN; defaults to 100 TRX. */
  feeLimit?: number;
  /** Optional staked/delegated resource policy. Default requires balance covering feeLimit + 1 TRX for bandwidth. */
  checkResources?: () => Promise<boolean>;
}
type AbiInput = { type: string; components?: AbiInput[] };
/**
 * Convert ABI tuples to their canonical selector type.
 *
 * @param input - ABI node.
 * @returns Canonical ABI type.
 */
function abiType(input: AbiInput): string {
  return input.type.startsWith("tuple")
    ? "(" + (input.components ?? []).map(abiType).join(",") + ")" + input.type.slice(5)
    : input.type;
}
/**
 * Encode a validated call for node construction and local raw-data comparison.
 *
 * @param call - Canonical settlement call.
 * @returns Selector, parameters and expected data bytes.
 */
function encodeCall(call: ContractCall) {
  const entry = call.abi.find(x => x.type === "function" && x.name === call.functionName);
  if (!entry || !Array.isArray(entry.inputs)) throw new Error("Missing function ABI");
  const types = (entry.inputs as AbiInput[]).map(abiType);
  const selector = call.functionName + "(" + types.join(",") + ")";
  const parameters = types.map((type, i) => ({ type, value: call.args[i] }));
  const data =
    TronWeb.sha3(selector).slice(2, 10) +
    utils.abi.encodeParams(types, [...call.args]).replace(/^0x/, "");
  return { selector, parameters, data };
}
/**
 * Derive the authoritative identity from protobuf raw_data, checking display encodings.
 *
 * @param transaction - Built or signed TRON transaction.
 * @returns Original raw bytes and SHA-256 transaction identity.
 */
function identity(transaction: Record<string, unknown>) {
  const pb = utils.transaction.txJsonToPb(transaction);
  const raw = utils.transaction.txPbToRawDataHex(pb).replace(/^0x/, "").toLowerCase();
  const txID = normalizeTxID(utils.transaction.txPbToTxID(pb));
  if (
    typeof transaction.raw_data_hex !== "string" ||
    transaction.raw_data_hex.toLowerCase() !== raw
  )
    throw new Error("Transaction raw_data_hex mismatch");
  if (typeof transaction.txID !== "string" || normalizeTxID(transaction.txID) !== txID)
    throw new Error("Transaction txID mismatch");
  return { raw, txID };
}
/**
 * Reject node-built transactions that do anything beyond the configured settlement call.
 *
 * @param transaction - Unsigned node transaction.
 * @param call - Expected contract call.
 * @param issuer - Actual fee-paying account.
 * @param data - Locally encoded call data.
 * @param feeLimit - Configured maximum energy cost.
 */
function validateTransaction(
  transaction: Record<string, unknown>,
  call: ContractCall,
  issuer: string,
  data: string,
  feeLimit: number,
): void {
  const raw = record(transaction.raw_data);
  if (!Array.isArray(raw.contract) || raw.contract.length !== 1 || raw.fee_limit !== feeLimit)
    throw new Error("Unexpected transaction envelope");
  const contract = record(raw.contract[0]);
  const parameter = record(contract.parameter);
  const value = record(parameter.value);
  const tronHex = (address: string) => "41" + normalizeAddress(address).slice(2);
  if (
    contract.type !== "TriggerSmartContract" ||
    parameter.type_url !== "type.googleapis.com/protocol.TriggerSmartContract" ||
    value.owner_address !== tronHex(issuer) ||
    value.contract_address !== tronHex(call.address) ||
    value.data !== data ||
    (value.call_value ?? 0) !== 0 ||
    (value.call_token_value ?? 0) !== 0 ||
    (value.token_id ?? 0) !== 0 ||
    (contract.Permission_id ?? 0) !== 0
  )
    throw new Error("Node changed settlement call");
  if (
    !Number.isSafeInteger(raw.expiration) ||
    Number(raw.expiration) <= Date.now() + 6000 ||
    !Number.isSafeInteger(raw.timestamp)
  )
    throw new Error("Invalid transaction lifetime");
}
/**
 * Adapt TronWeb with a strict preparation/broadcast boundary and explicit node views.
 * The RPC endpoints must belong to the canonical network supplied by the operator.
 *
 * @param tronWeb - Caller-owned signing wallet and RPC transport.
 * @param network - Canonical TRON network.
 * @param options - Fee and submitting-account resource policy.
 * @returns Facilitator signer with pre-broadcast txID derivation.
 */
export function createFacilitatorTronSigner(
  tronWeb: TronWeb,
  network: string,
  options: TronWebFacilitatorOptions = {},
): FacilitatorTronSigner {
  const client = createClientTronSigner(tronWeb, network);
  const feeLimit = options.feeLimit ?? 100000000;
  if (!Number.isSafeInteger(feeLimit) || feeLimit <= 0) throw new Error("Invalid fee limit");
  return {
    network,
    getAddresses: () => [client.address],
    async getChainTime() {
      const block = await tronWeb.trx.getCurrentBlock();
      return { timestamp: block.block_header.raw_data.timestamp / 1000, observedAt: Date.now() };
    },
    async isReady() {
      const account = await tronWeb.trx.getAccount(client.address);
      if (!account.address) return false;
      // This adapter submits one ordinary owner signature with permission id zero.
      const owner = account.owner_permission;
      if (owner) {
        const signingAddress = TronWeb.address.toHex(client.address).toLowerCase();
        if (
          !Number.isSafeInteger(owner.threshold) ||
          owner.threshold < 1 ||
          !Array.isArray(owner.keys) ||
          !owner.keys.some(
            key =>
              key.address.toLowerCase() === signingAddress &&
              Number.isSafeInteger(key.weight) &&
              key.weight >= owner.threshold,
          )
        )
          return false;
      }
      if (options.checkResources) return options.checkResources();
      return BigInt(account.balance ?? 0) >= BigInt(feeLimit) + 1000000n;
    },
    async readContract(call) {
      const contract = await tronWeb.contract(
        call.abi as Parameters<TronWeb["contract"]>[0],
        call.address,
      );
      const method = contract.methods[call.functionName];
      if (!method) throw new Error("Contract method unavailable");
      return method(...call.args).call();
    },
    async verifyTypedData(data) {
      const recovered = utils.typedData.verifyTypedData(
        data.domain,
        Object.fromEntries(Object.entries(data.types).map(([k, v]) => [k, [...v]])),
        data.message,
        data.signature,
      );
      return normalizeAddress(recovered) === normalizeAddress(data.address);
    },
    async simulateContract(call) {
      const encoded = encodeCall(call);
      // Inspect the raw node response before TronWeb's helper throws away execution messages.
      const result = await tronWeb.fullNode.request<{
        result?: { result?: boolean; message?: string };
        constant_result?: string[];
        transaction?: { ret?: { contractRet?: string }[] };
      }>(
        "wallet/triggerconstantcontract",
        {
          owner_address: "41" + normalizeAddress(client.address).slice(2),
          contract_address: "41" + normalizeAddress(call.address).slice(2),
          function_selector: encoded.selector,
          parameter: encoded.data.slice(8),
          call_value: 0,
        },
        "post",
      );
      if (result.result?.message) return "reverted";
      if (result.result?.result === false) return "reverted";
      if (
        (result.transaction as unknown as { ret?: { contractRet?: string }[] })?.ret?.some(
          r => r.contractRet && r.contractRet !== "SUCCESS",
        )
      )
        return "reverted";
      if (
        result.result?.result !== true ||
        !Array.isArray(result.constant_result) ||
        result.constant_result.length === 0
      )
        return "unavailable";
      return "success";
    },
    async prepareContract(call) {
      const encoded = encodeCall(call);
      const built = await tronWeb.transactionBuilder.triggerSmartContract(
        call.address,
        encoded.selector,
        { feeLimit, callValue: 0 },
        encoded.parameters as Parameters<TronWeb["transactionBuilder"]["triggerSmartContract"]>[3],
        client.address,
      );
      if (built.result?.result !== true || !built.transaction)
        throw new Error("Transaction preparation failed");
      const unsigned = built.transaction as unknown as Record<string, unknown>;
      validateTransaction(unsigned, call, client.address, encoded.data, feeLimit);
      const original = identity(unsigned);
      const signed = (await tronWeb.trx.sign(built.transaction)) as unknown as Record<
        string,
        unknown
      >;
      if (identity(signed).raw !== original.raw)
        throw new Error("Wallet changed settlement transaction");
      if (
        !Array.isArray(signed.signature) ||
        signed.signature.length !== 1 ||
        typeof signed.signature[0] !== "string" ||
        !/^[0-9a-fA-F]{130}$/.test(signed.signature[0])
      )
        throw new Error("Ordinary signed transaction required");
      const recovered = TronWeb.address.fromHex(
        utils.crypto.ecRecover(original.txID, signed.signature[0]),
      );
      if (normalizeAddress(recovered) !== normalizeAddress(client.address))
        throw new Error("Wallet signed with an unexpected key");
      return { txID: original.txID, signedTransaction: signed };
    },
    async broadcast(prepared: PreparedTransaction) {
      if (identity(prepared.signedTransaction).txID !== normalizeTxID(prepared.txID))
        throw new Error("Stored transaction identity mismatch");
      const result = await tronWeb.trx.sendRawTransaction(
        prepared.signedTransaction as unknown as Parameters<
          TronWeb["trx"]["sendRawTransaction"]
        >[0],
      );
      if (!result.result) throw new Error("Broadcast response unresolved; reconcile original txID");
      if (result.txid && normalizeTxID(result.txid) !== normalizeTxID(prepared.txID))
        throw new Error("Broadcast txID mismatch");
    },
    async getReceipt(txID, policy) {
      const info =
        policy === "solidified"
          ? await tronWeb.trx.getTransactionInfo(txID)
          : await tronWeb.trx.getUnconfirmedTransactionInfo(txID);
      // A complete node receipt with no logs is negative evidence, not an unavailable log list.
      return {
        ...info,
        ...(info.id && info.blockNumber !== undefined && info.receipt?.result
          ? { log: info.log ?? [] }
          : {}),
      };
    },
  };
}
