import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hashDomain, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { CLEARING_EMPTY_ROOT } from "../../../src/clearing/constants";
import { decodeEntryReceipt, encodeState, payRequestDigest } from "../../../src/clearing/encoding";
import { verifyReceipt } from "../../../src/clearing/receipt";
import {
  buildStateTypedData,
  deploymentId,
  deploymentNamespace,
  operatorAckDigest,
  recoverOperatorAck,
  recoverStateSigner,
  stateHash,
} from "../../../src/clearing/signature";
import { creditsRoot, paymentsRoot, verifyOpening } from "../../../src/clearing/tree";
import {
  type ClearingDeployment,
  type ClearingPayRequest,
  type ClearingPayResponse,
  type ClearingState,
  decodePayRequestPayload,
} from "../../../src/clearing/types";

function readFixture<T>(name: string): T {
  const url = new URL(`./fixtures/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as T;
}

interface LedgerVector {
  accounts: {
    operator: Hex;
    sender: Hex;
    receiver: Hex;
    second_receiver: Hex;
  };
  deployment: {
    chain_id: number;
    settlement: Hex;
    salt: Hex;
    namespace: Hex;
    domain_separator: Hex;
  };
  states: Array<{
    signer: Hex;
    message: Hex;
    typed: {
      epoch: number;
      account: Hex;
      payments: Hex;
      previous: Hex;
    };
    digest: Hex;
    signature: Hex;
  }>;
  other_domains: Array<{
    name: string;
    domain_name: string;
    domain_version: string;
    chain_id: number;
    settlement: Hex;
    salt: Hex;
    separator: Hex;
    digest: Hex;
  }>;
  acknowledgement: {
    signer: Hex;
    message: Hex;
    digest: Hex;
    signature: Hex;
  };
  receipt: Hex;
  genesis: {
    empty_payments_root: Hex;
  };
}

describe("clearing cross-language vectors", () => {
  const ledger = readFixture<LedgerVector>("ledger.json");

  const devnetDeployment: ClearingDeployment = {
    network: `eip155:${ledger.deployment.chain_id}`,
    asset: "0x0000000000000000000000000000000000000001",
    operator: ledger.accounts.operator,
    feeAccount: "0x0000000000000000000000000000000000000002",
    operatorUrl: "https://operator.invalid",
    settlement: ledger.deployment.settlement,
    salt: ledger.deployment.salt,
  };

  function vectorState(index: number): ClearingState {
    const s = ledger.states[index].typed;
    return {
      epoch: String(s.epoch),
      account: s.account,
      payments: s.payments,
      previous: s.previous,
    };
  }

  it("matches the empty payments root and deployment namespace", () => {
    expect(paymentsRoot([])).toBe(ledger.genesis.empty_payments_root);
    expect(CLEARING_EMPTY_ROOT).toBe(ledger.genesis.empty_payments_root);
    const nsHex = `0x${Buffer.from(deploymentNamespace(devnetDeployment)).toString("hex")}`;
    expect(nsHex).toBe(ledger.deployment.namespace);
  });

  it("matches the EIP-712 domain separator, state hashes, and recovered signers", async () => {
    const td0 = buildStateTypedData(devnetDeployment, vectorState(0));
    const sep = hashDomain({
      domain: td0.domain,
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
          { name: "salt", type: "bytes32" },
        ],
      },
    });
    expect(sep).toBe(ledger.deployment.domain_separator);

    for (let i = 0; i < ledger.states.length; i++) {
      const st = vectorState(i);
      expect(`0x${Buffer.from(encodeState(st)).toString("hex")}`).toBe(ledger.states[i].message);
      expect(stateHash(devnetDeployment, st)).toBe(ledger.states[i].digest);
      const recovered = await recoverStateSigner(devnetDeployment, st, ledger.states[i].signature);
      expect(recovered.toLowerCase()).toBe(ledger.states[i].signer.toLowerCase());
    }
  });

  it("produces distinct digests for every altered domain parameter in other_domains", () => {
    const st0 = vectorState(0);
    for (const other of ledger.other_domains) {
      if (other.domain_name === "Base Micropayments" && other.domain_version === "1") {
        const alt: ClearingDeployment = {
          ...devnetDeployment,
          network: `eip155:${other.chain_id}`,
          settlement: other.settlement,
          salt: other.salt,
        };
        expect(stateHash(alt, st0)).toBe(other.digest);
      }
      expect(other.digest).not.toBe(ledger.states[0].digest);
    }
  });

  it("matches the operator acknowledgement digest, signature, and binary entryReceipt", async () => {
    const st0 = vectorState(0);
    expect(operatorAckDigest(devnetDeployment, st0)).toBe(ledger.acknowledgement.digest);
    const recoveredOp = await recoverOperatorAck(
      devnetDeployment,
      st0,
      ledger.acknowledgement.signature,
    );
    expect(recoveredOp.toLowerCase()).toBe(ledger.acknowledgement.signer.toLowerCase());

    const decoded = decodeEntryReceipt(ledger.receipt);
    expect(decoded.state.epoch).toBe(st0.epoch);
    expect(decoded.state.payments).toBe(st0.payments);
    expect(decoded.entry.recipient.toLowerCase()).toBe(ledger.accounts.receiver.toLowerCase());
    expect(decoded.entry.cumulative).toBe("5");
    verifyOpening(decoded.entry, decoded.opening, decoded.state.payments);

    const req: ClearingPayRequest = {
      payerState: st0,
      signature: ledger.states[0].signature,
      credits: [
        { recipient: ledger.accounts.second_receiver, amount: "7" },
        { recipient: ledger.accounts.receiver, amount: "5" },
      ],
      nextSignature: ledger.states[1].signature,
      latest: ledger.genesis.empty_payments_root,
    };
    expect(creditsRoot(req.credits)).toBe(vectorState(1).payments);

    const resp: ClearingPayResponse = {
      requestDigest: payRequestDigest(req),
      ack: {
        epoch: decoded.state.epoch,
        account: decoded.state.account,
        cumulativeDebit: "12",
        payments: decoded.state.payments,
        previous: decoded.state.previous,
        payerSignature: decoded.signature,
        operatorSignature: decoded.acknowledgement,
      },
      receipts: [
        {
          recipient: decoded.entry.recipient,
          cumulative: decoded.entry.cumulative,
          opening: decoded.opening,
          entryReceipt: ledger.receipt,
        },
      ],
    };

    const verified = await verifyReceipt(devnetDeployment, req, resp, ledger.accounts.receiver, 5n);
    expect(verified.cumulative).toBe("5");
  });

  it("verifies the recorded operator pay request and response fixtures end to end", async () => {
    const recordedReq = decodePayRequestPayload(readFixture("live_pay_request.json"));
    const recordedResp = readFixture<ClearingPayResponse>("live_pay_response.json");

    const recordedDeployment: ClearingDeployment = {
      network: "eip155:84532",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      operator: "0x036C6Bd4e3BAAE7EEA47a3A9c45D9836518c237F",
      feeAccount: "0x23Cb0c6505C00954B61c0C4D139Ed08b7Cc549B9",
      operatorUrl: "https://operator.example",
      settlement: "0xEE75f520740B0B309ed0209Dbd22e3d0D2C9EEC3",
      salt: "0x57b84cad38550c6ff7fd383749859aadb9708006cbb8f521d6e546466f98a26d",
    };

    expect(payRequestDigest(recordedReq)).toBe(recordedResp.requestDigest);
    expect(
      (
        await recoverStateSigner(recordedDeployment, recordedReq.payerState, recordedReq.signature)
      ).toLowerCase(),
    ).toBe(recordedReq.payerState.account.toLowerCase());

    const seller = "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c" as Hex;
    const verified = await verifyReceipt(
      recordedDeployment,
      recordedReq,
      recordedResp,
      seller,
      1000n,
    );
    expect(verified.recipient).toBe(seller);
    expect(verified.cumulative).toBe("4000");

    // Pin exact deploymentId for live Base Sepolia deployment (Dec 8, 2026).
    const sepoliaDeployment: ClearingDeployment = {
      network: "eip155:84532",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      operator: "0x6473E0E83Eb43fA19c144f09d08D5165F64F30F2",
      feeAccount: "0xdAe9B270DE0B9101De8f4d59Dd06F95f954B5d2D",
      operatorUrl: "https://sepolia.micropayments.base.org",
      settlement: "0x8De03F800104B52a9105475d1213E2e614f8C561",
      salt: "0x5f9c788a171080bf102b13f5570772a9dc22a6cb941d1f92314b39824eb0dcca",
    };
    expect(deploymentId(sepoliaDeployment)).toBe(
      "0x69909c258581e2e941845e1336a32de0628013e95cfe4021d9a62ad06bf88cf3",
    );
  });

  it("signs with viem privateKeyToAccount via ClientEvmSigner and recovers identically", async () => {
    const account = privateKeyToAccount(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    );
    const st: ClearingState = {
      epoch: "7",
      account: account.address,
      payments: CLEARING_EMPTY_ROOT,
      previous: CLEARING_EMPTY_ROOT,
    };
    const td = buildStateTypedData(devnetDeployment, st);
    const sig = await account.signTypedData(td);
    const recovered = await recoverStateSigner(devnetDeployment, st, sig);
    expect(recovered).toBe(account.address);
  });
});
