/**
 * Bootstrap Super Admin
 * 
 * This script promotes a user to super_admin.
 * It enforces a strict limit of ONE super admin in the system.
 * 
 * Usage: 
 *   node scripts/bootstrap-admin.js [email]
 *   OR set SUPER_ADMIN_EMAIL env var
 */

require('dotenv').config();
const postgres = require('postgres');
const { getDatabaseSSLConfig } = require('./db-ssl.js');

/**
 * Promotes a user and, in the same transaction, signs them out and revokes their CLI tokens and connected
 * apps, so nothing issued before promotion gains super admin power. Mirrors revokeUserApiCredentials in
 * src/lib/security/password-reset-cleanup.ts (job trigger keys are kept). Returns false if already super admin.
 */
async function promoteToSuperAdmin(sql, userId) {
  return sql.begin(async (tx) => {
    const promoted = await tx`
      UPDATE "user" SET role = 'super_admin' WHERE id = ${userId} AND role IS DISTINCT FROM 'super_admin' RETURNING id
    `;
    if (promoted.length === 0) return false;
    await tx`DELETE FROM session WHERE user_id = ${userId}`;
    await tx`DELETE FROM oauth_access_token WHERE user_id = ${userId}`;
    await tx`DELETE FROM oauth_refresh_token WHERE user_id = ${userId}`;
    await tx`DELETE FROM oauth_consent WHERE user_id = ${userId}`;
    await tx`DELETE FROM device_authorizations WHERE approved_user_id = ${userId} AND status IN ('pending', 'approved')`;
    await tx`DELETE FROM apikey WHERE user_id = ${userId} AND job_id IS NULL`;
    return true;
  });
}

async function main() {
  // Prioritize CLI arg, fallback to env var
  const adminEmailInput = process.argv[2] || process.env.SUPER_ADMIN_EMAIL;
  const adminEmail = adminEmailInput?.trim().toLowerCase();

  if (!adminEmail) {
    console.log('ℹ️  No email provided (via CLI or SUPER_ADMIN_EMAIL). Skipping admin bootstrap.');
    return;
  }

  // Strict validation: Only allow one email
  if (adminEmail.includes(',')) {
    console.error('❌ Error: Email must be a single address, not a list.');
    process.exit(1);
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(adminEmail)) {
    console.error('❌ Error: Invalid email format.');
    process.exit(1);
  }

  if (!process.env.DATABASE_URL) {
    console.error('❌ DATABASE_URL is not set. Cannot bootstrap admin.');
    process.exit(1);
  }

  console.log(`🔐 Bootstrapping super admin for: ${adminEmail}`);

  const sql = postgres(process.env.DATABASE_URL, {
    ssl: getDatabaseSSLConfig(),
    max: 1
  });

  try {
    // 1. Check for ANY existing super admin
    const existingAdmins = await sql`
      SELECT email FROM "user" WHERE role = 'super_admin' LIMIT 1
    `;

    if (existingAdmins.length > 0) {
      const existingEmail = existingAdmins[0].email;
      
      if (existingEmail === adminEmail) {
        console.log(`✅ User ${adminEmail} is already the super admin.`);
        return;
      } else {
        console.error(`❌ Error: A super admin already exists (${existingEmail}).`);
        console.error('   System allows only ONE super admin.');
        console.error('   You must manually revoke the existing admin first.');
        process.exit(1);
      }
    }

    // 2. Check if target user exists
    const users = await sql`
      SELECT id FROM "user" WHERE LOWER(email) = ${adminEmail} LIMIT 1
    `;

    if (users.length === 0) {
      console.log(`⚠️  User ${adminEmail} not found. They must sign up first.`);
      return;
    }

    const user = users[0];

    // 3. Promote user
    if (await promoteToSuperAdmin(sql, user.id)) {
      console.log(`✅ Successfully promoted ${adminEmail} to super_admin. Existing sessions and API credentials were revoked.`);
    } else {
      console.log(`✅ User ${adminEmail} is already the super admin.`);
    }

  } catch (error) {
    console.error('❌ Error bootstrapping super admin:', error);
    process.exit(1);
  } finally {
    await sql.end();
  }
}

if (require.main === module) main();

module.exports = { promoteToSuperAdmin };
