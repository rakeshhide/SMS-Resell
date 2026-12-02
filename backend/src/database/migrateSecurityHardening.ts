import { pool } from '../config/db';

/**
 * Optional, additive security migration (does NOT modify or delete any rows).
 *
 * Adds a partial UNIQUE index so the database itself refuses a second TOPUP ledger entry
 * for the same Razorpay payment ID (defence-in-depth against double crediting).
 *
 * Safe-guard: aborts without changing anything if duplicates already exist.
 * Run manually after taking a backup:  npx tsx src/database/migrateSecurityHardening.ts
 */
export async function migrateSecurityHardening() {
  const dupes = await pool.query(`
    SELECT payment_id, COUNT(*) AS n
    FROM wallet_transactions
    WHERE type = 'TOPUP' AND payment_id IS NOT NULL
    GROUP BY payment_id
    HAVING COUNT(*) > 1
  `);

  if ((dupes.rowCount ?? 0) > 0) {
    console.error('[MIGRATION] Aborted: duplicate TOPUP credits exist. Review them first:', dupes.rows);
    return;
  }

  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_unique_topup_payment
    ON wallet_transactions (payment_id)
    WHERE type = 'TOPUP' AND payment_id IS NOT NULL
  `);
  console.log('[MIGRATION] Unique TOPUP payment index ensured.');
}

if (require.main === module) {
  migrateSecurityHardening()
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[MIGRATION] Failed:', err.message);
      process.exit(1);
    });
}
