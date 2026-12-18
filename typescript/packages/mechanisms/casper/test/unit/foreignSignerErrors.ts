// Stand-ins for the signer error classes as a second copy of src/signer.ts
// defines them, e.g. the CommonJS root bundle seen from the
// upto/facilitator bundle, or a duplicate install of @x402/casper. They share
// only the global brand symbols with the real classes, never class identity.

/** A second bundle's CasperTransactionExecutionError. */
export class ForeignExecutionError extends Error {
  readonly executionMessage: string;

  /**
   * @param executionMessage - Error message reported by the execution result.
   */
  constructor(executionMessage: string) {
    super(`transaction execution failed: ${executionMessage}`);
    this.name = "CasperTransactionExecutionError";
    this.executionMessage = executionMessage;
  }

  /** @returns The brand. */
  get [Symbol.for("@x402/casper/CasperTransactionExecutionError")](): true {
    return true;
  }
}

/** A second bundle's CasperTransactionRejectedError. */
export class ForeignRejectedError extends Error {
  /**
   * @param message - Submission failure message.
   */
  constructor(message: string) {
    super(message);
    this.name = "CasperTransactionRejectedError";
  }

  /** @returns The brand. */
  get [Symbol.for("@x402/casper/CasperTransactionRejectedError")](): true {
    return true;
  }
}
