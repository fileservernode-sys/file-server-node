export class AppError extends Error {
  public readonly statusCode: number;
  public readonly errorCode: string;
  public readonly code: string;
  public readonly isOperational: boolean;

  constructor(message: string, statusCode = 500, errorCode = 'INTERNAL_SERVER_ERROR', isOperational = true) {
    super(message);
    this.statusCode = statusCode;
    this.errorCode = errorCode;
    this.code = errorCode;
    this.isOperational = isOperational;
    Object.setPrototypeOf(this, new.target.prototype);
    Error.captureStackTrace(this, this.constructor);
  }
}

export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', errorCode = 'NOT_FOUND') {
    super(message, 404, errorCode);
  }
}

export class ValidationError extends AppError {
  constructor(message = 'Invalid request parameters', errorCode = 'VALIDATION_ERROR') {
    super(message, 400, errorCode);
  }
}

export class DatabaseError extends AppError {
  constructor(message = 'Database service unavailable', errorCode = 'DATABASE_ERROR') {
    super(message, 503, errorCode);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required', errorCode = 'UNAUTHORIZED') {
    super(message, 401, errorCode);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Access forbidden', errorCode = 'FORBIDDEN') {
    super(message, 403, errorCode);
  }
}

export class ConflictError extends AppError {
  constructor(message = 'Resource conflict', errorCode = 'CONFLICT') {
    super(message, 409, errorCode);
  }
}

export class ConcurrencyError extends AppError {
  constructor(message = 'Concurrent modification conflict', errorCode = 'CONCURRENCY_CONFLICT') {
    super(message, 409, errorCode);
  }
}

export class WebhookLeaseLostError extends ConcurrencyError {
  constructor(message = 'Webhook processing lease lost or superseded', errorCode = 'WEBHOOK_LEASE_LOST') {
    super(message, errorCode);
  }
}

export class StatutoryConfigurationMissingError extends AppError {
  constructor(message = 'Statutory configuration is incomplete or unapproved', errorCode = 'STATUTORY_CONFIGURATION_MISSING') {
    super(message, 422, errorCode);
  }
}

export class InvoiceIssuanceBlockedError extends AppError {
  constructor(message = 'Invoice issuance is blocked due to unfulfilled prerequisites', errorCode = 'INVOICE_ISSUANCE_BLOCKED') {
    super(message, 422, errorCode);
  }
}

export class DeploymentMigrationPendingError extends AppError {
  constructor(
    message = 'Database schema migration pending deployment (npx prisma migrate deploy required)',
    errorCode = 'MIGRATION_PENDING'
  ) {
    super(message, 503, errorCode);
  }
}

export class SecurityAuditPersistenceError extends AppError {
  constructor(
    message = 'Failed to persist critical security audit event',
    errorCode = 'SECURITY_AUDIT_PERSISTENCE_FAILED'
  ) {
    super(message, 500, errorCode);
  }
}

export class RecordingEntitlementError extends AppError {
  constructor(
    message = 'Cloud recording is not enabled for this account.',
    errorCode = 'RECORDING_NOT_ENTITLED'
  ) {
    super(message, 403, errorCode);
  }
}

export class RecordingQuotaExceededError extends AppError {
  constructor(
    message = 'Camera recording storage quota exceeded.',
    errorCode = 'RECORDING_QUOTA_EXCEEDED'
  ) {
    super(message, 403, errorCode);
  }
}

