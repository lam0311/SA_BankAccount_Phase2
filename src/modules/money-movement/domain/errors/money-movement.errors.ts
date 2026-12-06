import { AppError, ErrorDetail } from '../../../../common/domain/errors/app.error';

export class InsufficientFundsError extends AppError {
  readonly errorCode = 'INSUFFICIENT_FUNDS';
  readonly httpStatus = 409;

  constructor(message = 'Insufficient funds', details?: ErrorDetail[]) {
    super(
      message,
      details ?? [{ field: 'amount', reason: 'exceeds_available_balance' }],
    );
  }
}

export class AccountNotFoundError extends AppError {
  readonly errorCode = 'ACCOUNT_NOT_FOUND';
  readonly httpStatus = 404;

  constructor(message = 'Account not found') {
    super(message);
  }
}

export class AccountClosedError extends AppError {
  readonly errorCode = 'ACCOUNT_NOT_ACTIVE';
  readonly httpStatus = 409;

  constructor(message = 'Account is closed or not active') {
    super(message);
  }
}

export class SameSourceDestinationError extends AppError {
  readonly errorCode = 'SAME_ACCOUNT_TRANSFER';
  readonly httpStatus = 400;

  constructor(message = 'Source and destination accounts must be different') {
    super(message);
  }
}

export class IdempotencyKeyReusedError extends AppError {
  readonly errorCode = 'IDEMPOTENCY_KEY_REUSED';
  readonly httpStatus = 409;

  constructor(message = 'Idempotency key has already been used with different parameters') {
    super(message);
  }
}

export class TransferInProgressError extends AppError {
  readonly errorCode = 'TRANSFER_IN_PROGRESS';
  readonly httpStatus = 409;

  constructor(message = 'A transfer with this idempotency key is currently in progress') {
    super(message);
  }
}

export class AccountFrozenError extends AppError {
  readonly errorCode = 'ACCOUNT_FROZEN';
  readonly httpStatus = 409;

  constructor(message = 'Account is frozen') {
    super(message);
  }
}

export class DailyLimitExceededError extends AppError {
  readonly errorCode = 'DAILY_LIMIT_EXCEEDED';
  readonly httpStatus = 409;

  constructor(message = 'Daily outflow limit exceeded') {
    super(message);
  }
}

export class VelocityLimitExceededError extends AppError {
  readonly errorCode = 'VELOCITY_LIMIT_EXCEEDED';
  readonly httpStatus = 429;

  constructor(message = 'Transaction velocity limit exceeded') {
    super(message);
  }
}
