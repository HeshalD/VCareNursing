// Bank details collected on the document upload page.
//
// Before acceptance an applicant has no staff_profiles row, so their details live in
// staff_application_bank_details (one row per application). acceptApplication copies
// that row into staff_bank_accounts (linkApplicationBankToProfile). After acceptance
// the WhatsApp token link reads and writes the staff member's latest active
// staff_bank_accounts row directly.
//
// Rules (same as compliance documents):
//   - applicant / staff can edit until an admin marks the details verified, then the
//     public side is locked (later changes go through the staff-portal change request);
//   - an admin edit of verified details clears the verification;
//   - public responses mask the account number, because the applicant link is
//     secured by the application id only.

const db = require('../config/db');
const { ComplianceError } = require('./complianceDocs');

const TEXT_LIMITS = { account_holder_name: 255, bank_name: 100, branch_name: 100 };

const maskAccount = (num) => {
  const s = String(num || '');
  if (!s) return '';
  return `•••• ${s.slice(-4)}`;
};

const clean = (v) => (v == null ? '' : String(v).trim());

// Returns sanitized fields. `existing` lets a public edit leave the account number
// blank to keep the stored one (the page only ever shows it masked).
function validateBankFields(body, existing) {
  const out = {
    account_holder_name: clean(body.account_holder_name).replace(/\s+/g, ' '),
    bank_name: clean(body.bank_name),
    branch_name: clean(body.branch_name),
    branch_code: clean(body.branch_code),
    account_number: clean(body.account_number).replace(/[\s-]/g, ''),
  };
  if (!out.account_number && existing?.account_number) out.account_number = existing.account_number;

  if (!out.account_holder_name) throw new ComplianceError(400, 'Account holder name is required.', 'BANK_HOLDER_REQUIRED');
  if (!out.bank_name) throw new ComplianceError(400, 'Bank is required.', 'BANK_NAME_REQUIRED');
  if (!out.branch_name) throw new ComplianceError(400, 'Branch is required.', 'BANK_BRANCH_REQUIRED');
  if (!out.account_number) throw new ComplianceError(400, 'Account number is required.', 'BANK_ACCOUNT_REQUIRED');
  if (!/^\d{5,20}$/.test(out.account_number)) {
    throw new ComplianceError(400, 'Account number must be 5 to 20 digits.', 'BANK_ACCOUNT_INVALID');
  }
  if (out.branch_code && !/^\d{3}$/.test(out.branch_code)) {
    throw new ComplianceError(400, 'Branch code must be 3 digits.', 'BANK_BRANCH_CODE_INVALID');
  }
  for (const [k, max] of Object.entries(TEXT_LIMITS)) {
    if (out[k].length > max) throw new ComplianceError(400, `${k.replace(/_/g, ' ')} is too long.`);
  }
  return out;
}

// ── Reads ────────────────────────────────────────────────────────────────────

const APP_COLUMNS = `application_id, account_holder_name, bank_name, branch_name, branch_code, account_number,
  is_verified, verified_at, verified_by_name, staff_bank_account_id, updated_at`;

const STAFF_COLUMNS = `staff_bank_account_id, account_holder_name, bank_name, branch_name, branch_code, account_number,
  is_verified, verified_at, verified_by_name, created_at`;

async function readApplicationRow(client, applicationId, lock = false) {
  const r = await client.query(
    `SELECT ${APP_COLUMNS} FROM staff_application_bank_details WHERE application_id = $1${lock ? ' FOR UPDATE' : ''}`,
    [applicationId]
  );
  return r.rows[0] || null;
}

async function readStaffRow(client, staffProfileId, lock = false) {
  const r = await client.query(
    `SELECT ${STAFF_COLUMNS} FROM staff_bank_accounts
     WHERE staff_profile_id = $1 AND is_active = true
     ORDER BY created_at DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [staffProfileId]
  );
  return r.rows[0] || null;
}

// A staff account that payouts already point at is never edited in place.
async function hasPayouts(client, staffBankAccountId) {
  const r = await client.query(
    'SELECT 1 FROM staff_payments_tracking WHERE staff_bank_account_id = $1 LIMIT 1',
    [staffBankAccountId]
  );
  return r.rows.length > 0;
}

const shape = (row, { reveal, lockedReason = null }) => {
  if (!row) return { exists: false, locked: false, locked_reason: null };
  return {
    exists: true,
    account_holder_name: row.account_holder_name,
    bank_name: row.bank_name,
    branch_name: row.branch_name || '',
    branch_code: row.branch_code || '',
    account_number: reveal ? row.account_number : null,
    account_number_masked: maskAccount(row.account_number),
    is_verified: !!row.is_verified,
    verified_at: row.verified_at || null,
    verified_by_name: row.verified_by_name || null,
    staff_bank_account_id: row.staff_bank_account_id || null,
    locked: !!lockedReason,
    locked_reason: lockedReason,
  };
};

async function lockedReasonFor(client, owner, row, actor) {
  if (!row || actor.kind === 'ADMIN') return null;
  if (row.is_verified) return 'VERIFIED';
  if (owner.kind === 'staff' && await hasPayouts(client, row.staff_bank_account_id)) return 'IN_USE';
  return null;
}

async function getBank(owner, actor) {
  const row = owner.kind === 'application'
    ? await readApplicationRow(db, owner.id)
    : await readStaffRow(db, owner.id);
  const lockedReason = await lockedReasonFor(db, owner, row, actor);
  return shape(row, { reveal: actor.kind === 'ADMIN', lockedReason });
}

// ── Writes ───────────────────────────────────────────────────────────────────

async function withTransaction(fn) {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const lockedError = (reason) => (reason === 'IN_USE'
  ? new ComplianceError(409, 'These bank details are already used for payments. Please request a change from your staff portal.', 'BANK_IN_USE')
  : new ComplianceError(409, 'Your bank details have been verified. Please request any change from your staff portal.', 'BANK_LOCKED'));

// Returns { created, changed: [field names], wasVerified }.
async function saveBank(owner, body, actor) {
  return withTransaction(async (client) => {
    if (owner.kind === 'application') {
      const existing = await readApplicationRow(client, owner.id, true);
      const reason = await lockedReasonFor(client, owner, existing, actor);
      if (reason) throw lockedError(reason);
      const f = validateBankFields(body, existing);
      const changed = existing
        ? Object.keys(f).filter((k) => clean(existing[k]) !== f[k])
        : Object.keys(f).filter((k) => f[k]);
      if (existing && changed.length === 0) return { created: false, changed: [], wasVerified: !!existing.is_verified };
      await client.query(
        `INSERT INTO staff_application_bank_details
           (application_id, account_holder_name, bank_name, branch_name, branch_code, account_number,
            is_verified, verified_at, verified_by_user_id, verified_by_name, updated_by_kind, updated_at)
         VALUES ($1,$2,$3,$4,NULLIF($5,''),$6,false,NULL,NULL,NULL,$7,NOW())
         ON CONFLICT (application_id) DO UPDATE SET
           account_holder_name = EXCLUDED.account_holder_name,
           bank_name = EXCLUDED.bank_name,
           branch_name = EXCLUDED.branch_name,
           branch_code = EXCLUDED.branch_code,
           account_number = EXCLUDED.account_number,
           is_verified = false, verified_at = NULL, verified_by_user_id = NULL, verified_by_name = NULL,
           updated_by_kind = EXCLUDED.updated_by_kind, updated_at = NOW()`,
        [owner.id, f.account_holder_name, f.bank_name, f.branch_name, f.branch_code, f.account_number, actor.kind]
      );
      return { created: !existing, changed, wasVerified: !!existing?.is_verified };
    }

    // Staff (WhatsApp token link). Admins edit staff accounts from the existing bank-account screens.
    if (actor.kind === 'ADMIN') {
      throw new ComplianceError(400, 'Edit an approved staff member\'s bank accounts from the Bank Account step.', 'USE_STAFF_BANK_SCREEN');
    }
    const existing = await readStaffRow(client, owner.id, true);
    const reason = await lockedReasonFor(client, owner, existing, actor);
    if (reason) throw lockedError(reason);
    const f = validateBankFields(body, existing);
    if (!existing) {
      await client.query(
        `INSERT INTO staff_bank_accounts
           (staff_profile_id, account_holder_name, bank_name, branch_name, account_number, currency, is_verified, is_active, branch_code)
         VALUES ($1,$2,$3,$4,$5,'LKR',false,true,NULLIF($6,''))`,
        [owner.id, f.account_holder_name, f.bank_name, f.branch_name, f.account_number, f.branch_code]
      );
      return { created: true, changed: Object.keys(f).filter((k) => f[k]), wasVerified: false };
    }
    const changed = Object.keys(f).filter((k) => clean(existing[k]) !== f[k]);
    if (changed.length === 0) return { created: false, changed: [], wasVerified: false };
    await client.query(
      `UPDATE staff_bank_accounts SET account_holder_name = $2, bank_name = $3, branch_name = $4,
         account_number = $5, branch_code = NULLIF($6,''),
         is_verified = false, verified_at = NULL, verified_by_user_id = NULL, verified_by_name = NULL
       WHERE staff_bank_account_id = $1`,
      [existing.staff_bank_account_id, f.account_holder_name, f.bank_name, f.branch_name, f.account_number, f.branch_code]
    );
    return { created: false, changed, wasVerified: false };
  });
}

// Admin only. For a staff owner, staffBankAccountId picks the account (defaults to the latest active one).
async function verifyBank(owner, actor, staffBankAccountId = null) {
  if (owner.kind === 'application') {
    const r = await db.query(
      `UPDATE staff_application_bank_details
       SET is_verified = true, verified_at = NOW(), verified_by_user_id = $2, verified_by_name = $3
       WHERE application_id = $1 RETURNING account_number`,
      [owner.id, actor.userId, actor.name]
    );
    if (r.rows.length === 0) throw new ComplianceError(400, 'No bank details have been submitted yet.');
    return { account_number_masked: maskAccount(r.rows[0].account_number) };
  }
  let accountId = staffBankAccountId;
  if (!accountId) {
    const latest = await readStaffRow(db, owner.id);
    if (!latest) throw new ComplianceError(400, 'This staff member has no bank account yet.');
    accountId = latest.staff_bank_account_id;
  }
  const r = await db.query(
    `UPDATE staff_bank_accounts
     SET is_verified = true, verified_at = NOW(), verified_by_user_id = $3, verified_by_name = $4
     WHERE staff_bank_account_id = $1 AND staff_profile_id = $2 AND is_active = true
     RETURNING account_number`,
    [accountId, owner.id, actor.userId, actor.name]
  );
  if (r.rows.length === 0) throw new ComplianceError(404, 'Bank account not found.');
  return { account_number_masked: maskAccount(r.rows[0].account_number) };
}

// Called inside acceptApplication's transaction, after the staff profile exists.
// Copies the applicant's bank details onto the staff profile, unless the profile
// already has an active account with the same number (merge case), in which case
// that account is linked and inherits the verification.
async function linkApplicationBankToProfile(client, applicationId, staffProfileId) {
  const row = await readApplicationRow(client, applicationId, true);
  if (!row || row.staff_bank_account_id) return null;

  const dup = await client.query(
    `SELECT staff_bank_account_id, is_verified FROM staff_bank_accounts
     WHERE staff_profile_id = $1 AND is_active = true AND account_number = $2
     ORDER BY created_at DESC LIMIT 1`,
    [staffProfileId, row.account_number]
  );
  let accountId;
  if (dup.rows.length) {
    accountId = dup.rows[0].staff_bank_account_id;
    if (row.is_verified && !dup.rows[0].is_verified) {
      await client.query(
        `UPDATE staff_bank_accounts SET is_verified = true, verified_at = $2, verified_by_name = $3
         WHERE staff_bank_account_id = $1`,
        [accountId, row.verified_at, row.verified_by_name]
      );
    }
  } else {
    const ins = await client.query(
      `INSERT INTO staff_bank_accounts
         (staff_profile_id, account_holder_name, bank_name, branch_name, account_number, currency,
          is_verified, is_active, branch_code, verified_at, verified_by_name)
       SELECT $1, account_holder_name, bank_name, branch_name, account_number, 'LKR',
              is_verified, true, branch_code, verified_at, verified_by_name
       FROM staff_application_bank_details WHERE application_id = $2
       RETURNING staff_bank_account_id`,
      [staffProfileId, applicationId]
    );
    accountId = ins.rows[0].staff_bank_account_id;
  }
  await client.query(
    'UPDATE staff_application_bank_details SET staff_bank_account_id = $2 WHERE application_id = $1',
    [applicationId, accountId]
  );
  return accountId;
}

module.exports = {
  maskAccount,
  validateBankFields,
  getBank,
  saveBank,
  verifyBank,
  linkApplicationBankToProfile,
};
