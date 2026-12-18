export type TransactionCommitErrorReason =
  | "NOT_AUTHORIZED"
  | "INVALID_STATE"
  | "CONFLICT"
  | "PERSISTENCE_FAILED";

/**
 * Raised exclusively when a transaction fails during the commit phase after
 * the transaction callback has settled without an in-callback database abort.
 */
export class TransactionCommitError extends Error {
  readonly phase = "commit" as const;
  readonly reason: TransactionCommitErrorReason;
  readonly code?: string;

  constructor(
    reason: TransactionCommitErrorReason,
    message: string,
    options?: { readonly cause?: unknown; readonly code?: string },
  ) {
    super(message, options);
    this.name = "TransactionCommitError";
    this.reason = reason;
    if (options?.code !== undefined) this.code = options.code;
  }
}
