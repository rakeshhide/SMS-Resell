import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from '../config/db';

export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string;
  role: string;
  status: string;
}

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
}

export async function authenticateJWT(req: AuthRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ success: false, message: 'Authentication required. Missing or invalid Bearer token.' });
    return;
  }

  const token = authHeader.split(' ')[1];
  const jwtSecret = process.env.JWT_SECRET;

  if (!jwtSecret) {
    res.status(500).json({ success: false, message: 'Internal server security configuration error.' });
    return;
  }

  try {
    const decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] }) as { userId: string; iat?: number };

    const result = await pool.query(
      'SELECT id, email, full_name, role, status, updated_at FROM users WHERE id = $1',
      [decoded.userId]
    );

    if (result.rowCount === 0) {
      res.status(401).json({ success: false, message: 'User account not found.' });
      return;
    }

    const user = result.rows[0];

    // Session revocation: users.updated_at only changes on password reset or admin status change.
    // Any token issued before that moment is rejected, so a password reset logs out stolen sessions.
    // (10s tolerance for clock differences between the app server and the database.)
    const CLOCK_SKEW_MS = 10_000;
    if (decoded.iat && user.updated_at) {
      const changedAt = new Date(user.updated_at).getTime();
      if (changedAt > decoded.iat * 1000 + CLOCK_SKEW_MS) {
        res.status(401).json({ success: false, message: 'Session expired. Please sign in again.' });
        return;
      }
    }

    if (user.status !== 'active') {
      res.status(403).json({ success: false, message: 'Account suspended or inactive. Please contact support.' });
      return;
    }

    req.user = {
      id: user.id,
      email: user.email,
      fullName: user.full_name,
      role: user.role,
      status: user.status,
    };

    next();
  } catch (error) {
    res.status(401).json({ success: false, message: 'Invalid or expired session token.' });
  }
}
