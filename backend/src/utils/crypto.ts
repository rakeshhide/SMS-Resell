import crypto from 'crypto';

/**
 * Generate a cryptographically secure API key
 * Format: sk_live_<32_bytes_hex>
 */
export function generateApiKey(): { rawKey: string; keyPrefix: string; keyHash: string } {
  const randomBytes = crypto.randomBytes(24).toString('hex');
  const rawKey = `sk_live_${randomBytes}`;
  const keyPrefix = rawKey.substring(0, 12);
  const keyHash = hashApiKey(rawKey);

  return { rawKey, keyPrefix, keyHash };
}

/**
 * Compute SHA-256 hash of an API key for secure storage and constant-time lookup
 */
export function hashApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

/**
 * Mask phone number for dashboard and privacy compliance
 * Example: "9876543210" -> "98******10"
 */
export function maskPhoneNumber(phone: string): string {
  if (!phone || phone.length < 6) return '******';
  const start = phone.slice(0, 2);
  const end = phone.slice(-2);
  return `${start}${'*'.repeat(Math.max(phone.length - 4, 4))}${end}`;
}

/**
 * Generate SHA-256 hash of phone number for anti-abuse & rate limiting without storing raw data
 */
export function hashPhoneNumber(phone: string): string {
  return crypto.createHash('sha256').update(phone).digest('hex');
}

/**
 * Verify Razorpay payment signature
 */
export function verifyRazorpaySignature(
  orderId: string,
  paymentId: string,
  signature: string,
  secret: string
): boolean {
  try {
    const text = `${orderId}|${paymentId}`;
    const generated = crypto.createHmac('sha256', secret).update(text).digest('hex');
    const genBuf = Buffer.from(generated);
    const sigBuf = Buffer.from(signature);
    if (genBuf.length !== sigBuf.length) return false;
    return crypto.timingSafeEqual(genBuf, sigBuf);
  } catch {
    return false;
  }
}

/**
 * Verify Razorpay webhook signature
 */
export function verifyWebhookSignature(
  rawBody: string | Buffer,
  signature: string,
  secret: string
): boolean {
  try {
    const generated = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
    const genBuf = Buffer.from(generated);
    const sigBuf = Buffer.from(signature);
    if (genBuf.length !== sigBuf.length) return false;
    return crypto.timingSafeEqual(genBuf, sigBuf);
  } catch {
    return false;
  }
}

/**
 * API-key encryption uses its own secret (API_KEY_ENCRYPTION_KEY) so that a leaked JWT_SECRET
 * no longer also decrypts every customer's API key.
 *  - New ciphertexts are prefixed "v2:" and use API_KEY_ENCRYPTION_KEY (when it is configured).
 *  - Older ciphertexts (no prefix) are still decrypted with JWT_SECRET for backward compatibility.
 */
const V2_PREFIX = 'v2:';

function deriveKey(secret: string): Buffer {
  return crypto.createHash('sha256').update(secret).digest();
}

function getLegacyKey(): Buffer {
  const masterSecret = process.env.JWT_SECRET;
  if (!masterSecret) {
    throw new Error('JWT_SECRET environment variable is not defined');
  }
  return deriveKey(masterSecret);
}

export function encryptApiKey(plainKey: string): string {
  const dedicatedSecret = process.env.API_KEY_ENCRYPTION_KEY;
  const key = dedicatedSecret ? deriveKey(dedicatedSecret) : getLegacyKey();
  const prefix = dedicatedSecret ? V2_PREFIX : '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

  let encrypted = cipher.update(plainKey, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');

  return `${prefix}${iv.toString('hex')}:${tag}:${encrypted}`;
}

export function decryptApiKey(encryptedData: string): string {
  let key: Buffer;
  if (encryptedData.startsWith(V2_PREFIX)) {
    const dedicatedSecret = process.env.API_KEY_ENCRYPTION_KEY;
    if (!dedicatedSecret) {
      throw new Error('API_KEY_ENCRYPTION_KEY environment variable is not defined');
    }
    key = deriveKey(dedicatedSecret);
    encryptedData = encryptedData.slice(V2_PREFIX.length);
  } else {
    key = getLegacyKey();
  }

  const [ivHex, tagHex, cipherHex] = encryptedData.split(':');
  if (!ivHex || !tagHex || !cipherHex) {
    throw new Error('Invalid encrypted API key format');
  }

  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  let decrypted = decipher.update(cipherHex, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}
