import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface ErrorResponsePayload {
  error: {
    code: string;
    message: string;
    details?: unknown;
    request_id: string;
  };
}

export function formatErrorResponse(
  code: string,
  message: string,
  requestId: string,
  details?: unknown
): ErrorResponsePayload {
  return {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      request_id: requestId,
    },
  };
}

export function notFoundHandler(req: Request, res: Response): void {
  const requestId = (req as Request & { requestId?: string }).requestId || 'unknown';
  res
    .status(404)
    .json(formatErrorResponse('NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found`, requestId));
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const requestId = (req as Request & { requestId?: string }).requestId || 'unknown';

  if (err instanceof AppError) {
    res
      .status(err.statusCode)
      .json(formatErrorResponse(err.code, err.message, requestId, err.details));
    return;
  }

  if (err instanceof ZodError) {
    const issues = err.issues.map((i) => ({
      path: i.path.join('.'),
      message: i.message,
      code: i.code,
    }));
    res
      .status(400)
      .json(formatErrorResponse('VALIDATION_ERROR', 'Invalid request payload', requestId, issues));
    return;
  }

  if (err instanceof SyntaxError && 'body' in err) {
    res
      .status(400)
      .json(formatErrorResponse('INVALID_JSON', 'Malformed JSON request body', requestId));
    return;
  }

  const message = err instanceof Error ? err.message : 'Internal server error';
  if (process.env.NODE_ENV !== 'test') {
    console.error('[UnhandledError]', requestId, err);
  }
  res
    .status(500)
    .json(formatErrorResponse('INTERNAL_ERROR', message, requestId));
}
