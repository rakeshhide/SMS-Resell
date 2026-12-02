import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { z } from 'zod';
import { pool } from '../config/db';
import { AuthRequest } from '../middlewares/authMiddleware';
import { EmailService } from '../services/emailService';

const registerSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters').max(100, 'Full name is too long'),
  email: z.string().email('Valid email address required').max(254),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  companyName: z.string().max(150, 'Company name is too long').optional(),
  inviteToken: z.string().max(200).optional(),
});

// Used to keep login timing identical whether or not the email exists (prevents user enumeration).
const DUMMY_BCRYPT_HASH = bcrypt.hashSync('timing-equalizer-not-a-real-password', 12);

const loginSchema = z.object({
  email: z.string().email('Valid email address required'),
  password: z.string().min(1, 'Password is required'),
});

const forgotPasswordSchema = z.object({
  email: z.string().email('Valid email address required'),
});

const resetPasswordSchema = z.object({
  token: z.string().min(10, 'Valid reset token is required'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

export class AuthController {
  public static async register(req: Request, res: Response): Promise<void> {
    try {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message || 'Validation error'
        });
        return;
      }

      const { fullName, email, password, companyName, inviteToken } = parsed.data;
      let inviteRequestId: string | null = null;

      // Check registration mode
      const regModeRes = await pool.query(
        "SELECT value FROM system_settings WHERE key = 'registration_mode' LIMIT 1"
      );
      const regMode = regModeRes.rows[0]?.value || 'open';

      if (regMode === 'closed') {
        res.status(403).json({
          success: false,
          message: 'New account registration is currently closed.',
          registrationMode: 'closed',
        });
        return;
      }

      if (regMode === 'invite_only') {
        // Require the secret invite token from the activation email, bound to this exact email,
        // approved, unclaimed and unexpired. Knowing an approved email alone is not enough.
        const approvedCheck = inviteToken
          ? await pool.query(
              `SELECT id FROM invite_requests
               WHERE invite_token = $1 AND email = $2 AND status = 'approved'
                 AND claimed_at IS NULL
                 AND (token_expires_at IS NULL OR token_expires_at > NOW())
               LIMIT 1`,
              [inviteToken.trim(), email.toLowerCase()]
            )
          : null;
        if (!approvedCheck || !approvedCheck.rowCount) {
          res.status(403).json({
            success: false,
            message: 'Registration is currently invite-only. Please use the activation link from your invitation email, or submit a request for access.',
            registrationMode: 'invite_only',
          });
          return;
        }
        inviteRequestId = approvedCheck.rows[0].id;
      }

      // Check existing email
      const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase()]);
      if (existing.rowCount && existing.rowCount > 0) {
        res.status(409).json({
          success: false,
          message: 'An account with this email address already exists.'
        });
        return;
      }

      const passwordHash = await bcrypt.hash(password, 12);

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const userRes = await client.query(`
          INSERT INTO users (full_name, email, password_hash, company_name, role, status)
          VALUES ($1, $2, $3, $4, 'user', 'active')
          RETURNING id, full_name, email, role, status, created_at
        `, [fullName, email.toLowerCase(), passwordHash, companyName || null]);

        const newUser = userRes.rows[0];

        // Fetch dynamic Starter Tier from pricing_tiers
        const starterTierRes = await client.query(
          'SELECT id, otp_price FROM pricing_tiers WHERE is_active = true ORDER BY min_topup ASC LIMIT 1'
        );
        const starterTier = starterTierRes.rows[0];
        const initialOtpRate = starterTier ? parseFloat(starterTier.otp_price) : 0.80;
        const initialTierId = starterTier ? starterTier.id : 'TIER_1';

        // Create initial wallet with dynamic active starter tier
        await client.query(`
          INSERT INTO wallets (user_id, balance, currency, otp_rate, active_tier, highest_topup)
          VALUES ($1, 0.0000, 'INR', $2, $3, 0.0000)
        `, [newUser.id, initialOtpRate, initialTierId]);

        if (inviteRequestId) {
          // Claim atomically: if two signups race with the same invite, only one succeeds.
          const claim = await client.query(`
            UPDATE invite_requests
            SET claimed_at = NOW()
            WHERE id = $1 AND claimed_at IS NULL
          `, [inviteRequestId]);
          if (!claim.rowCount) {
            throw Object.assign(new Error('Invite already claimed'), { code: 'INVITE_CLAIMED' });
          }
        } else {
          await client.query(`
            UPDATE invite_requests
            SET claimed_at = NOW()
            WHERE email = $1 AND status = 'approved' AND claimed_at IS NULL
          `, [email.toLowerCase()]);
        }

        await client.query('COMMIT');

        const jwtSecret = process.env.JWT_SECRET;
        if (!jwtSecret) {
          throw new Error('JWT_SECRET environment variable is not defined');
        }
        const token = jwt.sign(
          { userId: newUser.id, role: newUser.role },
          jwtSecret,
          { expiresIn: '7d' }
        );

        res.status(201).json({
          success: true,
          message: 'Account registered successfully.',
          token,
          user: {
            id: newUser.id,
            fullName: newUser.full_name,
            email: newUser.email,
            role: newUser.role,
            status: newUser.status,
          }
        });
      } catch (err: any) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (err: any) {
      if (err?.code === 'INVITE_CLAIMED') {
        res.status(410).json({ success: false, message: 'This invitation has already been used to create an account. Please sign in.' });
        return;
      }
      console.error('[AUTH] Register error:', err.message);
      res.status(500).json({ success: false, message: 'Failed to create account.' });
    }
  }

  public static async login(req: Request, res: Response): Promise<void> {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message || 'Validation error'
        });
        return;
      }

      const { email, password } = parsed.data;

      const userRes = await pool.query(`
        SELECT id, full_name, email, password_hash, role, status, suspend_reason
        FROM users
        WHERE email = $1
      `, [email.toLowerCase()]);

      if (userRes.rowCount === 0) {
        // Spend the same bcrypt time as a real check so response timing doesn't reveal unknown emails.
        await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
        res.status(401).json({
          success: false,
          message: 'Invalid email or password credentials.'
        });
        return;
      }

      const user = userRes.rows[0];

      // Verify password FIRST: only reveal suspension details on valid credentials
      const isValidPassword = await bcrypt.compare(password, user.password_hash);
      if (!isValidPassword) {
        res.status(401).json({
          success: false,
          message: 'Invalid email or password credentials.'
        });
        return;
      }

      // Check account suspension AFTER valid credentials verified
      if (user.status !== 'active') {
        const effectiveReason = user.suspend_reason || 'Administrative compliance review: Account suspended by administrator.';
        EmailService.sendAccountSuspendedEmail({
          userEmail: user.email,
          userName: user.full_name || 'Developer',
          reason: effectiveReason,
          triggeredByLogin: true
        }).catch((e) => console.error('[AUTH] Failed to send suspension email on login attempt:', e));

        res.status(403).json({
          success: false,
          error_code: 'ACCOUNT_SUSPENDED',
          message: `Your account has been suspended: ${effectiveReason}`,
          suspendReason: effectiveReason,
        });
        return;
      }

      const jwtSecret = process.env.JWT_SECRET;
      if (!jwtSecret) {
        throw new Error('JWT_SECRET environment variable is not defined');
      }
      const token = jwt.sign(
        { userId: user.id, role: user.role },
        jwtSecret,
        { expiresIn: '7d' }
      );

      res.json({
        success: true,
        message: 'Authentication successful.',
        token,
        user: {
          id: user.id,
          fullName: user.full_name,
          email: user.email,
          role: user.role,
          status: user.status,
        }
      });
    } catch (err: any) {
      console.error('[AUTH] Login error:', err.message);
      res.status(500).json({ success: false, message: 'Authentication failed.' });
    }
  }

  public static async getMe(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({ success: false, message: 'Unauthorized' });
        return;
      }

      const userRes = await pool.query(`
        SELECT u.id, u.full_name, u.email, u.company_name, u.role, u.status, u.created_at,
               w.balance, w.currency
        FROM users u
        LEFT JOIN wallets w ON u.id = w.user_id
        WHERE u.id = $1
      `, [req.user.id]);

      if (userRes.rowCount === 0) {
        res.status(404).json({ success: false, message: 'User not found' });
        return;
      }

      const u = userRes.rows[0];

      res.json({
        success: true,
        user: {
          id: u.id,
          fullName: u.full_name,
          email: u.email,
          companyName: u.company_name,
          role: u.role,
          status: u.status,
          createdAt: u.created_at,
          balance: parseFloat(u.balance || '0'),
          currency: u.currency || 'INR',
        }
      });
    } catch (err: any) {
      console.error('[AUTH] GetMe error:', err.message);
      res.status(500).json({ success: false, message: 'Failed to retrieve profile.' });
    }
  }

  /**
   * POST /api/v1/auth/forgot-password
   * Dispatches secure password reset link to user's registered email
   */
  public static async forgotPassword(req: Request, res: Response): Promise<void> {
    try {
      const parsed = forgotPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message || 'Valid email required'
        });
        return;
      }

      const { email } = parsed.data;
      const normalizedEmail = email.toLowerCase().trim();

      const userRes = await pool.query(
        'SELECT id, full_name, email, status FROM users WHERE email = $1',
        [normalizedEmail]
      );

      // Return consistent success message to prevent user enumeration
      if (userRes.rowCount === 0) {
        res.json({
          success: true,
          message: 'If an account exists with this email address, a password reset link has been dispatched.'
        });
        return;
      }

      const user = userRes.rows[0];

      if (user.status !== 'active') {
        // Same generic response as unknown emails (no account-state enumeration); no reset email sent.
        res.json({
          success: true,
          message: 'If an account exists with this email address, a password reset link has been dispatched.'
        });
        return;
      }

      // Generate cryptographically secure random token (32 bytes hex = 64 characters)
      const rawToken = crypto.randomBytes(32).toString('hex');
      // Store token hash using SHA-256 in DB to prevent DB leakage attacks
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // Exactly 15 minutes validity

      // Instantly invalidate ALL existing unused reset tokens for this user so only the newest link works
      await pool.query(
        'UPDATE password_reset_tokens SET used_at = NOW(), expires_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
        [user.id]
      );

      // Insert new token
      await pool.query(
        'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
        [user.id, tokenHash, expiresAt]
      );

      // Send email asynchronously via Resend
      EmailService.sendPasswordResetEmail({
        userEmail: user.email,
        userName: user.full_name || 'Valued Developer',
        resetToken: rawToken,
      }).catch((err) => console.error('[EMAIL] Failed to send password reset email:', err.message));

      res.json({
        success: true,
        message: 'If an account exists with this email address, a password reset link has been dispatched.'
      });
    } catch (err: any) {
      console.error('[AUTH] Forgot password error:', err.message);
      res.status(500).json({ success: false, message: 'Failed to process password reset request.' });
    }
  }

  /**
   * POST /api/v1/auth/reset-password
   * Validates reset token and sets new password with bcrypt
   */
  public static async resetPassword(req: Request, res: Response): Promise<void> {
    try {
      const parsed = resetPasswordSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          message: parsed.error.issues[0]?.message || 'Invalid parameters'
        });
        return;
      }

      const { token, password } = parsed.data;
      const tokenHash = crypto.createHash('sha256').update(token.trim()).digest('hex');

      const tokenRes = await pool.query(
        'SELECT id, user_id, created_at, expires_at, used_at FROM password_reset_tokens WHERE token_hash = $1',
        [tokenHash]
      );

      if (tokenRes.rowCount === 0) {
        res.status(400).json({
          success: false,
          message: 'Invalid or expired password reset link. Please request a new link.'
        });
        return;
      }

      const tokenRecord = tokenRes.rows[0];

      if (tokenRecord.used_at !== null) {
        const newerRes = await pool.query(
          'SELECT id FROM password_reset_tokens WHERE user_id = $1 AND created_at > $2 LIMIT 1',
          [tokenRecord.user_id, tokenRecord.created_at]
        );
        const isSuperseded = (newerRes.rowCount ?? 0) > 0;
        res.status(400).json({
          success: false,
          message: isSuperseded
            ? 'This password reset link was automatically expired because a newer link was requested. Please check your email for the latest link.'
            : 'This password reset link has already been used and is no longer valid. Please request a new one.'
        });
        return;
      }

      if (new Date(tokenRecord.expires_at) < new Date()) {
        res.status(400).json({
          success: false,
          message: 'This password reset link has expired (15 minutes limit). Please request a new one.'
        });
        return;
      }

      const passwordHash = await bcrypt.hash(password, 12);

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // Update user's password hash
        await client.query(
          'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
          [passwordHash, tokenRecord.user_id]
        );

        // Instantly invalidate the used reset token
        await client.query(
          'UPDATE password_reset_tokens SET used_at = NOW(), expires_at = NOW() WHERE id = $1',
          [tokenRecord.id]
        );

        // Instantly invalidate all other pending reset tokens for this user so they cannot be reused
        await client.query(
          'UPDATE password_reset_tokens SET used_at = NOW(), expires_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
          [tokenRecord.user_id]
        );

        await client.query('COMMIT');

        res.json({
          success: true,
          message: 'Your password has been successfully reset. You may now sign in with your new credentials.'
        });
      } catch (err: any) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } catch (err: any) {
      console.error('[AUTH] Reset password error:', err.message);
      res.status(500).json({ success: false, message: 'Failed to reset password.' });
    }
  }

  /**
   * GET /api/v1/auth/verify-reset-token?token=...
   * Checks whether a password reset token is active, expired, superseded, or already used
   */
  public static async verifyResetToken(req: Request, res: Response): Promise<void> {
    try {
      const rawToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
      if (!rawToken || rawToken.length < 16) {
        res.status(200).json({
          success: true,
          valid: false,
          reason: 'invalid',
          message: 'Invalid or missing password reset link. Please request a new link.'
        });
        return;
      }

      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

      const tokenRes = await pool.query(
        'SELECT id, user_id, created_at, expires_at, used_at FROM password_reset_tokens WHERE token_hash = $1',
        [tokenHash]
      );

      if (tokenRes.rowCount === 0) {
        res.status(200).json({
          success: true,
          valid: false,
          reason: 'invalid',
          message: 'This password reset link is invalid or has expired. Please request a new link.'
        });
        return;
      }

      const tokenRecord = tokenRes.rows[0];

      if (tokenRecord.used_at !== null) {
        const newerRes = await pool.query(
          'SELECT id FROM password_reset_tokens WHERE user_id = $1 AND created_at > $2 LIMIT 1',
          [tokenRecord.user_id, tokenRecord.created_at]
        );
        const isSuperseded = (newerRes.rowCount ?? 0) > 0;
        res.status(200).json({
          success: true,
          valid: false,
          reason: isSuperseded ? 'superseded' : 'used',
          message: isSuperseded
            ? 'This password reset link was automatically expired because a newer reset link was requested. Please use the newest link sent to your email.'
            : 'This password reset link has already been used and is no longer valid. Please request a new one.'
        });
        return;
      }

      if (new Date(tokenRecord.expires_at) < new Date()) {
        res.status(200).json({
          success: true,
          valid: false,
          reason: 'expired',
          message: 'This password reset link has expired (15 minutes limit). Please request a new one.'
        });
        return;
      }

      res.status(200).json({
        success: true,
        valid: true,
        message: 'Password reset link is verified and active.'
      });
    } catch (err: any) {
      console.error('[AUTH] Verify reset token error:', err.message);
      res.status(500).json({ success: false, valid: false, message: 'Failed to verify reset token.' });
    }
  }

  /**
   * Public: Submit an invite request (used when registration_mode = invite_only)
   */
  public static async submitInviteRequest(req: Request, res: Response): Promise<void> {
    try {
      const { fullName, email, company, reason } = req.body;

      if (
        typeof fullName !== 'string' || typeof email !== 'string' ||
        !fullName.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      ) {
        res.status(400).json({ success: false, message: 'Full name and valid email are required.' });
        return;
      }

      if (
        fullName.length > 100 || email.length > 254 ||
        (company !== undefined && company !== null && (typeof company !== 'string' || company.length > 150)) ||
        (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.length > 2000))
      ) {
        res.status(400).json({ success: false, message: 'One or more fields are too long or invalid.' });
        return;
      }

      // Check if already submitted (pending)
      const existing = await pool.query(
        "SELECT id, status FROM invite_requests WHERE email = $1 ORDER BY created_at DESC LIMIT 1",
        [email.toLowerCase()]
      );

      if (existing.rowCount && existing.rowCount > 0) {
        const prev = existing.rows[0];
        if (prev.status === 'pending') {
          res.status(409).json({ success: false, message: 'A request from this email is already pending review.' });
          return;
        }
        if (prev.status === 'approved') {
          res.status(409).json({ success: false, message: 'This email has already been approved. Please register your account.' });
          return;
        }
      }

      await pool.query(`
        INSERT INTO invite_requests (full_name, email, company, reason)
        VALUES ($1, $2, $3, $4)
      `, [fullName.trim(), email.toLowerCase(), company?.trim() || null, reason?.trim() || null]);

      res.status(201).json({
        success: true,
        message: 'Your request has been submitted. We will review it and reach out to you.',
      });
    } catch (err: any) {
      console.error('[AUTH] Invite request error:', err.message);
      res.status(500).json({ success: false, message: 'Failed to submit request.' });
    }
  }

  public static async verifyInviteToken(req: Request, res: Response): Promise<void> {
    try {
      const token = String(req.query.token || '').trim();
      if (!token) {
        res.status(400).json({ success: false, message: 'Invite token is required.' });
        return;
      }

      const result = await pool.query(`
        SELECT id, full_name, email, company, status, token_expires_at, claimed_at
        FROM invite_requests
        WHERE invite_token = $1
        LIMIT 1
      `, [token]);

      if (result.rowCount === 0) {
        res.status(404).json({ success: false, message: 'Invalid or unknown invitation token.' });
        return;
      }

      const invite = result.rows[0];

      if (invite.status !== 'approved') {
        res.status(403).json({ success: false, message: 'This invitation request has not been approved.' });
        return;
      }

      if (invite.claimed_at) {
        res.status(410).json({ success: false, message: 'This invitation has already been used to create an account. Please sign in.' });
        return;
      }

      if (invite.token_expires_at && new Date(invite.token_expires_at).getTime() < Date.now()) {
        res.status(410).json({ success: false, message: 'This invitation has expired. Please submit a new invite request.' });
        return;
      }

      res.json({
        success: true,
        invite: {
          fullName: invite.full_name,
          email: invite.email,
          company: invite.company,
        }
      });
    } catch (err: any) {
      res.status(500).json({ success: false, message: 'Failed to verify invitation token.' });
    }
  }
}

