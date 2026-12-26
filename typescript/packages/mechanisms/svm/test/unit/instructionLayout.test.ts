import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from "@solana-program/compute-budget";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { describe, expect, it } from "vitest";
import { LIGHTHOUSE_PROGRAM_ADDRESS, MEMO_PROGRAM_ADDRESS } from "../../src/constants";
import * as Errors from "../../src/exact/facilitator/errors";
import {
  resolveProtocolLayout,
  type InstructionTuple,
} from "../../src/exact/facilitator/instructionLayout";
import type { DecodedInstructionView } from "../../src/exact/facilitator/smartWalletVerification";

const FEE_PAYER = "FeePayer1111111111111111111111111111111111";
const SETUP = "Setup11111111111111111111111111111111111111";
const FINISH = "Finish1111111111111111111111111111111111111";

const ix = (
  programAddress: string,
  data: number[] = [],
  accounts: string[] = [],
): DecodedInstructionView => ({
  programAddress,
  data: new Uint8Array(data),
  accounts: accounts.map(address => ({ address })),
});

const limit = ix(COMPUTE_BUDGET_PROGRAM_ADDRESS, [2, 0, 0, 0, 0]);
const price = ix(COMPUTE_BUDGET_PROGRAM_ADDRESS, [3, 0, 0, 0, 0, 0, 0, 0, 0]);
const transfer = ix(TOKEN_PROGRAM_ADDRESS, [12, 0, 0, 0, 0, 0, 0, 0, 0, 6]);
const memo = ix(MEMO_PROGRAM_ADDRESS, [0x61]);
const guard = ix(LIGHTHOUSE_PROGRAM_ADDRESS, [2]);
const protocol = [limit, price, transfer];

const layout = (
  instructions: DecodedInstructionView[],
  allowlists: {
    preflightInstructionAllowlist?: InstructionTuple[];
    postflightInstructionAllowlist?: InstructionTuple[];
  } = {},
) => resolveProtocolLayout(instructions, allowlists, FEE_PAYER);
const reason = (result: object) => ("errorReason" in result ? result.errorReason : undefined);

describe("resolveProtocolLayout", () => {
  it("uses the v1 transfer/memo order with assertion guards anywhere", () => {
    expect(
      resolveProtocolLayout([guard, transfer, guard, memo, memo, guard], {}, FEE_PAYER, 1),
    ).toMatchObject({ memoCount: 2, transferIx: transfer });
  });

  it.each([[], [0], [1], [18], [255]].map(data => [data]))(
    "rejects invalid Lighthouse data %j before a v1 layout error",
    data => {
      expect(
        reason(
          resolveProtocolLayout(
            [memo, ix(LIGHTHOUSE_PROGRAM_ADDRESS, data), transfer],
            {},
            FEE_PAYER,
            1,
          ),
        ),
      ).toBe(Errors.ErrInvalidLighthouseInstruction);
    },
  );

  it("accepts v1 guards naming the fee payer and rejects ComputeBudget even in an allowlisted block", () => {
    expect(
      reason(
        resolveProtocolLayout(
          [ix(LIGHTHOUSE_PROGRAM_ADDRESS, [2], [FEE_PAYER]), transfer],
          {},
          FEE_PAYER,
          1,
        ),
      ),
    ).toBeUndefined();
    expect(
      reason(
        resolveProtocolLayout(
          [limit, transfer],
          {
            preflightInstructionAllowlist: [
              [
                {
                  programAddress: COMPUTE_BUDGET_PROGRAM_ADDRESS,
                  discriminator: new Uint8Array([2]),
                },
              ],
            ],
          },
          FEE_PAYER,
          1,
        ),
      ),
    ).toBe(Errors.ErrTransactionV1ComputeBudgetInstruction);
  });

  it.each(Array.from({ length: 16 }, (_, i) => i + 2))(
    "accepts assertion discriminator %s",
    discriminator => {
      expect(
        reason(layout([ix(LIGHTHOUSE_PROGRAM_ADDRESS, [discriminator]), ...protocol])),
      ).toBeUndefined();
    },
  );

  it.each([[], [0], [1], [18], [255]].map(data => [data]))(
    "rejects invalid Lighthouse data %j without an allowlist",
    data => {
      expect(reason(layout([...protocol, ix(LIGHTHOUSE_PROGRAM_ADDRESS, data)]))).toBe(
        Errors.ErrInvalidLighthouseInstruction,
      );
    },
  );

  describe("guards naming the fee payer", () => {
    const guardNamingFeePayer = (discriminator: number) =>
      ix(LIGHTHOUSE_PROGRAM_ADDRESS, [discriminator], [FEE_PAYER, SETUP]);

    it("accepts a Phantom-shaped transaction with assertions around the protocol sequence", () => {
      const instructions = [
        guard,
        limit,
        price,
        guardNamingFeePayer(5),
        transfer,
        memo,
        guardNamingFeePayer(2),
      ];
      expect(layout(instructions)).toMatchObject({ transferIx: transfer, memoCount: 1 });
    });

    it("rejects a guard whose program is the fee payer", () => {
      expect(
        reason(resolveProtocolLayout([guard, ...protocol], {}, LIGHTHOUSE_PROGRAM_ADDRESS)),
      ).toBe(Errors.ErrFeePayerTransferringFunds);
    });

    it.each([[0], [1], [18], [255]])(
      "still rejects non-assertion Lighthouse discriminator %s naming the fee payer",
      discriminator => {
        expect(reason(layout([...protocol, guardNamingFeePayer(discriminator)]))).toBe(
          Errors.ErrInvalidLighthouseInstruction,
        );
      },
    );

    it("still rejects a non-guard instruction naming the fee payer", () => {
      expect(
        reason(
          layout([ix(SETUP, [0xaa, 1], [FEE_PAYER]), ...protocol], {
            preflightInstructionAllowlist: [
              [{ programAddress: SETUP, discriminator: new Uint8Array([0xaa]) }],
            ],
          }),
        ),
      ).toBe(Errors.ErrPreflightPostflightFeePayerNotIsolated);
    });
  });

  describe("protocol instruction fee-payer isolation", () => {
    const OTHER = "Other11111111111111111111111111111111111111";
    const transferWith = (...accounts: string[]) =>
      ix(TOKEN_PROGRAM_ADDRESS, [12, 0, 0, 0, 0, 0, 0, 0, 0, 6], accounts);
    const transferAccounts = [SETUP, OTHER, FINISH];

    it.each([
      [
        "a transfer with the fee payer as an extra signer account",
        [limit, price, transferWith(...transferAccounts, OTHER, FEE_PAYER)],
      ],
      [
        "a transfer whose authority is the fee payer",
        [limit, price, transferWith(...transferAccounts, FEE_PAYER)],
      ],
      [
        "a memo listing the fee payer",
        [...protocol, ix(MEMO_PROGRAM_ADDRESS, [0x61], [FEE_PAYER])],
      ],
      [
        "a duplicate memo listing the fee payer",
        [...protocol, memo, ix(MEMO_PROGRAM_ADDRESS, [0x61], [FEE_PAYER])],
      ],
      [
        "a compute limit listing the fee payer",
        [ix(COMPUTE_BUDGET_PROGRAM_ADDRESS, [2, 0, 0, 0, 0], [FEE_PAYER]), price, transfer],
      ],
    ])("rejects %s", (_name, instructions) => {
      expect(reason(layout(instructions))).toBe(Errors.ErrFeePayerTransferringFunds);
    });

    it("accepts a transfer with an extra account that is not the fee payer", () => {
      expect(
        reason(layout([limit, price, transferWith(...transferAccounts, OTHER, OTHER)])),
      ).toBeUndefined();
    });
  });

  it("finds protocol instructions regardless of guard placement", () => {
    const result = layout([guard, limit, guard, price, transfer, guard, memo]);
    expect(result).toMatchObject({ memoCount: 1 });
  });

  it("tolerates multiple memos and reports the count", () => {
    expect(layout([...protocol, memo, memo])).toMatchObject({ memoCount: 2 });
  });

  it.each([
    ["wrong compute budget discriminator", ix(COMPUTE_BUDGET_PROGRAM_ADDRESS, [9])],
    ["compute budget with no data", ix(COMPUTE_BUDGET_PROGRAM_ADDRESS)],
    [
      "non-TransferChecked token instruction",
      ix(TOKEN_PROGRAM_ADDRESS, [3, 0, 0, 0, 0, 0, 0, 0, 0, 6]),
    ],
    ["truncated TransferChecked", ix(TOKEN_PROGRAM_ADDRESS, [12])],
    ["unrecognized program", ix(SETUP, [1])],
  ])("rejects %s as unknown", (_name, bad) => {
    expect(reason(layout([...protocol, bad]))).toBe(Errors.ErrUnknownInstruction);
  });

  it.each([
    ["memo before transfer", [limit, price, memo, transfer]],
    ["duplicate transfer", [...protocol, transfer]],
    ["duplicate compute limit", [limit, limit, price, transfer]],
    ["price before limit", [price, limit, transfer]],
    ["transfer after memo", [...protocol, memo, transfer]],
    ["transfer without compute budget", [transfer]],
  ])("rejects %s as out of order", (_name, instructions) => {
    expect(reason(layout(instructions))).toBe(Errors.ErrProtocolInstructionOrder);
  });

  it.each([
    ["empty", []],
    ["missing transfer", [limit, price]],
    ["only guards", [guard]],
  ])("reports a missing transfer for %s", (_name, instructions) => {
    expect(reason(layout(instructions))).toBe(Errors.ErrNoTransferInstruction);
  });

  describe("allowlists", () => {
    const tuple = (programAddress: string, ...discriminator: number[]): InstructionTuple => [
      { programAddress, discriminator: new Uint8Array(discriminator) },
    ];
    const setupTuple = tuple(SETUP, 0xaa);
    const finishTuple = tuple(FINISH, 0xbb);
    const setup = (...accounts: string[]) => ix(SETUP, [0xaa, 1], accounts);
    const finish = (...accounts: string[]) => ix(FINISH, [0xbb], accounts);

    it("accepts preflight and postflight blocks together, and nothing without an allowlist", () => {
      const instructions = [setup(), ...protocol, finish()];
      const allowlists = {
        preflightInstructionAllowlist: [setupTuple],
        postflightInstructionAllowlist: [finishTuple],
      };
      expect(reason(layout(instructions, allowlists))).toBeUndefined();
      expect(reason(layout(instructions))).toBe(Errors.ErrUnknownInstruction);
    });

    it("does not match a block on the wrong side or with the wrong discriminator", () => {
      expect(
        reason(layout([...protocol, setup()], { preflightInstructionAllowlist: [setupTuple] })),
      ).toBe(Errors.ErrUnknownInstruction);
      expect(
        reason(
          layout([setup(), ...protocol], { preflightInstructionAllowlist: [tuple(SETUP, 0xff)] }),
        ),
      ).toBe(Errors.ErrUnknownInstruction);
    });

    it("matches multi-instruction tuples with guards interspersed and long discriminators", () => {
      const long = [1, 2, 3, 4, 5, 6, 7, 8];
      const both = [...tuple(SETUP, ...long), ...tuple(FINISH, 0xbb)];
      const instructions = [ix(SETUP, [...long, 9]), guard, finish(), ...protocol];
      expect(
        reason(layout(instructions, { preflightInstructionAllowlist: [both] })),
      ).toBeUndefined();
    });

    it.each([
      [
        "preflight",
        [setup(FEE_PAYER), ...protocol],
        { preflightInstructionAllowlist: [setupTuple] },
      ],
      [
        "postflight",
        [...protocol, finish(FEE_PAYER)],
        { postflightInstructionAllowlist: [finishTuple] },
      ],
      [
        "guard-interspersed",
        [ix(LIGHTHOUSE_PROGRAM_ADDRESS, [2], [FEE_PAYER]), setup(FEE_PAYER), ...protocol],
        { preflightInstructionAllowlist: [setupTuple] },
      ],
    ])("rejects a matched %s block that references the fee payer", (_name, instructions, lists) => {
      expect(reason(layout(instructions, lists))).toBe(
        Errors.ErrPreflightPostflightFeePayerNotIsolated,
      );
    });

    it("accepts a fee payer guard next to a clean allowlisted block", () => {
      expect(
        reason(
          layout([ix(LIGHTHOUSE_PROGRAM_ADDRESS, [2], [FEE_PAYER]), setup(), ...protocol], {
            preflightInstructionAllowlist: [setupTuple],
          }),
        ),
      ).toBeUndefined();
    });

    it.each([
      ["empty tuple", []],
      ["empty discriminator", tuple(SETUP)],
    ])("fails closed on an %s", (_name, bad) => {
      expect(reason(layout([setup(), ...protocol], { preflightInstructionAllowlist: [bad] }))).toBe(
        Errors.ErrUnknownInstruction,
      );
    });
  });
});
