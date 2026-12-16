import { describe, it, expect } from "vitest";
import type { PaymentPayload } from "@x402/core/types";
import type { VerifiedPaymentCanceledContext } from "@x402/core/server";
import { planCancel, type CancelPlan } from "../../../src/batch-settlement/server/verify";

const NETWORK = "eip155:84532";

const CHANNEL = {
  channelConfig: {
    payer: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    payerAuthorizer: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    receiver: "0x9876543210987654321098765432109876543210",
    receiverAuthorizer: "0x1111111111111111111111111111111111111111",
    token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    withdrawDelay: 900,
    salt: "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  voucher: {
    channelId: "0x1234",
    maxClaimableAmount: "1000",
    signature: "0xdeadbeef",
  },
};

const PAYLOADS = {
  voucher: { type: "voucher", ...CHANNEL },
  deposit: { type: "deposit", ...CHANNEL, deposit: { amount: "10000", authorization: {} } },
  refund: { type: "refund", ...CHANNEL },
  foreign: { type: "other" },
} as const;

type PayloadKind = keyof typeof PAYLOADS;
type Reason = VerifiedPaymentCanceledContext["reason"];

function context(
  kind: PayloadKind,
  reason: Reason,
  settledPhases: VerifiedPaymentCanceledContext["settledPhases"],
): VerifiedPaymentCanceledContext {
  return {
    paymentPayload: {
      x402Version: 2,
      accepted: { scheme: "batch-settlement", network: NETWORK },
      payload: PAYLOADS[kind],
    } as unknown as PaymentPayload,
    requirements: { scheme: "batch-settlement", network: NETWORK },
    phase: "cancel",
    reason,
    settledPhases,
  } as unknown as VerifiedPaymentCanceledContext;
}

describe("planCancel", () => {
  const none: CancelPlan = { kind: "none" };
  const release: CancelPlan = { kind: "release" };
  const rollback: CancelPlan = { kind: "rollback" };

  const cases: Array<{
    kind: PayloadKind;
    reason: Reason;
    phases: VerifiedPaymentCanceledContext["settledPhases"];
    expected: CancelPlan;
  }> = [];
  for (const reason of ["handler_failed", "handler_threw"] as const) {
    cases.push(
      { kind: "voucher", reason, phases: ["before-handler"], expected: rollback },
      { kind: "deposit", reason, phases: ["before-handler"], expected: rollback },
      { kind: "refund", reason, phases: ["before-handler"], expected: release },
      { kind: "voucher", reason, phases: [], expected: release },
      { kind: "deposit", reason, phases: [], expected: release },
      { kind: "refund", reason, phases: [], expected: release },
      { kind: "foreign", reason, phases: ["before-handler"], expected: none },
    );
  }
  for (const reason of ["after_verify_aborted", "settlement_preflight_failed"] as const) {
    for (const kind of ["voucher", "deposit", "refund"] as const) {
      cases.push({ kind, reason, phases: [], expected: release });
      // Only a handler failure rolls back; an earlier abort never has a before-handler charge.
      cases.push({ kind, reason, phases: ["before-handler"], expected: release });
    }
    cases.push({ kind: "foreign", reason, phases: [], expected: none });
  }

  it.each(cases)(
    "$kind payload, reason $reason, phases $phases -> $expected.kind",
    ({ kind, reason, phases, expected }) => {
      expect(planCancel(context(kind, reason, phases))).toEqual(expected);
    },
  );
});
