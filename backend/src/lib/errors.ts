export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "VALIDATION_ERROR", message, details);
  }
}

export class NotFoundError extends AppError {
  constructor(resource: string) {
    super(404, "NOT_FOUND", `${resource} not found`);
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(409, "CONFLICT", message);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized") {
    super(401, "UNAUTHORIZED", message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Forbidden") {
    super(403, "FORBIDDEN", message);
  }
}

export class CapacityError extends AppError {
  constructor(message = "No admin accounts have free licenses") {
    super(503, "NO_CAPACITY", message);
  }
}

/** The system can't act in a pool's workspace (admin gone, no DWD, not an admin, suspended). */
export class PoolAccessError extends AppError {
  constructor(
    public readonly accessStatus: string,
    message: string,
  ) {
    super(409, "POOL_ACCESS", message);
  }
}

export class GoogleApiError extends AppError {
  constructor(message: string, details?: unknown) {
    super(502, "GOOGLE_API_ERROR", message, details);
  }
}
