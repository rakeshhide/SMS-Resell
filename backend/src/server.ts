import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import rateLimit from 'express-rate-limit';
import { pool } from './config/db';

import authRoutes from './routes/authRoutes';
import otpRoutes from './routes/otpRoutes';
import walletRoutes from './routes/walletRoutes';
import apiKeyRoutes from './routes/apiKeyRoutes';
import adminRoutes from './routes/adminRoutes';
import notificationRoutes from './routes/notificationRoutes';
import supportRoutes from './routes/supportRoutes';

dotenv.config();

if (!process.env.JWT_SECRET) {
  console.error('[SECURITY] Critical: JWT_SECRET environment variable is not defined.');
  if (process.env.NODE_ENV === 'production') {
    process.exit(1);
  }
}

const app = express();
const PORT = process.env.PORT || 5000;

// Behind Vercel's proxy: trust exactly one hop so req.ip is the real client IP
// (required for per-client rate limiting; otherwise every user shares one bucket).
app.set('trust proxy', 1);

// Security Middleware
app.use(helmet());
app.use(cors({
  // The OTP API is a public developer API, so any origin may call it.
  // Auth is a Bearer header (never cookies), so credentialed CORS is disabled:
  // browsers will not attach cookies/credentials to cross-origin requests.
  origin: true,
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Razorpay-Signature', 'x-razorpay-signature']
}));

// Body Parser (retains raw bytes buffer for Razorpay HMAC webhook verification)
app.use(express.json({
  limit: '1mb',
  verify: (req: any, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Unrestricted high-volume throughput for OTP Developer APIs (No 15-minute / 1000 request throttling)

// Brute-force / abuse protection for account endpoints (per client IP).
// Note: on serverless the store is per-instance, so these are best-effort ceilings.
function makeLimiter(windowMinutes: number, max: number, skipSuccessfulRequests = false) {
  return rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit: max,
    skipSuccessfulRequests,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error_code: 'AUTH_THROTTLED', message: 'Too many attempts. Please try again later.' }
  });
}
app.use('/api/v1/auth/login', makeLimiter(15, 20, true));           // failed logins only
app.use('/api/v1/auth/register', makeLimiter(60, 10));
app.use('/api/v1/auth/forgot-password', makeLimiter(15, 5));
app.use('/api/v1/auth/reset-password', makeLimiter(15, 20));
app.use('/api/v1/auth/verify-reset-token', makeLimiter(15, 30));
app.use('/api/v1/auth/invite-request', makeLimiter(60, 5));
app.use('/api/v1/auth/invite-verify', makeLimiter(15, 30));
app.use('/api/v1/api-keys/:id/reveal', makeLimiter(15, 10));        // password re-check

// Health check endpoint
app.get('/health', async (req: Request, res: Response) => {
  try {
    const dbTest = await pool.query('SELECT 1 as healthy');
    res.json({
      status: 'UP',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      database: dbTest.rowCount === 1 ? 'CONNECTED' : 'DEGRADED'
    });
  } catch (err: any) {
    console.error('[HEALTH] Database check failed:', err.message);
    res.status(503).json({
      status: 'DOWN',
      database: 'UNREACHABLE'
    });
  }
});

import { BillingService } from './services/billingService';
import { Fast2smsBalanceChecker } from './services/fast2smsBalanceChecker';

// Public dynamic pricing route (including volume tiers & settings)
app.get('/api/v1/pricing', async (req: Request, res: Response) => {
  try {
    const pricing = await BillingService.getActivePricing();
    const tiers = await BillingService.getActiveTiers();
    const settings = await BillingService.getSystemSettings();
    res.json({ success: true, pricing, tiers, settings });
  } catch (err: any) {
    res.status(500).json({ success: false, message: 'Failed to retrieve pricing' });
  }
});

// Automated Vercel Cron: Fast2SMS carrier balance check (internal job, not part of the public OTP API).
// When CRON_SECRET is set in the environment, Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`
// automatically and every other caller is rejected. The email throttle can no longer be bypassed
// from here (admins can still force a check via POST /api/v1/admin/check-fast2sms-float).
app.get('/api/v1/cron/check-balance', async (req: Request, res: Response) => {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret && req.headers.authorization !== `Bearer ${cronSecret}`) {
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return;
  }
  try {
    await Fast2smsBalanceChecker.checkFloatAndAlert(pool, false);
    res.json({
      success: true,
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    console.error('[CRON] Fast2SMS balance check error:', err.message);
    res.status(500).json({ success: false, message: 'Balance check failed.' });
  }
});

// API Routes
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/otp', otpRoutes);
app.use('/api/v1/wallet', walletRoutes);
app.use('/api/v1/api-keys', apiKeyRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/support', supportRoutes);

// 404 Handler
app.use((req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    error_code: 'NOT_FOUND',
    message: `Endpoint ${req.method} ${req.path} not found.`
  });
});

// Centralized Production Error Handler
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error('[UNHANDLED_EXCEPTION]', {
    method: req.method,
    path: req.path,
    message: err.message,
    timestamp: new Date().toISOString()
  });

  // Never expose raw stack traces in responses
  res.status(err.status || 500).json({
    success: false,
    error_code: err.code || 'INTERNAL_ERROR',
    message: process.env.NODE_ENV === 'production' 
      ? 'An unexpected service error occurred. Please try again later.' 
      : err.message
  });
});

if (!process.env.VERCEL) {
  const server = app.listen(PORT, () => {
    console.log(`[SERVER] Enterprise OTP API Server running on port ${PORT}`);
    console.log(`[SERVER] Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`[SERVER] Database: Connected to Neon PostgreSQL pool`);
  });

  process.on('SIGTERM', () => {
    console.log('[SERVER] SIGTERM received. Shutting down gracefully...');
    server.close(() => {
      pool.end();
      console.log('[SERVER] HTTP server closed and database pool drained.');
      process.exit(0);
    });
  });
}

export default app;
