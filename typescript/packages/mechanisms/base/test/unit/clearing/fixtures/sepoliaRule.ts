import type { ClearingFeeRule } from "../../../../src/clearing/types";

export const sepoliaRule: ClearingFeeRule = {
  version: 1,
  flatMicro: "0",
  ratePpm: 10_000,
  minMicro: "1000000",
  maxMicro: "10000000",
};
