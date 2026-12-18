export type TransactionScopeErrorCode =
  | "INVALID_OPERATION"
  | "OVERLAPPING_SCOPE"
  | "STALE_HANDLE"
  | "CLEANUP_FAILED";

/**
 * Raised when a transaction operation scope contract is violated (invalid
 * operation identifier, overlapping scope, stale handle misuse, or failed
 * marker cleanup).
 */
export class TransactionScopeError extends Error {
  readonly code: TransactionScopeErrorCode;

  constructor(
    code: TransactionScopeErrorCode,
    message: string,
    options?: { readonly cause?: unknown },
  ) {
    super(message, options);
    this.name = "TransactionScopeError";
    this.code = code;
  }
}
