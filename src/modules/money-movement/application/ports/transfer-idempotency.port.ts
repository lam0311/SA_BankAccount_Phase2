import type { TransferRecord } from "./unit-of-work.port";

export const TRANSFER_IDEMPOTENCY = Symbol("TRANSFER_IDEMPOTENCY");
export const ACCOUNT_NUMBER_RESOLVER = Symbol("ACCOUNT_NUMBER_RESOLVER");

export interface BeginTransferIdempotencyInput {
  readonly sourceAccountId: string;
  readonly idempotencyKey: string;
  readonly initiatedByUserId: string;
  readonly payloadHash: string;
}

export type BeginTransferIdempotencyResult =
  | { readonly status: "ACQUIRED"; readonly lockToken: string }
  | { readonly status: "REPLAY"; readonly transfer: TransferRecord }
  | { readonly status: "PAYLOAD_MISMATCH" }
  | { readonly status: "FORBIDDEN_OWNER" }
  | { readonly status: "IN_PROGRESS" }
  | { readonly status: "BYPASS" };

export interface CompleteTransferIdempotencyInput {
  readonly sourceAccountId: string;
  readonly idempotencyKey: string;
  readonly initiatedByUserId: string;
  readonly payloadHash: string;
  readonly transfer: TransferRecord;
}

export interface TransferIdempotencyPort {
  begin(
    input: BeginTransferIdempotencyInput,
  ): Promise<BeginTransferIdempotencyResult>;
  complete(input: CompleteTransferIdempotencyInput): Promise<void>;
  abort(
    sourceAccountId: string,
    idempotencyKey: string,
    lockToken: string,
  ): Promise<void>;
}

export interface AccountNumberResolverPort {
  resolveAccountId(accountNumber: string): Promise<string | null>;
}
