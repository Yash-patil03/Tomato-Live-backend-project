import { NextFunction, Response } from 'express';
import { Role } from '../types/domain';
import { JwtPayload, verifyJwt } from '../utils/crypto';
import { AppError } from '../utils/errors';
import { RequestWithContext } from './requestId';

export interface AuthenticatedRequest extends RequestWithContext {
  user?: JwtPayload;
}

function extractToken(req: AuthenticatedRequest): string | null {
  const authHeader = req.header('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }
  const queryToken = req.query.token;
  if (typeof queryToken === 'string' && queryToken.trim().length > 0) {
    return queryToken.trim();
  }
  return null;
}

export function authenticate(
  req: AuthenticatedRequest,
  _res: Response,
  next: NextFunction
): void {
  const token = extractToken(req);
  if (!token) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing Bearer authorization token'));
    return;
  }
  try {
    req.user = verifyJwt(token);
    next();
  } catch {
    next(new AppError(401, 'INVALID_TOKEN', 'Invalid or expired JWT token'));
  }
}

export function requireRoles(...roles: Role[]) {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(
        new AppError(
          403,
          'FORBIDDEN',
          `Role '${req.user.role}' is not permitted to perform this action`
        )
      );
      return;
    }
    next();
  };
}
