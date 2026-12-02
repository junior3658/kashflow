import Database from 'better-sqlite3';
import { randomBytes, randomUUID, randomInt, scrypt as scryptCb, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db';
import { getFinancialRepository } from '../financial/repository';
import { sendVerificationEmail } from './email';

const scrypt = promisify(scryptCb);
const COOKIE = 'kashflow_session';
const SESSION_MS = 7 * 86400000;
const CODE_MS = 600000;
const dbPath = path.resolve(process.env.AUTH_DATABASE_PATH || 'data/kashflow-auth.sqlite');

type AuthRuntimeUser = {
  id: string;
  email: string;
  full_name: string;
  created_at: string;
  account_type: 'PERSONAL' | 'BUSINESS';
  business_name: string | null;
};

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const sql = new Database(dbPath);
sql.pragma('journal_mode = WAL');
sql.pragma('foreign_keys = ON');
sql.exec(`
CREATE TABLE IF NOT EXISTS auth_users(
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  account_type TEXT NOT NULL DEFAULT 'PERSONAL',
  business_name TEXT
);
CREATE TABLE IF NOT EXISTS verification_codes(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_codes_user ON verification_codes(user_id, created_at);
CREATE TABLE IF NOT EXISTS auth_sessions(
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON auth_sessions(expires_at);
`);
// Safe additive migration for databases created before account-type selection.
const authColumns = new Set((sql.pragma('table_info(auth_users)') as Array<{ name: string }>).map((column) => column.name));
if (!authColumns.has('account_type')) sql.exec("ALTER TABLE auth_users ADD COLUMN account_type TEXT NOT NULL DEFAULT 'PERSONAL'");
if (!authColumns.has('business_name')) sql.exec('ALTER TABLE auth_users ADD COLUMN business_name TEXT');

const emailNorm = (value: string) => value.trim().toLowerCase();
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

async function passwordHash(password: string, salt: string) {
  const derivedKey = await scrypt(password, salt, 64) as Buffer;
  return derivedKey.toString('hex');
}

function session(userId: string) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  sql.prepare('DELETE FROM auth_sessions WHERE expires_at <= ?').run(now);
  sql.prepare('INSERT INTO auth_sessions VALUES(?,?,?,?)').run(sha(token), userId, now + SESSION_MS, now);
  return token;
}

function sessionCookieOptions() {
  let configuredHttps = false;
  try {
    configuredHttps = new URL(process.env.APP_URL || 'http://localhost:3000').protocol === 'https:';
  } catch {
    // A malformed APP_URL must not disable Secure cookies in production.
  }
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' || configuredHttps,
    sameSite: 'lax' as const,
    path: '/',
  };
}

export function setSessionCookie(res: any, token: string) {
  res.cookie(COOKIE, token, { ...sessionCookieOptions(), maxAge: SESSION_MS });
}

export function clearSessionCookie(res: any) {
  // Use the same Secure/HttpOnly/SameSite/Path attributes as the issued cookie.
  res.clearCookie(COOKIE, sessionCookieOptions());
}

export function getSessionUserId(token?: string) {
  if (!token) return null;
  const record = sql.prepare(
    'SELECT user_id FROM auth_sessions WHERE token_hash = ? AND expires_at > ?'
  ).get(sha(token), Date.now()) as any;
  return record?.user_id || null;
}

export function revokeSession(token?: string) {
  if (token) sql.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(sha(token));
}

function addRuntimeUser(user: AuthRuntimeUser): void {
  const financialRepository = getFinancialRepository();
  financialRepository.provisionPersonalWallets(user.id, user.created_at);
  const isBusiness = user.account_type === 'BUSINESS';
  const candidateOrgId = isBusiness ? `org_${user.id}` : undefined;
  let activeOrgId: string | undefined;

  if (isBusiness && candidateOrgId) {
    try {
      const businessName = user.business_name?.trim() || `${user.full_name}'s business`;
      financialRepository.provisionBusinessWallet(user.id, candidateOrgId, businessName, user.created_at);
      activeOrgId = candidateOrgId;
    } catch (error) {
      // A terminally revoked/suspended/mismatched business workspace must never
      // be recreated during login. Keep personal authentication available while
      // withholding the organization context and all business-wallet projections.
      console.warn(
        '[KASHFLOW] Business workspace unavailable; continuing without organization access.',
        error instanceof Error ? error.message : 'Unknown provisioning error',
      );
    }
  }

  db.users.set(user.id, {
    id: user.id,
    email: user.email,
    fullName: user.full_name,
    role: isBusiness ? 'BUSINESS_OWNER' : 'PERSONAL_USER',
    ...(activeOrgId ? { currentOrgId: activeOrgId } : {}),
    createdAt: user.created_at,
  });

  for (const currency of ['USD', 'EUR', 'CDF'] as const) {
    const id = `wlt_${user.id}_${currency.toLowerCase()}`;
    if (!db.wallets.has(id)) {
      db.wallets.set(id, {
        id, ownerId: user.id, type: 'PERSONAL', currency,
        name: `Primary ${currency} Wallet`,
        internalAccountingBalance: 0, externalProviderBalance: 0,
        externalProviderBalanceStatus: 'NOT_SYNCED', pendingDebits: 0,
        pendingCredits: 0, status: 'ACTIVE',
        createdAt: user.created_at, updatedAt: user.created_at,
      });
    }
  }

  if (activeOrgId) {
    if (!db.organizations.has(activeOrgId)) {
      db.organizations.set(activeOrgId, {
        id: activeOrgId,
        name: user.business_name || `${user.full_name}'s business`,
        ownerUserId: user.id,
        currency: 'USD',
        status: 'ACTIVE',
        createdAt: user.created_at,
      });
    }
    const membershipId = `mem_${user.id}`;
    if (!db.memberships.has(membershipId)) {
      db.memberships.set(membershipId, { id: membershipId, orgId: activeOrgId, userId: user.id, role: 'OWNER', permissions: ['ALL'] });
    }
    const businessWalletId = `wlt_${activeOrgId}_usd`;
    if (!db.wallets.has(businessWalletId)) {
      db.wallets.set(businessWalletId, {
        id: businessWalletId, ownerId: activeOrgId, type: 'BUSINESS', currency: 'USD',
        name: `${user.business_name || 'Business'} Treasury`,
        internalAccountingBalance: 0, externalProviderBalance: 0,
        externalProviderBalanceStatus: 'NOT_SYNCED', pendingDebits: 0,
        pendingCredits: 0, status: 'ACTIVE',
        createdAt: user.created_at, updatedAt: user.created_at,
      });
    }
  }
}

for (const user of sql.prepare(
  'SELECT id, email, full_name, created_at, account_type, business_name FROM auth_users WHERE verified_at IS NOT NULL'
).all() as AuthRuntimeUser[]) {
  addRuntimeUser(user);
}

async function sendCode(user: any) {
  const code = String(randomInt(0, 1000000)).padStart(6, '0');
  const id = randomBytes(16).toString('hex');
  const codeHash = await passwordHash(code, id);

  // BEGIN IMMEDIATE serializes concurrent resend attempts across processes. The
  // installed better-sqlite3 typings do not expose Transaction.immediate(), so use
  // the equivalent SQL transaction mode explicitly and keep rollback deterministic.
  sql.exec('BEGIN IMMEDIATE');
  try {
    const now = Date.now();
    const last = sql.prepare(
      'SELECT created_at FROM verification_codes WHERE user_id = ? ORDER BY created_at DESC LIMIT 1'
    ).get(user.id) as any;

    if (last && now - last.created_at < 60000) {
      throw new Error('Please wait before requesting another verification email.');
    }

    // Only the newest issued code remains usable.
    sql.prepare(
      'UPDATE verification_codes SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL'
    ).run(now, user.id);
    sql.prepare(
      'INSERT INTO verification_codes(id, user_id, code_hash, expires_at, created_at) VALUES(?,?,?,?,?)'
    ).run(id, user.id, codeHash, now + CODE_MS, now);
    sql.exec('COMMIT');
  } catch (error) {
    sql.exec('ROLLBACK');
    throw error;
  }

  try {
    await sendVerificationEmail({
      to: user.email,
      fullName: user.full_name,
      code,
      expiresInMinutes: 10,
    });
  } catch (error) {
    // A code that was not delivered must not remain valid or block a retry.
    sql.prepare(
      'DELETE FROM verification_codes WHERE id = ? AND consumed_at IS NULL'
    ).run(id);
    throw error;
  }
}

export async function registerAccount(value: { fullName: string; email: string; password: string; accountType?: 'PERSONAL' | 'BUSINESS'; businessName?: string }) {
  if (!value || typeof value !== 'object' ||
      typeof value.fullName !== 'string' || typeof value.email !== 'string' ||
      typeof value.password !== 'string') {
    throw new Error('Full name, email and password are required.');
  }
  if (value.accountType !== undefined &&
      value.accountType !== 'PERSONAL' && value.accountType !== 'BUSINESS') {
    throw new Error('Choose a personal or business account.');
  }

  const name = value.fullName.trim();
  const email = emailNorm(value.email);
  const accountType = value.accountType ?? 'PERSONAL';
  const businessName = typeof value.businessName === 'string' ? value.businessName.trim() : '';

  if (accountType === 'BUSINESS' && (businessName.length < 2 || businessName.length > 120)) throw new Error('Enter a valid business name.');
  if (name.length < 2 || name.length > 100) throw new Error('Enter a valid full name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new Error('Enter a valid email address.');
  }
  if (value.password.length < 10 || value.password.length > 128) {
    throw new Error('Password must contain 10 to 128 characters.');
  }
  // Do not disclose whether an address already has an account. The route returns
  // the same accepted response for a new address and an existing one.
  if (sql.prepare('SELECT 1 FROM auth_users WHERE email = ?').get(email)) return;

  const id = 'usr_' + randomUUID();
  const salt = randomBytes(16).toString('hex');
  const createdAt = new Date().toISOString();
  const hash = await passwordHash(value.password, salt);

  try {
    sql.prepare(
      'INSERT INTO auth_users(id, email, full_name, password_hash, password_salt, created_at, account_type, business_name) VALUES(?,?,?,?,?,?,?,?)'
    ).run(id, email, name, hash, salt, createdAt, accountType, accountType === 'BUSINESS' ? businessName : null);
  } catch (error: any) {
    if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE' &&
        sql.prepare('SELECT 1 FROM auth_users WHERE email = ?').get(email)) {
      // A concurrent registration won the unique-email race. Keep the response
      // indistinguishable from the normal accepted path.
      return;
    }
    throw error;
  }

  try {
    await sendCode({ id, email, full_name: name });
  } catch (error) {
    sql.prepare('DELETE FROM auth_users WHERE id = ?').run(id);
    throw error;
  }
}

export async function verifyEmail(emailInput: string, code: string) {
  const email = emailNorm(emailInput);
  if (!/^\d{6}$/.test(code)) throw new Error('Invalid or expired verification code.');

  const user = sql.prepare(
    'SELECT id, email, full_name, created_at, verified_at, account_type, business_name FROM auth_users WHERE email = ?'
  ).get(email) as any;

  if (!user || user.verified_at) throw new Error('Invalid or expired verification code.');

  const verification = sql.prepare(
    'SELECT id, code_hash, expires_at, attempts FROM verification_codes WHERE user_id = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1'
  ).get(user.id) as any;

  if (!verification || verification.expires_at <= Date.now() || verification.attempts >= 5) {
    throw new Error('Invalid or expired verification code.');
  }

  const actual = Buffer.from(await passwordHash(code, verification.id), 'hex');
  const expected = Buffer.from(verification.code_hash, 'hex');

  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    // Conditional SQL update makes the five-attempt limit safe under concurrent requests.
    sql.prepare(`
      UPDATE verification_codes
      SET attempts = attempts + 1
      WHERE id = ? AND user_id = ? AND consumed_at IS NULL
        AND expires_at > ? AND attempts < 5
    `).run(verification.id, user.id, Date.now());
    throw new Error('Invalid or expired verification code.');
  }

  // Consume the code and verify the account in one SQLite transaction. Two concurrent
  // requests may both finish scrypt, but only one can change consumed_at from NULL.
  const consumeAndVerify = sql.transaction(() => {
    const consumed = sql.prepare(`
      UPDATE verification_codes
      SET consumed_at = ?
      WHERE id = ? AND user_id = ? AND consumed_at IS NULL
        AND expires_at > ? AND attempts < 5
    `).run(Date.now(), verification.id, user.id, Date.now());

    if (consumed.changes !== 1) return false;

    const verified = sql.prepare(
      'UPDATE auth_users SET verified_at = ? WHERE id = ? AND verified_at IS NULL'
    ).run(new Date().toISOString(), user.id);

    if (verified.changes !== 1) {
      throw new Error('Invalid or expired verification code.');
    }
    return true;
  });

  if (!consumeAndVerify()) throw new Error('Invalid or expired verification code.');

  addRuntimeUser(user);
  return session(user.id);
}

export async function resendVerification(emailInput: string) {
  const user = sql.prepare(
    'SELECT id, email, full_name, verified_at FROM auth_users WHERE email = ?'
  ).get(emailNorm(emailInput)) as any;

  if (user && !user.verified_at) {
    try {
      await sendCode(user);
    } catch (error) {
      // Keep the resend endpoint indistinguishable for unknown addresses and
      // requests inside the cooldown window.
      if (error instanceof Error && error.message === 'Please wait before requesting another verification email.') {
        return;
      }
      throw error;
    }
  }
}

export async function loginAccount(emailInput: string, password: string) {
  if (typeof password !== 'string' || password.length < 1 || password.length > 128) {
    throw new Error('Email or password is incorrect.');
  }

  const user = sql.prepare(
    'SELECT id, email, full_name, created_at, account_type, business_name, password_hash, password_salt, verified_at FROM auth_users WHERE email = ?'
  ).get(emailNorm(emailInput)) as (AuthRuntimeUser & {
    password_hash: string;
    password_salt: string;
    verified_at: string | null;
  }) | undefined;

  if (!user) {
    await passwordHash(password, randomBytes(16).toString('hex'));
    throw new Error('Email or password is incorrect.');
  }

  const actual = Buffer.from(await passwordHash(password, user.password_salt), 'hex');
  const expected = Buffer.from(user.password_hash, 'hex');

  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error('Email or password is incorrect.');
  }
  if (!user.verified_at) throw new Error('Verify your email before signing in.');

  // Idempotently repair runtime projections and persistent wallet provisioning on login.
  addRuntimeUser(user);
  return session(user.id);
}

export function publicUser(id: string) {
  const user = sql.prepare(
    'SELECT id, email, full_name, created_at, account_type, business_name FROM auth_users WHERE id = ? AND verified_at IS NOT NULL'
  ).get(id) as any;
  if (!user) return null;

  const organizationId = user.account_type === 'BUSINESS' ? `org_${user.id}` : undefined;
  const hasActiveOrganization = organizationId
    ? getFinancialRepository().hasActiveMembership(user.id, organizationId)
    : false;

  return {
    id: user.id,
    email: user.email,
    fullName: user.full_name,
    role: user.account_type === 'BUSINESS' ? 'BUSINESS_OWNER' : 'PERSONAL_USER',
    accountType: user.account_type || 'PERSONAL',
    ...(user.account_type === 'BUSINESS' ? { businessName: user.business_name } : {}),
    ...(hasActiveOrganization && organizationId ? { organizationId } : {}),
    createdAt: user.created_at,
  };
}

export const SESSION_COOKIE_NAME = COOKIE;