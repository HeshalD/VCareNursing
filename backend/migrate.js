const db = require('./config/db');
const bcrypt = require('bcrypt');

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// One-time TEXT[] -> JSONB conversion for a table's secondary_phone_numbers
// column. Postgres's ALTER COLUMN TYPE ... USING clause can't contain a
// subquery (rules out unnest()-based per-element rebuilding), so legacy rows
// are cast straight to a JSON array of plain strings via to_jsonb() instead of
// being rewritten as {number, name} objects here. The application layer
// (PhoneNumbersField, formatMobileNumbers, toE164ListWithNames) already reads
// a plain string as {number: str, name: ''}, so old data keeps displaying
// correctly; every new write goes through those and stores proper objects.
// Guarded on the live column type (via information_schema) rather than a
// migrations-log table, since re-running ALTER COLUMN TYPE JSONB on an
// already-JSONB column is a harmless no-op anyway, but this skips the work.
async function migrateSecondaryPhonesToJsonb(table) {
  const colType = await db.query(
    `SELECT data_type FROM information_schema.columns WHERE table_name = $1 AND column_name = 'secondary_phone_numbers'`,
    [table]
  );
  if (colType.rows.length === 0 || colType.rows[0].data_type !== 'ARRAY') return;

  // The existing TEXT[] DEFAULT '{}' can't be auto-cast to jsonb, so it has to
  // go before the type change; SET DEFAULT below replaces it.
  await db.query(`ALTER TABLE ${table} ALTER COLUMN secondary_phone_numbers DROP DEFAULT`);
  await db.query(`
    ALTER TABLE ${table}
    ALTER COLUMN secondary_phone_numbers TYPE JSONB
    USING COALESCE(to_jsonb(secondary_phone_numbers), '[]'::jsonb)
  `);
  await db.query(`ALTER TABLE ${table} ALTER COLUMN secondary_phone_numbers SET DEFAULT '[]'::jsonb`);
}

async function migrate(retries = 5, delay = 3000) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      console.log(`Migration attempt ${attempt}/${retries}...`);
      await runMigration();
      console.log('Database migration completed successfully');
      return;
    } catch (error) {
      console.error(`Migration attempt ${attempt} failed:`, error.message);

      if (attempt === retries) {
        console.error('All migration attempts exhausted. Giving up.');
        throw error;
      }

      console.log(`Retrying in ${delay / 1000}s...`);
      await wait(delay);
    }
  }
}

async function runMigration() {
  console.log('Starting database migration...');

  // quote_parties (re-created at the end) depends on columns that steps below may alter.
  await db.query(`DROP VIEW IF EXISTS quote_parties`);

  // Keep running idempotent schema reconciliation even on existing databases.
  // This ensures older deployments receive enum updates and new columns.
  const tableCheck = await db.query(`
    SELECT EXISTS (
      SELECT FROM information_schema.tables 
      WHERE table_schema = 'public' 
      AND table_name = 'users'
    );
  `);

  if (tableCheck.rows[0].exists) {
    console.log('Database already contains users table. Running reconciliation steps...');
  }

  // =========================================================
  // ENUMS
  // =========================================================

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE user_role_enum AS ENUM (
        'CLIENT', 'STAFF', 'SUPER_ADMIN', 'ACCOUNTS', 'COORDINATOR',
        'SALES', 'STORE_MANAGER', 'NURSE', 'CARETAKER', 'NANNY',
        'NURSING_ASSISTANT', 'PHYSIOTHERAPIST', 'COUNSELLOR'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Service-team roles added alongside NURSE/CARETAKER/NANNY for existing databases
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE user_role_enum ADD VALUE IF NOT EXISTS 'NURSING_ASSISTANT';
      ALTER TYPE user_role_enum ADD VALUE IF NOT EXISTS 'PHYSIOTHERAPIST';
      ALTER TYPE user_role_enum ADD VALUE IF NOT EXISTS 'COUNSELLOR';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Generic login role for internal staff whose access comes entirely from an
  // assigned custom role (see custom_roles/custom_role_permissions) rather than
  // one of the fixed COORDINATOR/ACCOUNTS/SALES roles.
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE user_role_enum ADD VALUE IF NOT EXISTS 'CUSTOM_ROLE';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // RECRUITER was previously an internal_staff-only role with no login account;
  // it's now also a login role, so it needs a real users.role enum value.
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE user_role_enum ADD VALUE IF NOT EXISTS 'RECRUITER';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE client_type_enum AS ENUM (
        'INDIVIDUAL', 'FAMILY', 'CORPORATE_PROXY'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE gender_enum AS ENUM (
        'MALE', 'FEMALE', 'OTHER'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE gender_preference_enum AS ENUM (
        'MALE', 'FEMALE', 'ANY'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE service_model_enum AS ENUM (
        'LIVE_IN', 'SHIFT_BASED', 'VISITING'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE payment_method AS ENUM (
        'BANK_TRANSFER', 'CASH_DEPOSIT', 'CASH', 'CHEQUE', 'WALLET', 'ONLINE_GATEWAY'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      ALTER TYPE payment_method ADD VALUE IF NOT EXISTS 'BANK_TRANSFER';
      ALTER TYPE payment_method ADD VALUE IF NOT EXISTS 'CASH_DEPOSIT';
      ALTER TYPE payment_method ADD VALUE IF NOT EXISTS 'CASH';
      ALTER TYPE payment_method ADD VALUE IF NOT EXISTS 'CHEQUE';
      ALTER TYPE payment_method ADD VALUE IF NOT EXISTS 'WALLET';
      ALTER TYPE payment_method ADD VALUE IF NOT EXISTS 'ONLINE_GATEWAY';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE transaction_category AS ENUM (
        'CLIENT_PAYMENT', 'BOOKING_PAYMENT', 'WALLET_REFUND', 'STAFF_SALARY', 
        'AGENCY_FEE', 'SERVICE_INVOICE', 'REGISTRATION_FEE', 'BOOKING_SETTLEMENT'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'REGISTRATION_FEE';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Ensure STAFF_SALARY_PAID exists for payout/debit transactions
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'STAFF_SALARY_PAID';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'WALLET_TOPUP';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'WALLET_DEBIT';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Categories for manually recorded (off-platform) transactions
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'OTHER_INCOME';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'OTHER_EXPENSE';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Salary advances recorded in the main ledger (money out)
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'STAFF_ADVANCE';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Manual deductions applied to staff earnings
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'STAFF_DEDUCTION';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Manual bonuses/salary increases credited to staff earnings. CREDIT, kept
  // NEUTRAL cash-flow (like STAFF_SALARY) — only wallet payout via
  // STAFF_SALARY_PAID represents real cash leaving the company, so this is
  // deliberately left out of IN_CATEGORIES/OUT_CATEGORIES in
  // utils/transactionFlow.js, mirroring STAFF_DEDUCTION.
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'STAFF_BONUS';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Internal movement between two company bank accounts (including Petty
  // Cash) — deliberately left out of IN_CATEGORIES/OUT_CATEGORIES in
  // utils/transactionFlow.js so transfers never skew income/expense totals.
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'ACCOUNT_TRANSFER';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Office/back-office staff salaries paid outside the care-worker wallet payout flow
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'INTERNAL_STAFF_SALARY';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE transaction_type_enum AS ENUM (
        'CREDIT', 'DEBIT'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE wallet_transaction_type AS ENUM (
        'CREDIT', 'DEBIT'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE advance_status AS ENUM (
        'PENDING', 'APPROVED', 'REJECTED'
      );
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // =========================================================
  // CORE TABLES
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      user_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      mobile_number VARCHAR(20) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      last_login TIMESTAMP WITH TIME ZONE,
      email VARCHAR(255) UNIQUE,
      is_email_verified BOOLEAN DEFAULT false,
      role user_role_enum[] DEFAULT ARRAY['CLIENT'::user_role_enum]
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS categories (
      category_id SERIAL PRIMARY KEY,
      name VARCHAR(100) UNIQUE NOT NULL,
      description TEXT
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS bank_accounts (
      account_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      account_nickname VARCHAR(100) NOT NULL,
      account_number VARCHAR(50) NOT NULL UNIQUE,
      account_holder_name VARCHAR(255) NOT NULL,
      bank_name VARCHAR(100) NOT NULL,
      branch_name VARCHAR(100),
      is_active BOOLEAN DEFAULT true,
      currency VARCHAR(5) DEFAULT 'LKR',
      opening_balance NUMERIC(12, 2) NOT NULL DEFAULT 0,
      opening_balance_date DATE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      created_by UUID REFERENCES users(user_id)

    );
  `);

  // Petty cash is a bank_accounts row like any other, flagged so CASH payments
  // can be auto-routed to it and so it can't be deactivated/duplicated.
  await db.query(`
    ALTER TABLE bank_accounts
    ADD COLUMN IF NOT EXISTS is_petty_cash BOOLEAN NOT NULL DEFAULT false
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_accounts_one_petty_cash
    ON bank_accounts (is_petty_cash) WHERE is_petty_cash = true
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS client_profiles (
      client_profile_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      user_id UUID UNIQUE NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      full_name VARCHAR(100) NOT NULL,
      client_type client_type_enum DEFAULT 'INDIVIDUAL',
      is_registration_fee_paid BOOLEAN DEFAULT false,
      wallet_balance NUMERIC(12,2) DEFAULT 0.00,
      primary_address TEXT,
      gps_coordinates POINT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      gender gender_enum
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_profiles (
      staff_profile_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      user_id UUID UNIQUE NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      full_name VARCHAR(100) NOT NULL,
      designation VARCHAR(50),
      current_earnings NUMERIC(12,2) DEFAULT 0.00,
      advance_threshold_amount NUMERIC(12,2) DEFAULT 15000.00,
      verification_status VARCHAR(20) DEFAULT 'PENDING',
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      qualifications TEXT,
      document_urls TEXT[],
      home_address TEXT,
      location VARCHAR(100),
      gps_coordinates POINT,
      current_status VARCHAR(20) DEFAULT 'AVAILABLE',
      profile_picture_url TEXT,
      nic_number VARCHAR(30),
      nic_front_url TEXT,
      nic_back_url TEXT,
      gender gender_enum,
      willing_to_live_in BOOLEAN DEFAULT false,
      date_of_birth DATE,
      average_rating DECIMAL(3,2) DEFAULT 0.00,
      total_reviews INTEGER DEFAULT 0
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_applications (
      application_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      full_name VARCHAR(255) NOT NULL,
      email VARCHAR(255) NOT NULL,
      mobile_number VARCHAR(20) NOT NULL,
      applied_roles user_role_enum[] NOT NULL,
      qualifications TEXT,
      document_urls TEXT[],
      status VARCHAR(20) DEFAULT 'PENDING',
      applied_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      home_address TEXT NOT NULL,
      gps_coordinates POINT,
      location VARCHAR(100),
      rejection_reason TEXT,
      profile_picture_url TEXT,
      nic_number VARCHAR(30),
      nic_front_url TEXT,
      nic_back_url TEXT,
      gender gender_enum,
      date_of_birth DATE,
      willing_to_live_in BOOLEAN DEFAULT false,
      agreement_sent_at TIMESTAMP WITH TIME ZONE
    );
  `);

  // ALTER TABLE: track when the contractor agreement (terms & conditions) was sent to the applicant
  await db.query(`
    ALTER TABLE staff_applications
    ADD COLUMN IF NOT EXISTS agreement_sent_at TIMESTAMP WITH TIME ZONE;
  `);

  // Which language version of the agreement was sent ('en' | 'si')
  await db.query(`
    ALTER TABLE staff_applications
    ADD COLUMN IF NOT EXISTS agreement_language VARCHAR(5);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_app_otps (
      id SERIAL PRIMARY KEY,
      application_id UUID REFERENCES staff_applications(application_id) ON DELETE CASCADE,
      otp_code VARCHAR(6) NOT NULL,
      expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS service_requests (
      request_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id UUID REFERENCES client_profiles(client_profile_id),
      payer_name VARCHAR(255),
      payer_mobile VARCHAR(20),
      patient_name VARCHAR(255),
      patient_age INTEGER,
      patient_condition TEXT,
      service_type VARCHAR(50),
      location_address TEXT,
      gps_coordinates POINT,
      start_date DATE,
      status VARCHAR(20) DEFAULT 'NEW_LEAD',
      rejection_reason TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      remarks TEXT,
      relationship_to_client VARCHAR(100),
      service_model service_model_enum DEFAULT 'SHIFT_BASED',
      preferred_gender gender_preference_enum DEFAULT 'ANY',
      preferred_staff_id UUID REFERENCES staff_profiles(staff_profile_id),
      active_quote_id UUID,
      gender gender_enum
    );
  `);

  // Tracks which staff profiles have been sent to a client as candidates for a service request.
  // The UNIQUE constraint enforces "send a given staff profile only once per service request".
  await db.query(`
    CREATE TABLE IF NOT EXISTS service_request_sent_candidates (
      id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      request_id UUID NOT NULL REFERENCES service_requests(request_id) ON DELETE CASCADE,
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
      sent_by UUID REFERENCES users(user_id),
      sent_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (request_id, staff_profile_id)
    );
  `);

  // Who is emailed whenever a client submits a service request from the website
  // (services/serviceRequestEmail.js). Managed from the admin Service Requests page.
  await db.query(`
    CREATE TABLE IF NOT EXISTS service_request_notification_recipients (
      recipient_id   UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      email          VARCHAR(255) NOT NULL,
      added_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
      added_by_name  VARCHAR(255),
      created_at     TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_sr_notification_recipients_email
    ON service_request_notification_recipients (LOWER(email))
  `);

  // bookings must exist before quotations / booking_payment_tracking reference it
  await db.query(`
    CREATE TABLE IF NOT EXISTS bookings (
      booking_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id UUID NOT NULL REFERENCES client_profiles(client_profile_id),
      patient_id UUID NOT NULL,
      service_type VARCHAR(50),
      start_date DATE,
      status VARCHAR(20) DEFAULT 'ACTIVE',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      assigned_staff_id UUID REFERENCES staff_profiles(staff_profile_id),
      service_model service_model_enum DEFAULT 'SHIFT_BASED',
      preferred_gender gender_preference_enum DEFAULT 'ANY',
      request_id UUID REFERENCES service_requests(request_id),
      service_mode VARCHAR(20),
      scheduled_end_time TIMESTAMP,
      actual_end_time TIMESTAMP,
      ot_rate DECIMAL(10,2) DEFAULT 500.00,
      daily_rate DECIMAL(10,2),
      amount_quotated DECIMAL(12,2),
      amount_paid DECIMAL(12,2) DEFAULT 0.00
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS quotations (
      quote_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      estimate_number VARCHAR(20) UNIQUE,
      request_id UUID NOT NULL REFERENCES service_requests(request_id),
      registration_fee NUMERIC(12,2) DEFAULT 10000.00,
      daily_rate NUMERIC(12,2) NOT NULL,
      qty_days INTEGER DEFAULT 7 NOT NULL,
      transport_fee NUMERIC(12,2) DEFAULT 0.00,
      sub_total NUMERIC(12,2) NOT NULL,
      total_amount NUMERIC(12,2) NOT NULL,
      estimate_date DATE DEFAULT CURRENT_DATE,
      status VARCHAR(20) DEFAULT 'SENT',
      terms_conditions TEXT DEFAULT 'The initial estimated amount is non-refundable.',
      booking_id UUID REFERENCES bookings(booking_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS payment_slips (
      slip_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      quote_id UUID REFERENCES quotations(quote_id),
      slip_url TEXT NOT NULL,
      verified_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS payment_tracking (
      payment_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      quote_id UUID NOT NULL REFERENCES quotations(quote_id),
      client_id UUID NOT NULL REFERENCES client_profiles(client_profile_id),
      amount_received DECIMAL(12, 2) NOT NULL,
      payment_method VARCHAR(50),
      slip_url TEXT,
      payment_date TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      verified_at TIMESTAMP WITH TIME ZONE,
      verified_by UUID REFERENCES users(user_id),
      status VARCHAR(20) DEFAULT 'PENDING',
      notes TEXT
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_payment_tracking (
      booking_payment_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      payment_tracking_id UUID REFERENCES payment_tracking(payment_id),
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      quote_id UUID REFERENCES quotations(quote_id),
      client_id UUID NOT NULL REFERENCES client_profiles(client_profile_id),
      amount_received DECIMAL(12, 2) NOT NULL,
      payment_method VARCHAR(50),
      bank_account_id UUID REFERENCES bank_accounts(account_id),
      cheque_number VARCHAR(50),
      cheque_date DATE,
      reference_number VARCHAR(100),
      slip_url TEXT,
      payment_date TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      verified_at TIMESTAMP WITH TIME ZONE,
      verified_by UUID REFERENCES users(user_id),
      status VARCHAR(20) DEFAULT 'VERIFIED',
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS patient_profiles (
      patient_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id UUID NOT NULL REFERENCES client_profiles(client_profile_id),
      full_name VARCHAR(255) NOT NULL,
      age INTEGER NOT NULL,
      relationship_to_client VARCHAR(50),
      medical_condition TEXT,
      special_remarks TEXT,
      is_registration_fee_paid BOOLEAN DEFAULT false,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      residential_address TEXT,
      emergency_contact_name VARCHAR(100),
      emergency_contact_number VARCHAR(20),
      gender gender_enum
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS service_terminations (
      termination_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id),
      requested_by VARCHAR(20) NOT NULL,
      urgency VARCHAR(20) NOT NULL,
      requested_end_date TIMESTAMP WITH TIME ZONE NOT NULL,
      reason TEXT,
      status VARCHAR(20) DEFAULT 'PENDING',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      end_date DATE
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_staff_assignments (
      assignment_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id),
      assigned_on TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      assigned_by UUID REFERENCES users(user_id),
      daily_rate DECIMAL(12, 2) NOT NULL,
      service_start_date DATE NOT NULL,
      service_end_date DATE,
      quote_id UUID REFERENCES quotations(quote_id),
      amount_allocated DECIMAL(12, 2),
      status VARCHAR(20) DEFAULT 'ACTIVE',
      notes TEXT,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      transaction_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      payment_tracking_id UUID REFERENCES payment_tracking(payment_id),
      client_id UUID REFERENCES client_profiles(client_profile_id),
      staff_profile_id UUID REFERENCES staff_profiles(staff_profile_id),
      booking_id UUID REFERENCES bookings(booking_id),
      quote_id UUID REFERENCES quotations(quote_id),
      category transaction_category NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      payment_method VARCHAR(50),
      bank_account_id UUID REFERENCES bank_accounts(account_id),
      cheque_number VARCHAR(50),
      cheque_date DATE,
      receipt_url TEXT,
      reference_number VARCHAR(100),
      verified_by UUID REFERENCES users(user_id),
      status VARCHAR(20) DEFAULT 'COMPLETED',
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      transaction_type transaction_type_enum
    );
  `);

  // Admin-entered label for a custom manual category (e.g. "Vehicle
  // Maintenance") — the enum `category` column stays OTHER_INCOME/
  // OTHER_EXPENSE for accounting/flow purposes, this holds the display name.
  await db.query(`
    ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS custom_category_label VARCHAR(100);
  `);

  // Reusable custom categories admins add from the manual transaction form.
  await db.query(`
    CREATE TABLE IF NOT EXISTS manual_transaction_categories (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      direction VARCHAR(6) NOT NULL CHECK (direction IN ('CREDIT', 'DEBIT')),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_manual_transaction_categories_unique
    ON manual_transaction_categories (direction, lower(name));
  `);

    // =========================================================
    // STAFF PAYMENTS / BANK ACCOUNTS
    // =========================================================

    await db.query(`
      CREATE TABLE IF NOT EXISTS staff_bank_accounts (
        staff_bank_account_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
        account_holder_name VARCHAR(255) NOT NULL,
        bank_name VARCHAR(100) NOT NULL,
        branch_name VARCHAR(100),
        account_number VARCHAR(50) NOT NULL,
        currency VARCHAR(5) DEFAULT 'LKR',
        is_verified BOOLEAN DEFAULT false,
        is_active BOOLEAN DEFAULT true,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_staff_bank_accounts_staff_profile_id
      ON staff_bank_accounts(staff_profile_id);
    `);

    // 3-digit LankaClear branch code, needed by the bank's bulk CEFT salary file.
    await db.query(`ALTER TABLE staff_bank_accounts ADD COLUMN IF NOT EXISTS branch_code VARCHAR(3);`);

    await db.query(`
      CREATE TABLE IF NOT EXISTS staff_payments_tracking (
        staff_payment_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
        company_bank_account_id UUID REFERENCES bank_accounts(account_id),
        staff_bank_account_id UUID REFERENCES staff_bank_accounts(staff_bank_account_id),
        transaction_id UUID REFERENCES transactions(transaction_id),
        amount_paid NUMERIC(12,2) NOT NULL,
        payment_method VARCHAR(50),
        reference_number VARCHAR(100),
        notes TEXT,
        paid_by UUID REFERENCES users(user_id),
        paid_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        status VARCHAR(20) DEFAULT 'COMPLETED',
        salary_sheet_url TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await db.query(`
      ALTER TABLE staff_payments_tracking
      ADD COLUMN IF NOT EXISTS salary_sheet_url TEXT;
    `);

    await db.query(`
      ALTER TABLE staff_payments_tracking
      ADD COLUMN IF NOT EXISTS notification_sent_at TIMESTAMP WITH TIME ZONE;
    `);

    // Voided payouts (STAFF_PAYOUT_VOID): the row stays as the audit record with
    // status = 'VOIDED'; its STAFF_SALARY_PAID ledger row is deleted (so bank /
    // petty-cash balances and every money-out report self-correct) and its id is
    // kept here, un-FK'd, for traceability. Every payout total must exclude VOIDED.
    await db.query(`
      ALTER TABLE staff_payments_tracking
      ADD COLUMN IF NOT EXISTS voided_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS voided_by_user_id UUID REFERENCES users(user_id),
      ADD COLUMN IF NOT EXISTS voided_by_name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS void_reason TEXT,
      ADD COLUMN IF NOT EXISTS voided_transaction_id UUID;
    `);

    // Edited payouts (STAFF_PAYOUT_EDIT): amount / date / method / accounts /
    // reference / notes are changed in place, with the same "Edited" marker the
    // transactions table carries (original_amount is the figure first recorded,
    // set on the first edit only). The linked STAFF_SALARY_PAID row is edited too.
    await db.query(`
      ALTER TABLE staff_payments_tracking
      ADD COLUMN IF NOT EXISTS original_amount NUMERIC(12,2),
      ADD COLUMN IF NOT EXISTS edited_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS edited_by UUID REFERENCES users(user_id),
      ADD COLUMN IF NOT EXISTS edited_by_name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS edit_reason TEXT,
      ADD COLUMN IF NOT EXISTS edit_count INTEGER NOT NULL DEFAULT 0;
    `);

    // Work days a payout was recorded for (picked in the Record payout drawer).
    // Informational: balances stay one running total, paid oldest-first.
    await db.query(`
      ALTER TABLE staff_payments_tracking
      ADD COLUMN IF NOT EXISTS period_from DATE,
      ADD COLUMN IF NOT EXISTS period_to DATE;
    `);

    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_staff_payments_staff_profile_id
      ON staff_payments_tracking(staff_profile_id);
    `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS products (
      product_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      category_id INTEGER REFERENCES categories(category_id),
      name VARCHAR(255) NOT NULL,
      description TEXT,
      price NUMERIC(12,2) NOT NULL,
      stock_quantity INTEGER DEFAULT 0,
      image_url TEXT,
      is_available BOOLEAN DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS otp_verifications (
      otp_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
      otp_code VARCHAR(6) NOT NULL,
      expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_wallet (
      wallet_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      staff_profile_id UUID NOT NULL UNIQUE REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
      balance DECIMAL(12, 2) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_wallet_transactions (
      transaction_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
      type wallet_transaction_type NOT NULL,
      amount DECIMAL(12, 2) NOT NULL CHECK (amount > 0),
      reason VARCHAR(100) NOT NULL,
      reference_id UUID,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_advances (
      advance_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
      amount_requested DECIMAL(12, 2) NOT NULL CHECK (amount_requested > 0),
      status advance_status NOT NULL DEFAULT 'PENDING',
      requested_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      approved_at TIMESTAMP WITH TIME ZONE,
      rejected_reason VARCHAR(255)
    );
  `);

  // Staff leave requests — staff request time off, admin approves/rejects.
  // Approved leaves are purely calendar markers (no pay/wallet impact).
  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_leave_requests (
      leave_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
      start_date DATE NOT NULL,
      end_date DATE NOT NULL,
      reason TEXT,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      requested_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      reviewed_at TIMESTAMP WITH TIME ZONE,
      reviewed_by_user_id UUID REFERENCES users(user_id),
      reviewed_by_name TEXT,
      rejected_reason TEXT,
      CHECK (end_date >= start_date)
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_leave_requests_staff_status
    ON staff_leave_requests(staff_profile_id, status);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_leave_requests_status_start
    ON staff_leave_requests(status, start_date);
  `);

  // =========================================================
  // SPRINT 2 TABLES
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_swaps (
      swap_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID REFERENCES bookings(booking_id),
      old_staff_id UUID REFERENCES staff_profiles(staff_profile_id),
      new_staff_id UUID REFERENCES staff_profiles(staff_profile_id),
      swap_reason TEXT,
      swapped_at TIMESTAMP DEFAULT NOW(),
      swapped_by UUID REFERENCES users(user_id),
      arrival_time TIMESTAMP,
      billing_gap BOOLEAN DEFAULT FALSE
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS client_alerts (
      alert_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID REFERENCES bookings(booking_id),
      client_id UUID REFERENCES client_profiles(client_profile_id),
      alert_type VARCHAR(50),
      message TEXT,
      sent_at TIMESTAMP DEFAULT NOW()
    );
  `);

  // Queue of admin actions that must take effect on a future date (executed by
  // the daily enforcer in cron/scheduledActions.js). The booking stays in its
  // normal status until execution, so existing 'ACTIVE' queries keep working.
  await db.query(`
    CREATE TABLE IF NOT EXISTS scheduled_actions (
      action_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      action_type VARCHAR(30) NOT NULL,        -- TERMINATION | COMPLETION | STAFF_SWAP | STAFF_RELIEVE | ASSIGNMENT_START | SHIFT_PATTERN_CHANGE | SHIFT_REASSIGNMENT  (STAFF_SWAP / SHIFT_REASSIGNMENT with payload.new_staff_id null = scheduled with no replacement yet)
      effective_date DATE NOT NULL,
      status VARCHAR(20) DEFAULT 'SCHEDULED',   -- SCHEDULED | EXECUTED | CANCELLED | FAILED
      payload JSONB NOT NULL DEFAULT '{}',      -- action-specific args
      reason TEXT,
      termination_id UUID REFERENCES service_terminations(termination_id),
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      executed_at TIMESTAMP WITH TIME ZONE,
      error_text TEXT
    );
  `);

  // At most one open (SCHEDULED) action per booking + type + shift slot. The
  // shift_slot_id component (pulled from payload) lets SHIFT_BASED bookings have
  // one open ASSIGNMENT_START/SHIFT_REASSIGNMENT per slot running concurrently —
  // e.g. two shifts each getting a future-dated staff member in the same request.
  // Bookings whose action has no shift_slot_id (LIVE_IN/VISITING, or booking-wide
  // action types) collapse to '' and keep the original one-open-action-per-booking
  // behaviour.
  await db.query(`DROP INDEX IF EXISTS uniq_open_scheduled_action`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_open_scheduled_action
      ON scheduled_actions (booking_id, action_type, COALESCE(payload->>'shift_slot_id', ''))
      WHERE status = 'SCHEDULED'
  `);

  // LIVE_IN/SHIFT_BASED bookings can be paused (client wants a temporary break) and
  // resumed later. Full history table (not just current-state columns on bookings) so
  // a booking's pause/resume cycles over its lifetime stay queryable — bookings.status
  // flips to 'PAUSED' while a row here has resumed_at IS NULL. resume_date is a
  // target/reminder only; resuming is always a manual admin action (re-assigns staff).
  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_pauses (
      pause_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      paused_date DATE NOT NULL,
      resume_date DATE,
      reason TEXT,
      paused_by UUID REFERENCES users(user_id),
      paused_by_name VARCHAR(255),
      paused_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      resumed_date DATE,
      resumed_by UUID REFERENCES users(user_id),
      resumed_by_name VARCHAR(255),
      resumed_at TIMESTAMP WITH TIME ZONE
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_pauses_booking_id
    ON booking_pauses(booking_id);
  `);

  // At most one open (unresumed) pause per booking at a time.
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_open_booking_pause
      ON booking_pauses (booking_id)
      WHERE resumed_at IS NULL
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS password_reset_otps (
      id SERIAL PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      otp_code VARCHAR(6) NOT NULL,
      expires_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_reviews (
      review_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      staff_profile_id UUID REFERENCES staff_profiles(staff_profile_id),
      client_profile_id UUID REFERENCES client_profiles(client_profile_id),
      rating INTEGER CHECK (rating >= 1 AND rating <= 5),
      review_text TEXT,
      is_visible BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);

  // =========================================================
  // INTERNAL STAFF TABLES
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      full_name VARCHAR(255) NOT NULL,
      role VARCHAR(50) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      phone VARCHAR(20),
      base_salary DECIMAL(10,2) DEFAULT 0.00,
      joined_date DATE DEFAULT CURRENT_DATE,
      status VARCHAR(20) DEFAULT 'Active',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff_tasks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      staff_id UUID REFERENCES internal_staff(id) ON DELETE CASCADE,
      task_type VARCHAR(100) NOT NULL,
      description TEXT,
      status VARCHAR(50) DEFAULT 'Pending',
      assigned_date DATE DEFAULT CURRENT_DATE,
      completed_date DATE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff_payroll (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      staff_id UUID REFERENCES internal_staff(id) ON DELETE CASCADE,
      amount DECIMAL(10,2) NOT NULL,
      payment_month VARCHAR(20) NOT NULL,
      status VARCHAR(20) DEFAULT 'Pending',
      paid_on TIMESTAMP WITH TIME ZONE,
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // =========================================================
  // SALESPERSON CREDITING
  // Salespersons are internal_staff. The amount paid to a booking (at the time
  // staff assignment is completed) is credited once to the salesperson who
  // brought the booking in, along with a +1 to their booking count. These two
  // aggregates are PERMANENT and never move. The "current" salesperson is a
  // mutable pointer that can be switched anytime without affecting either metric.
  // booking_salesperson_assignments keeps the full audit trail.
  // =========================================================

  await db.query(`
    ALTER TABLE internal_staff
    ADD COLUMN IF NOT EXISTS total_sales_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS bookings_brought_count INTEGER NOT NULL DEFAULT 0
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_salesperson_assignments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      salesperson_id UUID NOT NULL REFERENCES internal_staff(id),
      credited_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      is_current BOOLEAN NOT NULL DEFAULT TRUE,
      is_origin BOOLEAN NOT NULL DEFAULT FALSE,
      action VARCHAR(20) NOT NULL DEFAULT 'CREDITED',
      switch_reason TEXT,
      assigned_by UUID REFERENCES users(user_id),
      assigned_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // At most one current salesperson and one origin salesperson per booking.
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_book_sales_one_current
    ON booking_salesperson_assignments(booking_id) WHERE is_current
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_book_sales_one_origin
    ON booking_salesperson_assignments(booking_id) WHERE is_origin
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_book_sales_salesperson
    ON booking_salesperson_assignments(salesperson_id)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_book_sales_booking
    ON booking_salesperson_assignments(booking_id)
  `);

  // =========================================================
  // SALESPERSON CREDITING — CLIENT REGISTRATIONS
  // Separate metric from booking crediting above: a salesperson's "sales" for
  // reporting is the count of client registrations (reg fee payments) they
  // brought in, not booking revenue. Credited once, permanently, the first time
  // a client's registration fee is confirmed PAID with a salesperson attached.
  // The "current" salesperson (who manages the client until reassigned by
  // someone with higher authority) is a mutable pointer, same is_current/
  // is_origin pattern as booking_salesperson_assignments.
  // =========================================================

  await db.query(`
    ALTER TABLE internal_staff
    ADD COLUMN IF NOT EXISTS registrations_brought_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS registrations_total_amount DECIMAL(14,2) NOT NULL DEFAULT 0
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS client_salesperson_assignments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      client_id UUID NOT NULL REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      salesperson_id UUID NOT NULL REFERENCES internal_staff(id),
      credited_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      is_current BOOLEAN NOT NULL DEFAULT TRUE,
      is_origin BOOLEAN NOT NULL DEFAULT FALSE,
      action VARCHAR(20) NOT NULL DEFAULT 'CREDITED',
      switch_reason TEXT,
      assigned_by UUID REFERENCES users(user_id),
      assigned_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_client_sales_one_current
    ON client_salesperson_assignments(client_id) WHERE is_current
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_client_sales_one_origin
    ON client_salesperson_assignments(client_id) WHERE is_origin
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_sales_salesperson
    ON client_salesperson_assignments(salesperson_id)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_sales_client
    ON client_salesperson_assignments(client_id)
  `);

  // =========================================================
  // STAFF CHANGE REQUESTS
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_change_requests (
      request_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
      request_type VARCHAR(50) NOT NULL,
      requested_changes JSONB NOT NULL,
      target_bank_account_id UUID REFERENCES staff_bank_accounts(staff_bank_account_id),
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      reviewer_user_id UUID REFERENCES users(user_id),
      reviewer_name VARCHAR(255),
      reviewed_at TIMESTAMP WITH TIME ZONE,
      review_notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_change_request_logs (
      log_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      request_id UUID NOT NULL REFERENCES staff_change_requests(request_id) ON DELETE CASCADE,
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id),
      action VARCHAR(50) NOT NULL,
      performed_by_user_id UUID REFERENCES users(user_id),
      performed_by_name VARCHAR(255) NOT NULL,
      changes_snapshot JSONB,
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // =========================================================
  // ACTIVITY LOG
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS activity_log (
      log_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      actor_user_id UUID REFERENCES users(user_id),
      actor_name VARCHAR(255) NOT NULL,
      actor_role VARCHAR(50) NOT NULL,
      action_type VARCHAR(100) NOT NULL,
      entity_type VARCHAR(50),
      entity_id UUID,
      details JSONB,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // =========================================================
  // RBAC: Per-user permission grants
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_permissions (
      user_id    UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      permission_key VARCHAR(100) NOT NULL,
      granted_by UUID REFERENCES users(user_id),
      granted_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, permission_key)
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_permissions_user
    ON staff_permissions (user_id);
  `);

  // =========================================================
  // RBAC: Custom roles — reusable, named permission sets
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS custom_roles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name VARCHAR(100) UNIQUE NOT NULL,
      description TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS custom_role_permissions (
      role_id UUID NOT NULL REFERENCES custom_roles(id) ON DELETE CASCADE,
      permission_key VARCHAR(100) NOT NULL,
      PRIMARY KEY (role_id, permission_key)
    );
  `);

  await db.query(`
    ALTER TABLE internal_staff
    ADD COLUMN IF NOT EXISTS custom_role_id UUID REFERENCES custom_roles(id) ON DELETE SET NULL;
  `);

  // =========================================================
  // Internal staff can hold more than one role (e.g. COORDINATOR + SALES).
  // internal_staff.role/custom_role_id remain as the "primary" role — used
  // for the login account's principal role and for legacy display columns —
  // while internal_staff_roles holds the full set of roles assigned to a
  // staff member. A staff member can have multiple CUSTOM_ROLE entries, one
  // per distinct custom_role_id; every other role can only appear once.
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff_roles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      staff_id UUID NOT NULL REFERENCES internal_staff(id) ON DELETE CASCADE,
      role VARCHAR(50) NOT NULL,
      custom_role_id UUID REFERENCES custom_roles(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS internal_staff_roles_unique_fixed
      ON internal_staff_roles (staff_id, role) WHERE role <> 'CUSTOM_ROLE';
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS internal_staff_roles_unique_custom
      ON internal_staff_roles (staff_id, custom_role_id) WHERE role = 'CUSTOM_ROLE';
  `);

  // Backfill: every existing staff member's single role becomes their first
  // (and only) row in internal_staff_roles.
  await db.query(`
    INSERT INTO internal_staff_roles (staff_id, role, custom_role_id)
    SELECT id, role, custom_role_id FROM internal_staff
    WHERE NOT EXISTS (
      SELECT 1 FROM internal_staff_roles isr WHERE isr.staff_id = internal_staff.id
    )
    ON CONFLICT DO NOTHING;
  `);

  // =========================================================
  // ALTER TABLE: Add payment tracking columns
  // =========================================================

  await db.query(`
    ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS bank_account_id UUID REFERENCES bank_accounts(account_id),
    ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50),
    ADD COLUMN IF NOT EXISTS cheque_number VARCHAR(50),
    ADD COLUMN IF NOT EXISTS cheque_date DATE,
    ADD COLUMN IF NOT EXISTS reference_number VARCHAR(100)
  `);

  // Bank audit verification — lets SUPER_ADMIN cross-reference each transaction
  // against the actual bank statement, independent of `verified_by` (which tracks
  // who recorded/processed the payment, not who reconciled it against the bank).
  await db.query(`
    ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS bank_verified BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS bank_verified_by UUID REFERENCES users(user_id),
    ADD COLUMN IF NOT EXISTS bank_verified_at TIMESTAMP WITH TIME ZONE
  `);

  // Bank audit verification for the Banks page "Payments" view. That view lists
  // actual client payments (receipts, plus payment records that never got a
  // receipt) rather than ledger rows, so there is no transactions row to flag.
  // One row here = that payment has been ticked off against the bank statement.
  // source_kind: RECEIPT | CPR | BPT | PT | INVPAY (see services/bankAccountPayments.js).
  await db.query(`
    CREATE TABLE IF NOT EXISTS payment_bank_verifications (
      source_kind  VARCHAR(12) NOT NULL,
      source_id    UUID NOT NULL,
      verified_by  UUID REFERENCES users(user_id),
      verified_at  TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (source_kind, source_id)
    )
  `);

  await db.query(`
    ALTER TABLE payment_tracking
    ADD COLUMN IF NOT EXISTS bank_account_id UUID REFERENCES bank_accounts(account_id),
    ADD COLUMN IF NOT EXISTS cheque_number VARCHAR(50),
    ADD COLUMN IF NOT EXISTS cheque_date DATE,
    ADD COLUMN IF NOT EXISTS reference_number VARCHAR(100)
  `);

  await db.query(`
    ALTER TABLE booking_payment_tracking
    ADD COLUMN IF NOT EXISTS payment_tracking_id UUID REFERENCES payment_tracking(payment_id),
    ADD COLUMN IF NOT EXISTS bank_account_id UUID REFERENCES bank_accounts(account_id),
    ADD COLUMN IF NOT EXISTS cheque_number VARCHAR(50),
    ADD COLUMN IF NOT EXISTS cheque_date DATE,
    ADD COLUMN IF NOT EXISTS reference_number VARCHAR(100)
  `);

  await db.query(`
    ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS payment_tracking_id UUID REFERENCES payment_tracking(payment_id)
  `);

  // Manual (off-platform) transaction support
  await db.query(`
    ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS is_manual BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(user_id),
    ADD COLUMN IF NOT EXISTS external_party VARCHAR(255),
    ADD COLUMN IF NOT EXISTS transaction_date DATE
  `);

  await db.query(`
    ALTER TABLE bookings
    ADD COLUMN IF NOT EXISTS amount_paid DECIMAL(12, 2) DEFAULT 0,
    ADD COLUMN IF NOT EXISTS amount_quotated DECIMAL(12, 2),
    ADD COLUMN IF NOT EXISTS last_payment_date TIMESTAMP WITH TIME ZONE
  `);

  await db.query(`
    ALTER TABLE bookings
    ADD COLUMN IF NOT EXISTS admin_notes TEXT
  `);

  // Time of day the assigned staff begins the service (e.g. 09:00). Optional.
  await db.query(`
    ALTER TABLE booking_staff_assignments
    ADD COLUMN IF NOT EXISTS service_start_time TIME
  `);

  // Expected hours per day/visit for this assignment (VISITING/LIVE_IN — SHIFT_BASED
  // assignments get their expected hours from booking_shift_slots.duration_hours
  // instead). Used to compare against staff_daily_attendance.hours_served in the
  // attendance UI. Optional — attendance still works without a value, just without
  // the served-vs-assigned comparison.
  await db.query(`
    ALTER TABLE booking_staff_assignments
    ADD COLUMN IF NOT EXISTS assigned_hours NUMERIC(4, 2)
  `);

  // Care profile (patient) gender captured on the lead/service request
  await db.query(`
    ALTER TABLE service_requests
    ADD COLUMN IF NOT EXISTS gender gender_enum
  `);

  // Links a service request to an existing patient_profiles row (e.g. proxy requests
  // made against a client's existing care profile). When set, booking conversion must
  // reuse this patient instead of creating a new patient_profiles row.
  await db.query(`
    ALTER TABLE service_requests
    ADD COLUMN IF NOT EXISTS patient_id UUID REFERENCES patient_profiles(patient_id)
  `);

  // =========================================================
  // MODULAR QUOTATION TABLES
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS quote_preset_items (
      preset_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      item_type VARCHAR(50) NOT NULL,
      description VARCHAR(255),
      default_quantity NUMERIC(12,2) DEFAULT 1,
      default_unit_price NUMERIC(12,2) NOT NULL,
      is_active BOOLEAN DEFAULT true,
      sort_order INTEGER DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS quote_line_items (
      line_item_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      quote_id UUID NOT NULL REFERENCES quotations(quote_id) ON DELETE CASCADE,
      item_type VARCHAR(50) NOT NULL,
      description VARCHAR(255) NOT NULL,
      quantity NUMERIC(12,2) DEFAULT 1,
      unit_price NUMERIC(12,2) NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      sort_order INTEGER DEFAULT 0,
      is_preset_item BOOLEAN DEFAULT false,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Which part of a quotation payment was allocated to a specific one-off line item
  // (custom charge, transport fee...). The money itself is still one payment_tracking
  // row, so every quote-level total is unchanged; this only records how much of each
  // custom charge has been covered so the next payment knows what is still owed.
  await db.query(`
    CREATE TABLE IF NOT EXISTS quote_line_item_payments (
      allocation_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      line_item_id UUID NOT NULL REFERENCES quote_line_items(line_item_id) ON DELETE CASCADE,
      payment_id UUID NOT NULL REFERENCES payment_tracking(payment_id) ON DELETE CASCADE,
      amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_quote_line_item_payments_line_item
    ON quote_line_item_payments(line_item_id)
  `);

  // =========================================================
  // PRODUCTS / RENTALS / WALK-IN CUSTOMERS (Phase 1)
  // Catalog of sellable/rentable items, independent of any booking.
  // Quotations can now target a client or a walk-in customer directly
  // (quote_type = 'PRODUCT') instead of only a service_request lead
  // (quote_type = 'SERVICE', the original/default behaviour).
  // =========================================================

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE product_type_enum AS ENUM ('ITEM', 'RENTAL');
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS product_type product_type_enum NOT NULL DEFAULT 'ITEM'
  `);

  // A company-provided one-off service (ambulance, doctor visit, etc.) — not
  // stocked like ITEM and not tied to a rental_units/rental_agreements
  // record like RENTAL, just billed once via the normal PRODUCT quote/invoice
  // path. Named ONE_TIME_SERVICE (not ONE_TIME) to avoid clashing with
  // rental_billing_type_enum's unrelated 'ONE_TIME' value below.
  await db.query(`
    ALTER TYPE product_type_enum ADD VALUE IF NOT EXISTS 'ONE_TIME_SERVICE';
  `);

  // Cost basis for the Profit & Loss report's COGS line (products only had a
  // sale price before — no way to know what a sold item actually cost).
  await db.query(`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS cost_price NUMERIC(12,2) NOT NULL DEFAULT 0
  `);

  // Whether the product is shown on the public catalog page (admin-controlled,
  // separate from is_available which deactivates the product entirely).
  await db.query(`
    ALTER TABLE products
    ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT true
  `);

  // Walk-in customers: people who buy/rent a product but never create a
  // login account. Kept separate from client_profiles (which requires a
  // users row with mobile/password) rather than forcing fake credentials.
  await db.query(`
    CREATE TABLE IF NOT EXISTS walk_in_customers (
      walk_in_customer_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      full_name VARCHAR(255) NOT NULL,
      mobile_number VARCHAR(20),
      address TEXT,
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Loosen quotations so a PRODUCT-type quote can target a client/walk-in
  // customer directly, with no service_request lead involved. Existing
  // SERVICE-type quotes (quote_type defaults to 'SERVICE') are unaffected —
  // request_id stays populated for those exactly as before; validity is
  // enforced in the controller, not a DB CHECK, to keep this additive.
  await db.query(`ALTER TABLE quotations ALTER COLUMN request_id DROP NOT NULL`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS quote_type VARCHAR(20) NOT NULL DEFAULT 'SERVICE'`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES client_profiles(client_profile_id)`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS walk_in_customer_id UUID REFERENCES walk_in_customers(walk_in_customer_id)`);

  // Self-reference so a companion PRODUCT quotation (built alongside a
  // SERVICE quote in ModularQuoteBuilder's Products & Rentals section — see
  // ensureProductQuoteCreated) can point back to the SERVICE quote it was
  // created with. Lets service_request_summary.jsx show that companion
  // quote's items even though it has no request_id of its own.
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS linked_quote_id UUID REFERENCES quotations(quote_id)`);

  // Optional link from a quote line item back to the catalog product it
  // was pulled from (free-text description/qty/price stay editable as before).
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES products(product_id)`);

  // Snapshot of the product's cost at the moment this line item was created —
  // mirrors unit_price already being frozen at creation time — so COGS on a
  // past sale doesn't shift if the product's cost_price is edited later.
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS cost_price_snapshot NUMERIC(12,2)`);

  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'PRODUCT_SALE';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Generic invoice record for anything that isn't a booking daily-invoice
  // or a registration-fee invoice (both of which keep their existing tables).
  // Phase 1 only ever writes category = 'PRODUCT' here; rental categories
  // are reserved for a later phase so this table doesn't need revisiting.
  await db.query(`
    CREATE TABLE IF NOT EXISTS invoices (
      invoice_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      invoice_code VARCHAR(20) UNIQUE,
      category VARCHAR(30) NOT NULL,
      client_id UUID REFERENCES client_profiles(client_profile_id),
      walk_in_customer_id UUID REFERENCES walk_in_customers(walk_in_customer_id),
      quote_id UUID REFERENCES quotations(quote_id),
      amount NUMERIC(12,2) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      due_date DATE,
      transaction_id UUID REFERENCES transactions(transaction_id),
      pdf_url TEXT,
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      paid_at TIMESTAMP WITH TIME ZONE
    );
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS invoice_code_seq START 1`);
  await db.query(`
    ALTER TABLE invoices
    ALTER COLUMN invoice_code SET DEFAULT 'INV-' || LPAD(nextval('invoice_code_seq')::text, 6, '0')
  `);

  // Defense-in-depth against invoiceController.createInvoiceFromQuote racing
  // itself (was previously a plain check-then-insert with no locking) and
  // producing two PRODUCT invoices for the same quote. Scoped to category =
  // 'PRODUCT' only — RENTAL_ONE_TIME/RENTAL_RECURRING invoices legitimately
  // share a quote_id across many invoices (one per rental agreement, then
  // one per recurring billing period). Wrapped in try/catch because a
  // database that already has duplicate PRODUCT invoices (from the bug this
  // guards against) would otherwise fail this migration and block startup —
  // those duplicates must be reconciled manually before this index can apply.
  // Since product lines are invoiced one by one (see quoteController.billProductLine) a quotation
  // can have many PRODUCT invoices, one per line (line_item_id set; idx_invoices_line_item_unique
  // already allows only one invoice per line). Only the older combined invoice, which covers every
  // non-rental line and has no line_item_id, stays limited to one per quotation.
  await db.query(`DROP INDEX IF EXISTS idx_invoices_product_quote_unique`);
  await db.query(`DROP INDEX IF EXISTS idx_invoices_one_product_invoice_per_quote`);
  try {
    await db.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_one_combined_product_invoice_per_quote
      ON invoices(quote_id) WHERE category = 'PRODUCT' AND line_item_id IS NULL AND quote_id IS NOT NULL
    `);
  } catch (err) {
    console.error(
      'Could not create idx_invoices_one_combined_product_invoice_per_quote — some quote already has more than one combined PRODUCT invoice. ' +
      'Find and reconcile them (SELECT quote_id, COUNT(*) FROM invoices WHERE category = \'PRODUCT\' AND line_item_id IS NULL GROUP BY quote_id HAVING COUNT(*) > 1), then restart to retry this index.',
      err.message
    );
  }

  // Protected system products (Transport Charges): code finds them by this key, never by name, so
  // renaming is harmless and the product can't be deleted or hidden (see productController).
  await db.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS system_key VARCHAR(30)`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_products_system_key ON products(system_key) WHERE system_key IS NOT NULL`);
  await db.query(`
    UPDATE products SET system_key = 'TRANSPORT', product_type = 'ONE_TIME_SERVICE', stock_quantity = 0, is_available = true
    WHERE product_id = (SELECT product_id FROM products WHERE name = 'Transport Charges' ORDER BY created_at LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM products WHERE system_key = 'TRANSPORT')
  `);
  // Stock taken off a product when a line is invoiced, so cancelling the invoice puts back exactly that.
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS stock_deducted INTEGER NOT NULL DEFAULT 0`);
  // One row per cancelled product invoice: the invoice is removed (with its ledger charge), this keeps who/why.
  await db.query(`
    CREATE TABLE IF NOT EXISTS invoice_cancellations (
      cancellation_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      invoice_code      VARCHAR(20),
      client_id         UUID,
      walk_in_customer_id UUID,
      booking_id        UUID,
      quote_id          UUID,
      amount            NUMERIC(12,2) NOT NULL,
      description       TEXT,
      reason            TEXT NOT NULL,
      cancelled_by      UUID,
      cancelled_by_name VARCHAR(255),
      cancelled_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_invoice_cancellations_client ON invoice_cancellations(client_id)`);

  // Lets an admin generate a standalone invoice for a single quote line item
  // (independent of ensureCombinedInvoice's all-or-nothing combined invoice,
  // and independent of payment allocation — this is a documentation action,
  // not a ledger entry) via invoiceController.generateLineItemInvoice. One
  // invoice per line item, hence the 1:1 unique index below rather than a
  // join table.
  await db.query(`
    ALTER TABLE invoices ADD COLUMN IF NOT EXISTS line_item_id UUID REFERENCES quote_line_items(line_item_id)
  `);
  try {
    await db.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_line_item_unique
      ON invoices(line_item_id) WHERE line_item_id IS NOT NULL
    `);
  } catch (err) {
    console.error(
      'Could not create idx_invoices_line_item_unique — likely existing duplicate line-item invoices. ' +
      'Find and reconcile them (SELECT line_item_id, COUNT(*) FROM invoices WHERE line_item_id IS NOT NULL GROUP BY line_item_id HAVING COUNT(*) > 1), then restart to retry this index.',
      err.message
    );
  }

  // Duplicate-invoice guards. The application already avoids these cases; the database enforces
  // them too so no code path (or manual script) can bill the same item twice.
  //  1) An accepted PRODUCT quote is already billed item-by-item (its product invoice + rental
  //     invoices), so an individual LINE_ITEM invoice for one of its items would bill it again.
  //  2) A quote has at most one generic PRODUCT invoice.
  try {
    await db.query(`
      CREATE OR REPLACE FUNCTION prevent_double_invoiced_line_item() RETURNS trigger AS $$
      BEGIN
        IF NEW.category = 'LINE_ITEM' AND NEW.line_item_id IS NOT NULL THEN
          IF EXISTS (
            SELECT 1 FROM quotations q
            WHERE q.quote_id = NEW.quote_id AND q.quote_type = 'PRODUCT' AND q.status = 'ACCEPTED'
          ) THEN
            RAISE EXCEPTION 'line_item_already_invoiced'
              USING DETAIL = 'This item is already billed by its accepted product quote.';
          END IF;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `);
    await db.query(`DROP TRIGGER IF EXISTS trg_prevent_double_invoiced_line_item ON invoices`);
    await db.query(`
      CREATE TRIGGER trg_prevent_double_invoiced_line_item
      BEFORE INSERT ON invoices
      FOR EACH ROW EXECUTE PROCEDURE prevent_double_invoiced_line_item()
    `);
  } catch (err) {
    console.error('Could not create the duplicate line-item invoice guard trigger:', err.message);
  }
  // (The one-PRODUCT-invoice-per-quotation index that used to be created here is replaced by
  // idx_invoices_one_combined_product_invoice_per_quote above.)

  // A combined Invoice document for a SERVICE quote (and its linked PRODUCT
  // quote, if any — e.g. daily-rate charges + a rental + its deposit) — one
  // invoice covering everything the client was quoted, generated the first
  // time any payment is recorded against either portion (see
  // quoteController.ensureCombinedInvoice). Distinct from the Quotation PDF
  // (sent pre-acceptance) and the Receipt PDF (sent per-payment); reuses the
  // same invoice_code_seq as the standalone `invoices` table for one
  // consistent numbering sequence.
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS invoice_code VARCHAR(20)`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS invoice_pdf_url TEXT`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS invoice_generated_at TIMESTAMP WITH TIME ZONE`);
  // The total and amount paid printed on that PDF, so it is rebuilt when they change (services/combinedInvoices.js).
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS invoice_doc_state TEXT`);
  // Tracks the last time an admin (re)sent the combined Invoice PDF to the
  // client over WhatsApp, so the client detail page can show "Sent"/"Resend".
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS invoice_whatsapp_sent_at TIMESTAMP WITH TIME ZONE`);

  // Same "resend" tracking for standalone PRODUCT/RENTAL invoices.
  await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS whatsapp_sent_at TIMESTAMP WITH TIME ZONE`);

  // Individual payments applied toward an `invoices` row — lets a product/
  // rental invoice be paid in more than one instalment (see
  // invoiceController.applyInvoicePayment). invoices.status only flips to
  // 'PAID' once SUM(invoice_payments.amount) for that invoice reaches
  // invoices.amount; invoices.transaction_id/paid_at then point at whichever
  // payment closed it out. One row here per admin-recorded payment, mirroring
  // payment_tracking's shape for the SERVICE quote side.
  await db.query(`
    CREATE TABLE IF NOT EXISTS invoice_payments (
      invoice_payment_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      invoice_id UUID NOT NULL REFERENCES invoices(invoice_id) ON DELETE CASCADE,
      transaction_id UUID REFERENCES transactions(transaction_id),
      amount NUMERIC(12,2) NOT NULL,
      payment_method VARCHAR(50),
      bank_account_id UUID REFERENCES bank_accounts(account_id),
      cheque_number VARCHAR(50),
      cheque_date DATE,
      reference_number VARCHAR(100),
      slip_url TEXT,
      notes TEXT,
      verified_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice_id ON invoice_payments(invoice_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_invoices_category ON invoices(category);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_invoices_client_id ON invoices(client_id);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_quotations_quote_type ON quotations(quote_type);
  `);

  // Lets an individual PRODUCT-quote line item that references a RENTAL
  // product carry its own proposed billing terms, so each rental item on a
  // quote can be reviewed by the client on the PDF *before* anything is
  // committed, then converted straight into its own real rental_agreement on
  // acceptance (see quoteController.acceptProductQuote / rentalController's
  // shared createRentalAgreementCore). Deliberately per-line-item, not
  // per-quotation, so a single quote can propose several rental items (each
  // with different billing terms) alongside ordinary one-off purchases.
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS rental_billing_type VARCHAR(20)`);
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS rental_start_date DATE`);
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS rental_end_date DATE`);
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS deposit_amount NUMERIC(12,2) NOT NULL DEFAULT 0`);

  // Superseded by the quote_line_items columns above — this feature never
  // shipped with the quote-level columns in use, so it's safe to drop them
  // outright rather than leave dead/confusing duplicates around.
  await db.query(`ALTER TABLE quotations DROP COLUMN IF EXISTS rental_billing_type`);
  await db.query(`ALTER TABLE quotations DROP COLUMN IF EXISTS rental_start_date`);
  await db.query(`ALTER TABLE quotations DROP COLUMN IF EXISTS rental_end_date`);
  await db.query(`ALTER TABLE quotations DROP COLUMN IF EXISTS deposit_amount`);

  // =========================================================
  // RENTALS / DEPOSITS (Phase 2)
  // A RENTAL-type product (see product_type_enum above) is backed by one or
  // more physical rental_units. Renting one out creates a rental_agreement,
  // which bills either as a single ONE_TIME invoice for a fixed period, or
  // as a RECURRING invoice generated monthly by cron/rentalInvoicing.js.
  // Both invoice kinds land in the existing generic `invoices` table.
  // =========================================================

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE rental_unit_status_enum AS ENUM ('AVAILABLE', 'RENTED', 'MAINTENANCE');
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE rental_billing_type_enum AS ENUM ('ONE_TIME', 'RECURRING');
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE rental_agreement_status_enum AS ENUM ('ACTIVE', 'COMPLETED', 'CANCELLED');
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE deposit_status_enum AS ENUM ('HELD', 'REFUNDED', 'FORFEITED');
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // Partial settlement: some of the deposit refunded to the client, the rest
  // forfeited (kept) as a charge (e.g. repair/transport fee). See
  // rentalController.refundDeposit / forfeitDeposit.
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE deposit_status_enum ADD VALUE IF NOT EXISTS 'PARTIALLY_REFUNDED';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'RENTAL_PAYMENT';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'DEPOSIT_REFUND';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // One row per physical rentable unit (e.g. a specific wheelchair). Deliberately
  // separate from products.stock_quantity, which is a flat display-only counter
  // used for ITEM products and doesn't track individual units or availability.
  await db.query(`
    CREATE TABLE IF NOT EXISTS rental_units (
      unit_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      product_id UUID NOT NULL REFERENCES products(product_id) ON DELETE CASCADE,
      unit_code VARCHAR(50),
      status rental_unit_status_enum NOT NULL DEFAULT 'AVAILABLE',
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_rental_units_product_id ON rental_units(product_id);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_rental_units_status ON rental_units(status);
  `);

  // Optional specific physical unit chosen for a RENTAL line item at quote
  // time (e.g. "BED-002" rather than just "Medical Bed"). Nullable — if left
  // unset, acceptProductQuote/createRentalAgreementCore auto-picks the first
  // AVAILABLE unit for the product, same as before this column existed.
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS unit_id UUID REFERENCES rental_units(unit_id)`);

  // Registration fee as a first-class SERVICE quote line item (item_type stays
  // 'CHARGE' so it prints on the client's PDF like any other charge — see
  // estimateTemplate). is_registration_fee lets paymentTrackingController
  // detect it unambiguously (replacing the old fragile description-string
  // match) and treat it as the first "bucket" any payment on the quote fills —
  // once cumulative payments reach this item's amount, client_profiles.reg_fee_status
  // flips to PAID and the 365-day membership clock starts. salesperson_id is
  // assignable per item so that same moment can credit a salesperson's
  // registrations_brought_count — purely internal, never rendered on the PDF.
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS is_registration_fee BOOLEAN NOT NULL DEFAULT false`);
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS salesperson_id UUID REFERENCES internal_staff(id)`);

  // One-time cleanup: registration fee is no longer a generic preset — it's
  // its own dedicated "Add Registration Fee" action in ModularQuoteBuilder.
  await db.query(`DELETE FROM quote_preset_items WHERE name = 'Registration Fee'`);
  // Same cleanup for transport fee — no longer seeded as a default preset either.
  await db.query(`DELETE FROM quote_preset_items WHERE name = 'Transport Fee'`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS rental_agreements (
      rental_agreement_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      unit_id UUID NOT NULL REFERENCES rental_units(unit_id),
      product_id UUID NOT NULL REFERENCES products(product_id),
      client_id UUID REFERENCES client_profiles(client_profile_id),
      walk_in_customer_id UUID REFERENCES walk_in_customers(walk_in_customer_id),
      quote_id UUID REFERENCES quotations(quote_id),
      billing_type rental_billing_type_enum NOT NULL,
      rate NUMERIC(12,2) NOT NULL,
      start_date DATE NOT NULL DEFAULT CURRENT_DATE,
      end_date DATE,
      next_invoice_date DATE,
      deposit_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      status rental_agreement_status_enum NOT NULL DEFAULT 'ACTIVE',
      notes TEXT,
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      returned_at TIMESTAMP WITH TIME ZONE
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_rental_agreements_status ON rental_agreements(status);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_rental_agreements_client_id ON rental_agreements(client_id);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_rental_agreements_next_invoice_date ON rental_agreements(next_invoice_date);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS deposits (
      deposit_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      rental_agreement_id UUID NOT NULL REFERENCES rental_agreements(rental_agreement_id) ON DELETE CASCADE,
      amount NUMERIC(12,2) NOT NULL,
      status deposit_status_enum NOT NULL DEFAULT 'HELD',
      collected_transaction_id UUID REFERENCES transactions(transaction_id),
      refund_transaction_id UUID REFERENCES transactions(transaction_id),
      held_at TIMESTAMP WITH TIME ZONE,
      refunded_at TIMESTAMP WITH TIME ZONE,
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_deposits_rental_agreement_id ON deposits(rental_agreement_id);
  `);

  // Partial refund/forfeit: how much of `amount` actually went back to the
  // client vs. was kept by the company. Backfilled for pre-existing fully
  // REFUNDED/FORFEITED rows below.
  await db.query(`ALTER TABLE deposits ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC(12,2) NOT NULL DEFAULT 0`);
  await db.query(`ALTER TABLE deposits ADD COLUMN IF NOT EXISTS forfeited_amount NUMERIC(12,2) NOT NULL DEFAULT 0`);
  await db.query(`UPDATE deposits SET refunded_amount = amount WHERE status = 'REFUNDED' AND refunded_amount = 0`);
  await db.query(`UPDATE deposits SET forfeited_amount = amount WHERE status = 'FORFEITED' AND forfeited_amount = 0`);

  // Standalone deposits: a refundable deposit the company holds independent
  // of any rental item (e.g. a general security deposit on a quote). These
  // deposits have no rental_agreement_id — they're linked to the quote and
  // recipient directly instead, and originate from a 'DEPOSIT'-type
  // quote_line_items row (see quoteController.createModularQuotation /
  // invoiceController.recordInvoicePayment).
  await db.query(`ALTER TABLE deposits ALTER COLUMN rental_agreement_id DROP NOT NULL`);
  await db.query(`ALTER TABLE deposits ADD COLUMN IF NOT EXISTS quote_id UUID REFERENCES quotations(quote_id)`);
  await db.query(`ALTER TABLE deposits ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES client_profiles(client_profile_id)`);
  await db.query(`ALTER TABLE deposits ADD COLUMN IF NOT EXISTS walk_in_customer_id UUID REFERENCES walk_in_customers(walk_in_customer_id)`);
  await db.query(`ALTER TABLE deposits ADD COLUMN IF NOT EXISTS description VARCHAR(255)`);
  await db.query(`ALTER TABLE deposits ADD COLUMN IF NOT EXISTS source_line_item_id UUID REFERENCES quote_line_items(line_item_id)`);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_deposits_quote_id ON deposits(quote_id);
  `);

  // Extend the generic invoices table (Phase 1) so it can also carry rental
  // invoices: category = 'RENTAL_ONE_TIME' | 'RENTAL_RECURRING'.
  await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS rental_agreement_id UUID REFERENCES rental_agreements(rental_agreement_id)`);
  await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS billing_period_start DATE`);
  await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS billing_period_end DATE`);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_invoices_rental_agreement_id ON invoices(rental_agreement_id);
  `);

  // One recurring invoice per billing period per agreement — lets the monthly
  // cron re-run safely (ON CONFLICT DO NOTHING) without ever double-billing.
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_rental_recurring_invoice
    ON invoices (rental_agreement_id, billing_period_start)
    WHERE category = 'RENTAL_RECURRING'
  `);

  // =========================================================
  // CLIENT NOTES
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS client_notes (
      note_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id UUID NOT NULL REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      booking_id UUID REFERENCES bookings(booking_id) ON DELETE SET NULL,
      note_text TEXT NOT NULL,
      note_type VARCHAR(50) DEFAULT 'GENERAL',
      created_by_user_id UUID REFERENCES users(user_id),
      created_by_name VARCHAR(255) NOT NULL,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // =========================================================
  // CLIENT PAYMENT RECORDING (independent admin payment system)
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS client_payment_records (
      record_id           UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id           UUID NOT NULL REFERENCES client_profiles(client_profile_id) ON DELETE RESTRICT,
      total_amount        NUMERIC(12,2) NOT NULL CHECK (total_amount > 0),
      payment_method      VARCHAR(50) NOT NULL,
      bank_account_id     UUID REFERENCES bank_accounts(account_id),
      cheque_number       VARCHAR(50),
      cheque_date         DATE,
      reference_number    VARCHAR(100),
      slip_url            TEXT,
      notes               TEXT,
      recorded_by         UUID NOT NULL REFERENCES users(user_id),
      recorded_by_name    VARCHAR(255) NOT NULL,
      created_at          TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS client_payment_allocations (
      allocation_id       UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      record_id           UUID NOT NULL REFERENCES client_payment_records(record_id) ON DELETE CASCADE,
      allocation_type     VARCHAR(20) NOT NULL CHECK (allocation_type IN ('BOOKING', 'NEW_BOOKING', 'WALLET')),
      amount              NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      booking_id          UUID REFERENCES bookings(booking_id),
      transaction_id      UUID REFERENCES transactions(transaction_id),
      booking_payment_id  UUID REFERENCES booking_payment_tracking(booking_payment_id),
      created_at          TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // The date the money actually changed hands, which is not always the day the
  // admin sat down to enter it (backdated/historical payments). created_at stays
  // the entry timestamp; payment_date is what the ledger and receipt are dated by.
  await db.query(`
    ALTER TABLE client_payment_records
    ADD COLUMN IF NOT EXISTS payment_date DATE;
  `);

  // Backfill pre-existing rows: before this column existed, the entry date WAS
  // the payment date, so created_at is the correct historical value.
  await db.query(`
    UPDATE client_payment_records
    SET payment_date = created_at::date
    WHERE payment_date IS NULL;
  `);

  // 'OTHER' = a payment that isn't tied to a booking, the wallet, or a quotation
  // (e.g. a one-off charge settled in cash). It books straight to OTHER_INCOME on
  // the ledger and carries a free-text description instead of a booking link.
  await db.query(`
    ALTER TABLE client_payment_allocations
    ADD COLUMN IF NOT EXISTS description TEXT;
  `);

  await db.query(`
    ALTER TABLE client_payment_allocations
    DROP CONSTRAINT IF EXISTS client_payment_allocations_allocation_type_check;
  `);

  await db.query(`
    ALTER TABLE client_payment_allocations
    ADD CONSTRAINT client_payment_allocations_allocation_type_check
    CHECK (allocation_type IN ('BOOKING', 'NEW_BOOKING', 'WALLET', 'OTHER'));
  `);

  // =========================================================
  // INDEXES
  // =========================================================

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_request_preferred_staff 
    ON service_requests(preferred_staff_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_password_reset_user 
    ON password_reset_otps(user_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_quote_line_items_quote_id 
    ON quote_line_items(quote_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_payment_tracking_booking_id
    ON booking_payment_tracking(booking_id);
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_payment_tracking_payment_tracking_id
    ON booking_payment_tracking(payment_tracking_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_payment_tracking_status
    ON booking_payment_tracking(status);
  `);

  // A single payment event can now produce two transaction rows — one
  // REGISTRATION_FEE row for the portion that crosses the reg-fee threshold,
  // one for the remainder under the original category (see
  // services/registrationFeeSplit.js) — so payment_tracking_id can no longer
  // be globally unique on its own. Two partial unique indexes instead: at
  // most one non-reg-fee ("primary") row and at most one REGISTRATION_FEE
  // row per payment_tracking_id, preserving the original upsert/idempotency
  // guarantee for both. ON CONFLICT clauses must specify the matching WHERE
  // predicate to target one of these (see paymentTrackingController.js,
  // bookingController.js).
  await db.query(`DROP INDEX IF EXISTS idx_transactions_payment_tracking_id`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_payment_tracking_id_primary
    ON transactions(payment_tracking_id)
    WHERE category != 'REGISTRATION_FEE';
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_payment_tracking_id_regfee
    ON transactions(payment_tracking_id)
    WHERE category = 'REGISTRATION_FEE';
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_transactions_created_at
    ON transactions(created_at DESC);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_transactions_category
    ON transactions(category);
  `);

  // Bookings list and per-booking balance lookups group/filter by booking_id
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_transactions_booking_id
    ON transactions(booking_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_quote_preset_items_active
    ON quote_preset_items(is_active);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_change_requests_staff
    ON staff_change_requests(staff_profile_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_change_requests_status
    ON staff_change_requests(status);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_change_request_logs_request
    ON staff_change_request_logs(request_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_activity_log_actor
    ON activity_log(actor_user_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_activity_log_entity
    ON activity_log(entity_type, entity_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_activity_log_created
    ON activity_log(created_at DESC);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_notes_client_id
    ON client_notes(client_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_notes_booking_id
    ON client_notes(booking_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_notes_created_at
    ON client_notes(created_at DESC);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_payment_records_client_id
    ON client_payment_records(client_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_payment_records_created_at
    ON client_payment_records(created_at DESC);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_payment_allocations_record_id
    ON client_payment_allocations(record_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_payment_allocations_booking_id
    ON client_payment_allocations(booking_id);
  `);

  // =========================================================
  // DEFERRED FOREIGN KEYS
  // =========================================================

  await db.query(`
    DO $$ BEGIN
      ALTER TABLE service_requests 
      ADD CONSTRAINT service_requests_active_quote_id_fkey 
      FOREIGN KEY (active_quote_id) REFERENCES quotations(quote_id);
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // =========================================================
  // COLUMN ADDITIONS (safe to re-run)
  // =========================================================

  // Self-reported/admin-set years of experience. Stored as a fixed code
  // (1_YEAR .. 5_YEARS, MORE_THAN_5_YEARS) rather than a free-text/number so
  // it stays consistent with the selectable options on the worker dashboard
  // and admin staff detail page.
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS experience_level VARCHAR(20)`);
  await db.query(`ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS experience_level VARCHAR(20)`);
  await db.query(`ALTER TABLE staff_profiles ALTER COLUMN designation TYPE VARCHAR(200)`);

  // Whether the staff member is OK to stay at a hospital to look after patients
  // (distinct from willing_to_live_in, which is about living in at a client's home).
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS willing_to_stay_at_hospital BOOLEAN NOT NULL DEFAULT false`);
  await db.query(`ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS willing_to_stay_at_hospital BOOLEAN NOT NULL DEFAULT false`);

  // Admin-set badge: this staff member works two shifts a day at two different bookings,
  // so they may be assigned to two bookings at once (everyone else: one).
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS can_dual_book BOOLEAN NOT NULL DEFAULT false`);

  // Compliance documents — Grama Niladhari Report and Police Report uploaded by staff post-acceptance.
  // doc_upload_token is a stable UUID used as the public upload portal key (no login required).
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS doc_upload_token UUID UNIQUE DEFAULT gen_random_uuid()`);
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS grama_niladhari_url TEXT`);
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS police_report_url TEXT`);
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS doc_request_sent_at TIMESTAMP WITH TIME ZONE`);
  // Backfill token for profiles created before this migration
  await db.query(`UPDATE staff_profiles SET doc_upload_token = gen_random_uuid() WHERE doc_upload_token IS NULL`);

  await db.query(`
    DO $$ BEGIN
      ALTER TABLE staff_profiles ADD COLUMN admin_remarks TEXT;
    EXCEPTION WHEN duplicate_column THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      ALTER TABLE staff_profiles ADD COLUMN staff_code VARCHAR(50) UNIQUE;
    EXCEPTION WHEN duplicate_column THEN null;
    END $$;
  `);

  // Multiple admin notes per staff profile (carousel on the staff detail page).
  // On first creation, seed from the legacy single `admin_remarks` field so existing notes aren't lost.
  await db.query(`
    DO $$ BEGIN
      IF to_regclass('public.staff_admin_notes') IS NULL THEN
        CREATE TABLE staff_admin_notes (
          note_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
          staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
          note TEXT NOT NULL,
          created_by UUID REFERENCES users(user_id),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX idx_staff_admin_notes_profile ON staff_admin_notes(staff_profile_id);
        INSERT INTO staff_admin_notes (staff_profile_id, note)
        SELECT staff_profile_id, admin_remarks
        FROM staff_profiles
        WHERE admin_remarks IS NOT NULL AND TRIM(admin_remarks) <> '';
      END IF;
    END $$;
  `);

  await db.query(`
    ALTER TABLE internal_staff ADD COLUMN IF NOT EXISTS address TEXT;
  `);

  await db.query(`
    ALTER TABLE staff_advances
      ADD COLUMN IF NOT EXISTS reviewed_by_user_id UUID REFERENCES users(user_id),
      ADD COLUMN IF NOT EXISTS reviewed_by_name VARCHAR(255);
  `);

  // =========================================================
  // SAVED STATEMENTS
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS saved_statements (
      statement_id   UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id      UUID NOT NULL REFERENCES client_profiles(client_profile_id),
      period_start   DATE NOT NULL,
      period_end     DATE NOT NULL,
      opening_balance DECIMAL(12,2) NOT NULL DEFAULT 0,
      total_invoiced  DECIMAL(12,2) NOT NULL DEFAULT 0,
      total_paid      DECIMAL(12,2) NOT NULL DEFAULT 0,
      balance_due     DECIMAL(12,2) NOT NULL DEFAULT 0,
      pdf_url         TEXT,
      delivery_method VARCHAR(20) NOT NULL DEFAULT 'DOWNLOAD',
      generated_by    UUID REFERENCES users(user_id),
      created_at      TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // =========================================================
  // HUMAN-READABLE CODES
  // =========================================================

  await db.query(`CREATE SEQUENCE IF NOT EXISTS termination_code_seq START 1`);
  await db.query(`ALTER TABLE service_terminations ADD COLUMN IF NOT EXISTS termination_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE service_terminations
    SET termination_code = 'TER-' || LPAD(nextval('termination_code_seq')::text, 5, '0')
    WHERE termination_code IS NULL
  `);
  await db.query(`
    ALTER TABLE service_terminations
    ALTER COLUMN termination_code SET DEFAULT 'TER-' || LPAD(nextval('termination_code_seq')::text, 5, '0')
  `);

  // Rejecting a termination request: who reviewed it, when, and why.
  await db.query(`ALTER TABLE service_terminations ADD COLUMN IF NOT EXISTS rejection_reason TEXT`);
  await db.query(`ALTER TABLE service_terminations ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE service_terminations ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP WITH TIME ZONE`);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS client_code_seq START 1`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS client_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE client_profiles
    SET client_code = 'CL-' || LPAD(nextval('client_code_seq')::text, 5, '0')
    WHERE client_code IS NULL
  `);
  await db.query(`
    ALTER TABLE client_profiles
    ALTER COLUMN client_code SET DEFAULT 'CL-' || LPAD(nextval('client_code_seq')::text, 5, '0')
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS patient_code_seq START 1`);
  await db.query(`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS patient_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE patient_profiles
    SET patient_code = 'CP-' || LPAD(nextval('patient_code_seq')::text, 5, '0')
    WHERE patient_code IS NULL
  `);
  await db.query(`
    ALTER TABLE patient_profiles
    ALTER COLUMN patient_code SET DEFAULT 'CP-' || LPAD(nextval('patient_code_seq')::text, 5, '0')
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS advance_code_seq START 1`);
  await db.query(`ALTER TABLE staff_advances ADD COLUMN IF NOT EXISTS advance_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE staff_advances
    SET advance_code = 'AR-' || LPAD(nextval('advance_code_seq')::text, 5, '0')
    WHERE advance_code IS NULL
  `);
  await db.query(`
    ALTER TABLE staff_advances
    ALTER COLUMN advance_code SET DEFAULT 'AR-' || LPAD(nextval('advance_code_seq')::text, 5, '0')
  `);

  // Over advances: advances given by an authorised internal user that ignore the
  // threshold / earnings limits and push the staff balance negative.
  await db.query(`
    ALTER TABLE staff_advances
      ADD COLUMN IF NOT EXISTS is_over_advance BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS over_advance_reason TEXT,
      ADD COLUMN IF NOT EXISTS shortfall_amount DECIMAL(12, 2)
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS service_request_code_seq START 1`);
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS service_request_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE service_requests
    SET service_request_code = 'SR-' || LPAD(nextval('service_request_code_seq')::text, 5, '0')
    WHERE service_request_code IS NULL
  `);
  await db.query(`
    ALTER TABLE service_requests
    ALTER COLUMN service_request_code SET DEFAULT 'SR-' || LPAD(nextval('service_request_code_seq')::text, 5, '0')
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS booking_code_seq START 1`);
  await db.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE bookings
    SET booking_code = 'BK-' || LPAD(nextval('booking_code_seq')::text, 5, '0')
    WHERE booking_code IS NULL
  `);
  await db.query(`
    ALTER TABLE bookings
    ALTER COLUMN booking_code SET DEFAULT 'BK-' || LPAD(nextval('booking_code_seq')::text, 5, '0')
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS transaction_code_seq START 1`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS transaction_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE transactions
    SET transaction_code = 'TR-' || LPAD(nextval('transaction_code_seq')::text, 7, '0')
    WHERE transaction_code IS NULL
  `);
  await db.query(`
    ALTER TABLE transactions
    ALTER COLUMN transaction_code SET DEFAULT 'TR-' || LPAD(nextval('transaction_code_seq')::text, 7, '0')
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS change_request_code_seq START 1`);
  await db.query(`ALTER TABLE staff_change_requests ADD COLUMN IF NOT EXISTS change_request_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE staff_change_requests
    SET change_request_code = 'CHR-' || LPAD(nextval('change_request_code_seq')::text, 5, '0')
    WHERE change_request_code IS NULL
  `);
  await db.query(`
    ALTER TABLE staff_change_requests
    ALTER COLUMN change_request_code SET DEFAULT 'CHR-' || LPAD(nextval('change_request_code_seq')::text, 5, '0')
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS staff_application_code_seq START 1`);
  await db.query(`ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS application_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE staff_applications
    SET application_code = 'SA-' || LPAD(nextval('staff_application_code_seq')::text, 5, '0')
    WHERE application_code IS NULL
  `);
  await db.query(`
    ALTER TABLE staff_applications
    ALTER COLUMN application_code SET DEFAULT 'SA-' || LPAD(nextval('staff_application_code_seq')::text, 5, '0')
  `);

  await db.query(`ALTER TABLE saved_statements ADD COLUMN IF NOT EXISTS statement_source VARCHAR(10) DEFAULT 'BOOKING'`);
  // Booking-mode statements remember which booking row they were made from (per-row history on
  // the admin Statements page). Older rows have none and show under the client only.
  await db.query(`ALTER TABLE saved_statements ADD COLUMN IF NOT EXISTS booking_id UUID REFERENCES bookings(booking_id) ON DELETE SET NULL`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_saved_statements_client_created ON saved_statements (client_id, created_at DESC)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_saved_statements_booking_created ON saved_statements (booking_id, created_at DESC)`);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS statement_code_seq START 1`);
  await db.query(`ALTER TABLE saved_statements ADD COLUMN IF NOT EXISTS statement_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE saved_statements
    SET statement_code = 'STM-' || LPAD(nextval('statement_code_seq')::text, 7, '0')
    WHERE statement_code IS NULL
  `);
  await db.query(`
    ALTER TABLE saved_statements
    ALTER COLUMN statement_code SET DEFAULT 'STM-' || LPAD(nextval('statement_code_seq')::text, 7, '0')
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS review_code_seq START 1`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS review_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE staff_reviews
    SET review_code = 'RV-' || LPAD(nextval('review_code_seq')::text, 7, '0')
    WHERE review_code IS NULL
  `);
  await db.query(`
    ALTER TABLE staff_reviews
    ALTER COLUMN review_code SET DEFAULT 'RV-' || LPAD(nextval('review_code_seq')::text, 7, '0')
  `);

  // Link reviews to a specific booking (one review per booking per client)
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS booking_id UUID REFERENCES bookings(booking_id) ON DELETE SET NULL`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_review_per_booking
    ON staff_reviews(booking_id, client_profile_id)
    WHERE booking_id IS NOT NULL
  `);

  // Link internal_staff to a users login account (only for COORDINATOR/ACCOUNTS roles)
  await db.query(`
    ALTER TABLE internal_staff
    ADD COLUMN IF NOT EXISTS user_id UUID UNIQUE REFERENCES users(user_id) ON DELETE SET NULL
  `);

  // =========================================================
  // DAILY ATTENDANCE & MANUAL DAILY INVOICING
  // =========================================================

  await db.query(`
    ALTER TABLE bookings
    ADD COLUMN IF NOT EXISTS invoicing_mode VARCHAR(10) NOT NULL DEFAULT 'AUTO'
  `);

  // The invoicing mode a booking had before a staff swap forced it to MANUAL — set only
  // when it was AUTO, so the swap can put it back once resolved (services/invoicingMode.js).
  await db.query(`
    ALTER TABLE bookings
    ADD COLUMN IF NOT EXISTS invoicing_mode_before_swap VARCHAR(10)
  `);

  // Non-LIVE_IN bookings are always treated as manual by the app regardless of
  // this value, but backfill it explicitly so the column reflects real behavior.
  await db.query(`
    UPDATE bookings SET invoicing_mode = 'MANUAL' WHERE service_model != 'LIVE_IN'
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_daily_attendance (
      attendance_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id),
      assignment_id UUID NOT NULL REFERENCES booking_staff_assignments(assignment_id),
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id),
      service_date DATE NOT NULL,
      in_time TIMESTAMP WITH TIME ZONE,
      out_time TIMESTAMP WITH TIME ZONE,
      hours_served NUMERIC(5,2),
      entry_mode VARCHAR(10) NOT NULL DEFAULT 'MANUAL',
      salary_status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      salary_amount NUMERIC(12,2),
      salary_transaction_id UUID REFERENCES transactions(transaction_id),
      decided_by_user_id UUID REFERENCES users(user_id),
      decided_by_name VARCHAR(255),
      decided_at TIMESTAMP WITH TIME ZONE,
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (assignment_id, service_date)
    );
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_daily_invoices (
      daily_invoice_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id),
      service_date DATE NOT NULL,
      entry_mode VARCHAR(10) NOT NULL DEFAULT 'MANUAL',
      status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
      amount NUMERIC(12,2),
      transaction_id UUID REFERENCES transactions(transaction_id),
      decided_by_user_id UUID REFERENCES users(user_id),
      decided_by_name VARCHAR(255),
      decided_at TIMESTAMP WITH TIME ZONE,
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (booking_id, service_date)
    );
  `);

  // Persisted PDF + WhatsApp-resend tracking for individual daily invoices,
  // so a downloaded/sent document stays stable across repeat downloads
  // instead of being regenerated fresh (and re-uploaded) every time.
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS pdf_url TEXT`);
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS whatsapp_sent_at TIMESTAMP WITH TIME ZONE`);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_daily_attendance_booking_id
    ON staff_daily_attendance(booking_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_daily_attendance_service_date
    ON staff_daily_attendance(service_date);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_daily_attendance_salary_status
    ON staff_daily_attendance(salary_status);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_daily_invoices_booking_id
    ON booking_daily_invoices(booking_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_daily_invoices_status
    ON booking_daily_invoices(status);
  `);

  // Per-day payment tracking for care invoices. A booking's payments are one pool; this table
  // records how much of it settles each individual day row (a SHIFT_BASED slot, a LIVE_IN
  // first/last day for one assignment, ...). Positive rows allocate, negative rows release
  // (revoke, correction, voided payment), so history is kept and a day's paid amount is the SUM.
  // See services/dayAllocation.js.
  await db.query(`
    CREATE TABLE IF NOT EXISTS daily_invoice_payments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      daily_invoice_id UUID NOT NULL REFERENCES booking_daily_invoices(daily_invoice_id) ON DELETE CASCADE,
      transaction_id UUID REFERENCES transactions(transaction_id) ON DELETE SET NULL,
      amount NUMERIC(12,2) NOT NULL,
      source VARCHAR(20) NOT NULL DEFAULT 'AUTO',
      created_by UUID REFERENCES users(user_id),
      note TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_daily_invoice_payments_invoice
    ON daily_invoice_payments(daily_invoice_id);
  `);

  // =========================================================
  // DAY DRAFTS
  // Backend-persisted staging area for the Day Detail modal: an admin's
  // in-progress attendance/salary/invoice entries for one booking+date,
  // cached here until explicitly confirmed (dailyDraftController.confirmDay),
  // at which point they're applied to staff_daily_attendance /
  // booking_daily_invoices and this row is deleted. Nothing here ever
  // moves money — see dailyDraftController.js.
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_day_drafts (
      draft_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id),
      service_date DATE NOT NULL,
      payload JSONB NOT NULL,
      updated_by_user_id UUID REFERENCES users(user_id),
      updated_by_name VARCHAR(255),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (booking_id, service_date)
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_day_drafts_booking_id
    ON booking_day_drafts(booking_id);
  `);

  // =========================================================
  // PAYMENT RECEIPTS
  // One receipt per recorded client payment (unified client payment,
  // direct booking payment, or quote payment). The PDF is stored on
  // Cloudinary and delivery over WhatsApp is tracked per receipt.
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS payment_receipts (
      receipt_id        UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id         UUID NOT NULL REFERENCES client_profiles(client_profile_id),
      source_type       VARCHAR(20) NOT NULL,          -- CLIENT_PAYMENT | BOOKING_PAYMENT | QUOTE_PAYMENT
      source_id         UUID,                          -- record_id / booking_payment_id / payment_id of the originating payment
      total_amount      NUMERIC(12,2) NOT NULL,
      payment_method    VARCHAR(20),
      payment_date      TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      reference_number  VARCHAR(100),
      cheque_number     VARCHAR(100),
      bank_account_id   UUID REFERENCES bank_accounts(account_id),
      received_from     VARCHAR(255),                  -- client name snapshot
      line_items        JSONB NOT NULL DEFAULT '[]',   -- [{ label, description, amount }]
      pdf_url           TEXT,
      whatsapp_sent     BOOLEAN NOT NULL DEFAULT FALSE,
      whatsapp_sent_at  TIMESTAMP WITH TIME ZONE,
      whatsapp_message_id TEXT,
      send_error        TEXT,
      generated_by      UUID REFERENCES users(user_id),
      created_at        TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`CREATE SEQUENCE IF NOT EXISTS receipt_code_seq START 1`);
  await db.query(`ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS receipt_code VARCHAR(15) UNIQUE`);
  await db.query(`
    UPDATE payment_receipts
    SET receipt_code = 'RCP-' || LPAD(nextval('receipt_code_seq')::text, 7, '0')
    WHERE receipt_code IS NULL
  `);
  await db.query(`
    ALTER TABLE payment_receipts
    ALTER COLUMN receipt_code SET DEFAULT 'RCP-' || LPAD(nextval('receipt_code_seq')::text, 7, '0')
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_payment_receipts_client_id
    ON payment_receipts(client_id);
  `);

  // Super-admin payment edits (services/paymentEdits.js): the original receipt is
  // voided and a new one (new receipt_code) issued in its place, linked both ways.
  await db.query(`ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS voided_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS voided_by UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS void_reason TEXT`);
  await db.query(`ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS replaced_by_receipt_id UUID REFERENCES payment_receipts(receipt_id) ON DELETE SET NULL`);
  await db.query(`ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS replaces_receipt_id UUID REFERENCES payment_receipts(receipt_id) ON DELETE SET NULL`);

  // One row per payment edit: who/when/why, what the payment looked like before and
  // after, and any invoices that had to be re-opened to cover a reduced amount.
  await db.query(`
    CREATE TABLE IF NOT EXISTS payment_edit_log (
      edit_id            UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id          UUID NOT NULL REFERENCES client_profiles(client_profile_id),
      source_type        VARCHAR(20) NOT NULL,
      source_id          UUID,
      old_receipt_id     UUID REFERENCES payment_receipts(receipt_id) ON DELETE SET NULL,
      new_receipt_id     UUID REFERENCES payment_receipts(receipt_id) ON DELETE SET NULL,
      reason             TEXT NOT NULL,
      before_state       JSONB,
      after_state        JSONB,
      reopened           JSONB NOT NULL DEFAULT '[]',
      edited_by          UUID REFERENCES users(user_id),
      edited_by_name     VARCHAR(255),
      created_at         TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_payment_edit_log_client ON payment_edit_log(client_id, created_at DESC)`);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_payment_receipts_whatsapp_sent
    ON payment_receipts(whatsapp_sent);
  `);

  // =========================================================
  // STAFF DEVICE BINDING (admin dashboard login restriction)
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_devices (
      id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id           UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      device_id         TEXT UNIQUE,
      activation_code   VARCHAR(20) UNIQUE,
      label             VARCHAR(255) NOT NULL,
      status            VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACTIVE', 'REVOKED')),
      assigned_by       UUID REFERENCES users(user_id),
      assigned_at       TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      activated_at      TIMESTAMP WITH TIME ZONE,
      revoked_at        TIMESTAMP WITH TIME ZONE
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_devices_user
    ON staff_devices (user_id);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_sessions (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id       UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      device_id     TEXT,
      jti           TEXT NOT NULL UNIQUE,
      ip_address    VARCHAR(64),
      user_agent    TEXT,
      login_at      TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      last_seen_at  TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      logout_at     TIMESTAMP WITH TIME ZONE,
      is_active     BOOLEAN NOT NULL DEFAULT TRUE
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_sessions_user
    ON staff_sessions (user_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_sessions_device
    ON staff_sessions (device_id);
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_sessions_active
    ON staff_sessions (is_active);
  `);

  // =========================================================
  // BANK ACCOUNT OPENING BALANCE
  // =========================================================

  await db.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS opening_balance NUMERIC(12, 2) NOT NULL DEFAULT 0`);
  await db.query(`ALTER TABLE bank_accounts ADD COLUMN IF NOT EXISTS opening_balance_date DATE`);

  // =========================================================
  // SHIFT-BASED BOOKING SCHEDULING
  // A SHIFT_BASED booking can have multiple shifts per day (e.g. 2x12h or
  // 3x8h), each independently staffed. The shift pattern (count + each
  // shift's time window) is versioned/effective-dated rather than mutated
  // in place, so changing the pattern mid-booking never rewrites the
  // pattern a past day's attendance/invoices were actually recorded under.
  // LIVE_IN and VISITING bookings never create rows here.
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_shift_patterns (
      pattern_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      shift_count INTEGER NOT NULL CHECK (shift_count > 0),
      effective_from_date DATE NOT NULL,
      effective_to_date DATE,
      status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      notes TEXT
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_shift_patterns_booking_id
    ON booking_shift_patterns(booking_id);
  `);

  // At most one ACTIVE pattern per booking, and separately at most one SCHEDULED
  // (future-dated, not yet applied) pattern — the two statuses coexist while a
  // pending pattern change waits for its effective date.
  await db.query(`DROP INDEX IF EXISTS uniq_open_shift_pattern`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_shift_pattern
      ON booking_shift_patterns (booking_id)
      WHERE status = 'ACTIVE'
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_scheduled_shift_pattern
      ON booking_shift_patterns (booking_id)
      WHERE status = 'SCHEDULED'
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_shift_slots (
      shift_slot_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      pattern_id UUID NOT NULL REFERENCES booking_shift_patterns(pattern_id) ON DELETE CASCADE,
      shift_number INTEGER NOT NULL CHECK (shift_number > 0),
      start_time TIME NOT NULL,
      duration_hours NUMERIC(4, 2) NOT NULL CHECK (duration_hours > 0),
      label VARCHAR(50),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (pattern_id, shift_number)
    );
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_shift_slots_pattern_id
    ON booking_shift_slots(pattern_id);
  `);

  // Which shift slot (if any) a staff assignment covers. NULL for LIVE_IN/VISITING,
  // where one assignment row already represents the whole booking.
  await db.query(`
    ALTER TABLE booking_staff_assignments
    ADD COLUMN IF NOT EXISTS shift_slot_id UUID REFERENCES booking_shift_slots(shift_slot_id)
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_staff_assignments_shift_slot_id
    ON booking_staff_assignments(shift_slot_id);
  `);

  // At most one ACTIVE assignment can hold a given shift slot at a time.
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_slot_assignment
      ON booking_staff_assignments (shift_slot_id)
      WHERE status = 'ACTIVE' AND shift_slot_id IS NOT NULL
  `);

  // Weekly repeat days — which days of the week the service actually runs, as JS
  // getDay() / Postgres EXTRACT(DOW) numbers (0 = Sunday … 6 = Saturday). NULL means
  // every day (7 days a week), which is how every booking/slot behaved before this
  // column existed. SHIFT_BASED sets it per shift slot; LIVE_IN sets it on the
  // booking so it survives staff swaps (which open new assignment rows).
  await db.query(`
    ALTER TABLE booking_shift_slots
    ADD COLUMN IF NOT EXISTS repeat_days SMALLINT[]
  `);
  await db.query(`
    ALTER TABLE bookings
    ADD COLUMN IF NOT EXISTS repeat_days SMALLINT[]
  `);

  // Which shift slot (if any) an attendance/invoice row belongs to. NULL for
  // LIVE_IN/VISITING, preserving today's one-row-per-day behavior exactly.
  await db.query(`
    ALTER TABLE staff_daily_attendance
    ADD COLUMN IF NOT EXISTS shift_slot_id UUID REFERENCES booking_shift_slots(shift_slot_id)
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_daily_attendance_shift_slot_id
    ON staff_daily_attendance(shift_slot_id);
  `);

  // Replace the old single UNIQUE(assignment_id, service_date) with two partial
  // indexes so SHIFT_BASED bookings can have multiple attendance rows per day
  // (one per shift slot) while LIVE_IN/VISITING keep their original one-per-day guarantee.
  await db.query(`
    ALTER TABLE staff_daily_attendance
    DROP CONSTRAINT IF EXISTS staff_daily_attendance_assignment_id_service_date_key
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_attendance_no_slot
      ON staff_daily_attendance (assignment_id, service_date)
      WHERE shift_slot_id IS NULL
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_attendance_with_slot
      ON staff_daily_attendance (assignment_id, service_date, shift_slot_id)
      WHERE shift_slot_id IS NOT NULL
  `);

  await db.query(`
    ALTER TABLE booking_daily_invoices
    ADD COLUMN IF NOT EXISTS shift_slot_id UUID REFERENCES booking_shift_slots(shift_slot_id)
  `);

  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_daily_invoices_shift_slot_id
    ON booking_daily_invoices(shift_slot_id);
  `);

  // ── Per-shift billing (client rate independent of staff pay rate) ──────────
  // bookings.shift_rate: what the client is charged per shift on SHIFT_BASED
  // bookings, separate from booking_staff_assignments.daily_rate (staff pay,
  // unchanged). quotations.per_shift_rate/qty_shifts mirror daily_rate/qty_days
  // for the SHIFT_BASED quoting path.
  await db.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS shift_rate NUMERIC(10,2)`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS per_shift_rate NUMERIC(12,2)`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS qty_shifts INTEGER`);

  // Marks a quote_line_items row as the authoritative rate line for a quote —
  // 'RATE_DAILY' or 'RATE_SHIFT' — so quoteController can read daily_rate/
  // per_shift_rate directly off a tagged row instead of pattern-matching the
  // free-text description (fragile: broke silently whenever an admin didn't
  // happen to type "daily"/"shift" in the description). NULL for ordinary
  // charge/discount/product line items.
  await db.query(`ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS item_subtype VARCHAR(20)`);

  // ── Shift rescheduling ───────────────────────────────────────────────────
  // A missed/moved shift occurrence (originally implicit — pattern × calendar
  // date) becomes an explicit exception: the original date+slot renders as
  // "moved", and a makeup occurrence is added at new_date. assignment_id points
  // at whichever assignment's attendance/invoice should represent the makeup —
  // either the slot's existing standing assignment (staff unchanged) or a new
  // makeup-only assignment row (staff changed, see booking_staff_assignments.reschedule_id).
  await db.query(`
    CREATE TABLE IF NOT EXISTS shift_reschedules (
      reschedule_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      shift_slot_id UUID NOT NULL REFERENCES booking_shift_slots(shift_slot_id),
      original_date DATE NOT NULL,
      new_date DATE NOT NULL,
      new_start_time TIME,
      assignment_id UUID REFERENCES booking_staff_assignments(assignment_id),
      status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
      reason TEXT,
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_shift_reschedules_booking_id
    ON shift_reschedules(booking_id);
  `);
  // At most one ACTIVE reschedule per origin occurrence (can't move the same
  // missed shift twice without cancelling the first move).
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_reschedule_origin
      ON shift_reschedules (booking_id, shift_slot_id, original_date)
      WHERE status = 'ACTIVE'
  `);

  // A makeup-only assignment (reschedule_id set) exists purely to cover one
  // moved shift — it must NOT collide with the slot's standing ACTIVE assignment.
  await db.query(`ALTER TABLE booking_staff_assignments ADD COLUMN IF NOT EXISTS reschedule_id UUID REFERENCES shift_reschedules(reschedule_id)`);
  await db.query(`DROP INDEX IF EXISTS uniq_active_slot_assignment`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_slot_assignment
      ON booking_staff_assignments (shift_slot_id)
      WHERE status = 'ACTIVE' AND shift_slot_id IS NOT NULL AND reschedule_id IS NULL
  `);

  // Attendance/invoice rows for a makeup occurrence are keyed by reschedule_id
  // instead of (assignment_id/booking_id, service_date, shift_slot_id) — the
  // makeup lands on new_date, which may already have its own natural occurrence
  // for the same slot/assignment, so the normal keys can't disambiguate it.
  await db.query(`ALTER TABLE staff_daily_attendance ADD COLUMN IF NOT EXISTS reschedule_id UUID REFERENCES shift_reschedules(reschedule_id)`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_attendance_reschedule
      ON staff_daily_attendance (reschedule_id)
      WHERE reschedule_id IS NOT NULL
  `);
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS reschedule_id UUID REFERENCES shift_reschedules(reschedule_id)`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_daily_invoice_reschedule
      ON booking_daily_invoices (reschedule_id)
      WHERE reschedule_id IS NOT NULL
  `);

  // Same treatment as staff_daily_attendance above: allow one invoice row per
  // shift slot per day for SHIFT_BASED, keep the old one-per-day guarantee otherwise.
  await db.query(`
    ALTER TABLE booking_daily_invoices
    DROP CONSTRAINT IF EXISTS booking_daily_invoices_booking_id_service_date_key
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_daily_invoice_no_slot
      ON booking_daily_invoices (booking_id, service_date)
      WHERE shift_slot_id IS NULL
  `);

  // reschedule_id IS NULL scopes this to the slot's standing (non-makeup) invoice row —
  // a same-day "cover shift" reschedule creates a second, reschedule-scoped row for the
  // same (booking_id, service_date, shift_slot_id), which must not collide with this one.
  // Mirrors uniq_attendance_with_slot's assignment_id-scoped equivalent above.
  await db.query(`DROP INDEX IF EXISTS uniq_daily_invoice_with_slot`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_daily_invoice_with_slot
      ON booking_daily_invoices (booking_id, service_date, shift_slot_id)
      WHERE shift_slot_id IS NOT NULL AND reschedule_id IS NULL
  `);

  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS company_name VARCHAR(150)`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS honorific VARCHAR(10)`);

  // Which name to print on receipts/invoices/statements/quotations for this client:
  // 'FULL_NAME' (the person) or 'COMPANY_NAME' (their company_name). Chosen at
  // registration for corporate proxies, switchable anytime by an admin.
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS display_name_source VARCHAR(20) NOT NULL DEFAULT 'FULL_NAME'`);

  // Registration fee invoicing — standalone fee sent directly without a booking.
  // reg_fee_receipt_token is the public upload portal key (like doc_upload_token for staff).
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS reg_fee_status VARCHAR(20) NOT NULL DEFAULT 'PENDING'`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS reg_fee_amount NUMERIC(10,2) NOT NULL DEFAULT 10000.00`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS reg_fee_invoiced_at TIMESTAMPTZ`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS reg_fee_receipt_token VARCHAR(64)`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS reg_fee_receipt_token_expires_at TIMESTAMPTZ`);
  // True when staff marked the fee paid because it was paid before the system (no ledger payment exists).
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS reg_fee_pre_system BOOLEAN NOT NULL DEFAULT false`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS reg_fee_receipt_url TEXT`);

  // Additional contact numbers beyond the primary (users.mobile_number) — e.g. a
  // family member's or caregiver's number. Stored as E.164 strings, admin-managed.
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS secondary_phone_numbers TEXT[] NOT NULL DEFAULT '{}'`);

  // Phase 3: 365-day membership expiry. reg_fee_paid_at anchors the countdown
  // (set whenever reg_fee_status transitions to PAID or WAIVED); reg_fee_expires_at
  // is the denormalized paid_at/waived_at + 365 days, kept alongside it purely so
  // the expiry cron (cron/regFeeExpiry.js) and admin UI can query/display it
  // directly without recomputing the interval every time. WAIVED clients get the
  // same 365-day countdown as PAID ones — a waiver isn't permanent, it just lapses
  // like a payment would, and the cron flips it to EXPIRED for admin re-review.
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS reg_fee_paid_at TIMESTAMPTZ`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS reg_fee_expires_at TIMESTAMPTZ`);

  // Recreated (not just IF NOT EXISTS) because the WHERE predicate changed to
  // include WAIVED once waived memberships also started expiring after 365 days.
  await db.query(`DROP INDEX IF EXISTS idx_client_profiles_reg_fee_expires_at`);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_profiles_reg_fee_expires_at
    ON client_profiles(reg_fee_expires_at)
    WHERE reg_fee_status IN ('PAID', 'WAIVED');
  `);

  // One-time backfill: pre-existing WAIVED clients from before waivers had an
  // expiry were left with reg_fee_expires_at = NULL (permanent). Anchor them to
  // 365 days from their existing reg_fee_paid_at (or now, if that's also unset)
  // so they start expiring like every other membership going forward.
  await db.query(`
    UPDATE client_profiles
    SET reg_fee_paid_at = COALESCE(reg_fee_paid_at, NOW()),
        reg_fee_expires_at = COALESCE(reg_fee_paid_at, NOW()) + INTERVAL '365 days'
    WHERE reg_fee_status = 'WAIVED' AND reg_fee_expires_at IS NULL
  `);

  // Persistent record of every registration fee invoice PDF ever sent, so admins
  // can re-download past invoices instead of losing the link on resend (the old
  // flow only stored the PDF URL transiently in the WhatsApp message/activity log).
  await db.query(`
    CREATE TABLE IF NOT EXISTS client_reg_fee_invoices (
      invoice_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id UUID NOT NULL REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      invoice_code VARCHAR(50) NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      pdf_url TEXT NOT NULL,
      bank_account_id UUID REFERENCES bank_accounts(account_id),
      status VARCHAR(20) NOT NULL DEFAULT 'SENT',
      sent_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_reg_fee_invoices_client_id
    ON client_reg_fee_invoices(client_id);
  `);
  // Tracks the last time this invoice was resent (as opposed to the initial
  // send, whose timestamp is created_at).
  await db.query(`ALTER TABLE client_reg_fee_invoices ADD COLUMN IF NOT EXISTS whatsapp_resent_at TIMESTAMP WITH TIME ZONE`);

  // The 365-day membership window this invoice's payment covers — set once the
  // invoice actually flips to PAID (copied from client_profiles.reg_fee_paid_at/
  // reg_fee_expires_at at that moment, see clientController.updateRegFeeStatus/
  // verifyRegFeePayment/backdateRegFeePayment and quoteController.ensureRegFeeInvoiceRecord).
  // Left NULL for invoices still SENT/PENDING — there's no settled period yet.
  await db.query(`ALTER TABLE client_reg_fee_invoices ADD COLUMN IF NOT EXISTS period_start TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE client_reg_fee_invoices ADD COLUMN IF NOT EXISTS period_end TIMESTAMP WITH TIME ZONE`);

  // Voided registration fees (services/registrationFeeVoid.js). Voiding removes the fee's charge and
  // payment from the ledger, so the full copy of what was removed lives here.
  await db.query(`
    CREATE TABLE IF NOT EXISTS reg_fee_voids (
      void_id               UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id             UUID NOT NULL REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      fee_state             VARCHAR(20) NOT NULL,
      amount                NUMERIC(12,2) NOT NULL,
      money_received        NUMERIC(12,2) NOT NULL DEFAULT 0,
      money_action          VARCHAR(20),
      reason                TEXT NOT NULL,
      period_start          TIMESTAMP WITH TIME ZONE,
      period_end            TIMESTAMP WITH TIME ZONE,
      previous_status       VARCHAR(20),
      new_status            VARCHAR(20),
      refund_transaction_id UUID,
      booking_ids           UUID[] NOT NULL DEFAULT '{}',
      quote_ids             UUID[] NOT NULL DEFAULT '{}',
      snapshot              JSONB NOT NULL DEFAULT '{}',
      effects               JSONB NOT NULL DEFAULT '[]',
      voided_by             UUID,
      voided_by_name        VARCHAR(255),
      created_at            TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_reg_fee_voids_client ON reg_fee_voids(client_id, created_at DESC)`);
  await db.query(`ALTER TABLE client_reg_fee_invoices ADD COLUMN IF NOT EXISTS voided_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE client_reg_fee_invoices ADD COLUMN IF NOT EXISTS reg_fee_void_id UUID`);
  // Ledger rows a void converted or created (wallet credit, refund). Profit & Loss skips the refund:
  // the fee's income was already taken off, so counting it as an expense would deduct it twice.
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS reg_fee_void_id UUID`);
  // Set when the fee this quotation billed was voided: later payments on it never settle the fee again.
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS reg_fee_voided_at TIMESTAMP WITH TIME ZONE`);

  // Temporary staging table for registrations awaiting OTP verification.
  // Rows are promoted to users + client_profiles on successful OTP verify, then deleted.
  await db.query(`
    CREATE TABLE IF NOT EXISTS pending_registrations (
      pending_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      mobile_number VARCHAR(20)  NOT NULL UNIQUE,
      password_hash TEXT         NOT NULL,
      email         VARCHAR(255),
      full_name     VARCHAR(100) NOT NULL,
      client_type   VARCHAR(30)  NOT NULL DEFAULT 'INDIVIDUAL',
      gender        VARCHAR(20),
      primary_address TEXT,
      company_name  VARCHAR(150),
      honorific     VARCHAR(10),
      display_name_source VARCHAR(20) NOT NULL DEFAULT 'FULL_NAME',
      otp_code      VARCHAR(10)  NOT NULL,
      expires_at    TIMESTAMPTZ  NOT NULL,
      created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
    )
  `);
  // Added after the corporate-proxy display_name_source column existed on
  // client_profiles — must run after the CREATE TABLE above (this table may
  // not exist yet on a fresh database).
  await db.query(`ALTER TABLE pending_registrations ADD COLUMN IF NOT EXISTS display_name_source VARCHAR(20) NOT NULL DEFAULT 'FULL_NAME'`);

  // Widen emergency contact columns to support pipe-separated multiple contacts
  await db.query(`ALTER TABLE patient_profiles ALTER COLUMN emergency_contact_name TYPE TEXT`);
  await db.query(`ALTER TABLE patient_profiles ALTER COLUMN emergency_contact_number TYPE TEXT`);

  // Reviews an admin logs on a client's behalf (e.g. after calling the client for feedback).
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS submitted_by_admin BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS submitted_by_name VARCHAR(255)`);

  // Per-staff reviews (PLAN_staff_review_requests.md). A booking can have
  // several staff (swaps), so a client may leave one review per staff member.
  // Client-written reviews start PENDING and need admin approval before they
  // count publicly; existing rows default to APPROVED. Deletes are soft.
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS approval_status VARCHAR(10) NOT NULL DEFAULT 'APPROVED'`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS rejection_reason TEXT`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS edited_by UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS edit_reason TEXT`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS delete_reason TEXT`);
  await db.query(`ALTER TABLE staff_reviews ADD COLUMN IF NOT EXISTS follow_up_complaint_id UUID`);
  await db.query(`DROP INDEX IF EXISTS uniq_review_per_booking`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_review_per_booking_staff
    ON staff_reviews(booking_id, client_profile_id, staff_profile_id)
    WHERE booking_id IS NOT NULL AND deleted_at IS NULL
  `);

  // One row per review request sent (resends add rows, so history is kept).
  await db.query(`
    CREATE TABLE IF NOT EXISTS review_requests (
      request_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id),
      client_profile_id UUID NOT NULL REFERENCES client_profiles(client_profile_id),
      channel VARCHAR(20) NOT NULL DEFAULT 'WHATSAPP',
      status VARCHAR(12) NOT NULL,
      error TEXT,
      review_id UUID REFERENCES staff_reviews(review_id) ON DELETE SET NULL,
      sent_by UUID REFERENCES users(user_id),
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      source VARCHAR(12) NOT NULL DEFAULT 'MANUAL'
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_review_requests_slot ON review_requests(booking_id, staff_profile_id)`);

  // =========================================================
  // BULK DATA MIGRATION (spreadsheet import of legacy staff/clients/bookings)
  // onboarding_status flags a record created via bulk import that is still
  // missing fields the admin hasn't collected yet ('PENDING_MIGRATION'),
  // distinct from staff_profiles.verification_status (NIC verification).
  // =========================================================

  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS onboarding_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS onboarding_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'`);

  // Audit/display only — the raw legacy overdue figure carried over from the
  // old system for a client, does not participate in any balance calculation
  // (the actual balance is fed via the transactions ledger, see bulkImportController).
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS legacy_opening_balance NUMERIC(12,2)`);

  // Tags rows created by a given spreadsheet upload for later troubleshooting.
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS import_batch_id UUID`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS import_batch_id UUID`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS import_batches (
      import_batch_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      uploaded_by UUID REFERENCES users(user_id),
      original_filename TEXT,
      row_summary JSONB,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // CORPORATE_PROXY clients (a company, billed via a proxy contact) can be created
  // before the company's actual contact person is known — mobile_number can no
  // longer be a hard requirement at account-creation time. A plain UNIQUE
  // constraint treats NULLs as distinct, so multiple contact-less accounts can
  // coexist safely.
  await db.query(`ALTER TABLE users ALTER COLUMN mobile_number DROP NOT NULL`);

  // =========================================================
  // RECRUITER CREDITING
  // Recruiters are internal_staff (role 'RECRUITER'). Mirrors the salesperson
  // crediting pattern exactly, at the staff-hire level instead of the
  // booking/registration level: crediting is permanent (staff_recruited_count),
  // the "current" recruiter is a switchable pointer via is_current/is_origin.
  // See services/recruiterService.js.
  // =========================================================

  await db.query(`
    ALTER TABLE internal_staff
    ADD COLUMN IF NOT EXISTS staff_recruited_count INTEGER NOT NULL DEFAULT 0
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_recruiter_assignments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      staff_profile_id UUID NOT NULL REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
      recruiter_id UUID NOT NULL REFERENCES internal_staff(id),
      is_current BOOLEAN NOT NULL DEFAULT TRUE,
      is_origin BOOLEAN NOT NULL DEFAULT FALSE,
      action VARCHAR(20) NOT NULL DEFAULT 'CREDITED',
      switch_reason TEXT,
      assigned_by UUID REFERENCES users(user_id),
      assigned_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_recruiter_one_current
    ON staff_recruiter_assignments(staff_profile_id) WHERE is_current
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_recruiter_one_origin
    ON staff_recruiter_assignments(staff_profile_id) WHERE is_origin
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_recruiter_recruiter
    ON staff_recruiter_assignments(recruiter_id)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_recruiter_staff
    ON staff_recruiter_assignments(staff_profile_id)
  `);

  // =========================================================
  // VENDORS — external suppliers a product can be sourced from, and
  // recurring-expense payees (utilities etc.) treated the same way.
  // vendor_bills/vendor_bill_payments mirrors invoices/invoice_payments:
  // one "amount owed" header row + N payment rows, each optionally linked
  // to a bank_account_id/transaction_id. Vendor balances are computed live
  // from these, never stored (same approach as bank_accounts).
  // =========================================================

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE vendor_type_enum AS ENUM ('SUPPLIER', 'UTILITY', 'OTHER');
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE vendor_bill_source_enum AS ENUM ('PRODUCT_SALE', 'RENTAL', 'UTILITY', 'OTHER');
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      CREATE TYPE vendor_bill_status_enum AS ENUM ('UNPAID', 'PARTIALLY_PAID', 'PAID');
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS vendors (
      vendor_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      vendor_type vendor_type_enum NOT NULL DEFAULT 'SUPPLIER',
      contact_person VARCHAR(255),
      phone VARCHAR(50),
      email VARCHAR(255),
      address TEXT,
      notes TEXT,
      is_active BOOLEAN DEFAULT true,
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Nullable — a product with no vendor_id is sourced from in-house stock.
  await db.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS vendor_id UUID REFERENCES vendors(vendor_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_products_vendor_id ON products(vendor_id)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS vendor_bills (
      vendor_bill_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      vendor_id UUID NOT NULL REFERENCES vendors(vendor_id),
      source_type vendor_bill_source_enum NOT NULL,
      product_id UUID REFERENCES products(product_id),
      reference_id UUID,
      amount NUMERIC(12,2) NOT NULL,
      description TEXT,
      status vendor_bill_status_enum NOT NULL DEFAULT 'UNPAID',
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_vendor_bills_vendor_id ON vendor_bills(vendor_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_vendor_bills_reference_id ON vendor_bills(reference_id)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS vendor_bill_payments (
      vendor_bill_payment_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      vendor_bill_id UUID NOT NULL REFERENCES vendor_bills(vendor_bill_id) ON DELETE CASCADE,
      transaction_id UUID REFERENCES transactions(transaction_id),
      amount NUMERIC(12,2) NOT NULL,
      payment_method VARCHAR(50),
      bank_account_id UUID REFERENCES bank_accounts(account_id),
      cheque_number VARCHAR(50),
      cheque_date DATE,
      reference_number VARCHAR(100),
      notes TEXT,
      verified_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_vendor_bill_payments_vendor_bill_id ON vendor_bill_payments(vendor_bill_id);
  `);

  await db.query(`ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'VENDOR_PAYMENT'`);

  // =========================================================
  // DAY REVOKE (admin correction of a wrongly auto-paid/invoiced LIVE_IN day)
  // salary_status/status gain an application-level 'REVOKED' value on top of
  // the existing PENDING/PAID/SKIPPED and PENDING/INVOICED/SKIPPED sets — no
  // enum change needed since both columns are plain VARCHAR. The original
  // AUTO row is never mutated beyond these audit columns; the actual money
  // reversal is a second linked transaction (see billingService.js).
  // =========================================================

  await db.query(`ALTER TABLE staff_daily_attendance ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE staff_daily_attendance ADD COLUMN IF NOT EXISTS revoked_by_user_id UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE staff_daily_attendance ADD COLUMN IF NOT EXISTS revoked_by_name VARCHAR(255)`);
  await db.query(`ALTER TABLE staff_daily_attendance ADD COLUMN IF NOT EXISTS revoke_reason TEXT`);
  await db.query(`ALTER TABLE staff_daily_attendance ADD COLUMN IF NOT EXISTS reversal_transaction_id UUID REFERENCES transactions(transaction_id)`);

  // =========================================================
  // SIMPLIFIED ATTENDANCE MARKING (flat present/absent mark for non-boundary
  // days, plus admin exception reasons) — attendance_status distinguishes a
  // flat PRESENT mark (no in/out time, salary decided off the flat daily_rate)
  // from the existing timed rows (still required on a booking-start/end day)
  // and from the exception statuses ON_LEAVE / LEFT_WITHOUT_NOTICE, which
  // behave like ABSENT (salary_status SKIPPED) but carry a distinct, admin-
  // supplied reason. leave_request_id optionally links an ON_LEAVE row to a
  // real staff_leave_requests entry.
  // =========================================================
  await db.query(`ALTER TABLE staff_daily_attendance ADD COLUMN IF NOT EXISTS attendance_status VARCHAR(20) NOT NULL DEFAULT 'PRESENT'`);
  await db.query(`ALTER TABLE staff_daily_attendance ADD COLUMN IF NOT EXISTS leave_request_id UUID REFERENCES staff_leave_requests(leave_id)`);

  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS revoked_by_user_id UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS revoked_by_name VARCHAR(255)`);
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS revoke_reason TEXT`);
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS reversal_transaction_id UUID REFERENCES transactions(transaction_id)`);

  // Which of the 3 settlement choices the admin picked when revoking this day's
  // invoice — WALLET_REFUND (nets against this booking, default), BANK_REFUND
  // (nets against this booking too, but money is returned to the client outside
  // the system), or NO_REFUND (write-off, no offsetting transaction at all).
  // Null for rows that were never revoked, or were revoked before this column existed.
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS settlement_action VARCHAR(20)`);

  // =========================================================
  // HOSPITALIZATION STATUS (per-booking — patient may be admitted mid-booking)
  // =========================================================

  await db.query(`
    ALTER TABLE bookings
    ADD COLUMN IF NOT EXISTS is_hospitalized BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS hospital_name VARCHAR(255)
  `);

  // Per-day history of hospitalization periods so the care timeline can mark exactly
  // which days the patient was hospitalized. bookings.is_hospitalized/hospital_name
  // above remain the current-state convenience columns; this table is the source of
  // truth for date ranges. ended_date IS NULL means the period is still open (ongoing).
  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_hospitalizations (
      hospitalization_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      hospital_name VARCHAR(255),
      started_date DATE NOT NULL,
      ended_date DATE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_hospitalizations_booking_id ON booking_hospitalizations(booking_id);
  `);

  // =========================================================
  // INTERNAL STAFF SALARY
  // Monthly salary sheets for office/back-office staff (internal_staff),
  // separate from the field-staff wallet/payout system. EPF (8% employee /
  // 12% employer) and ETF (3% employer) are togglable per staff (persistent
  // default here, overridable per sheet). Allowances/deductions are reusable
  // named presets; the sheet stores a label/amount snapshot per line item so
  // later preset renames don't rewrite history. Sales commission is a fully
  // manual amount (see client_salesperson_assignments/booking_salesperson_
  // assignments for the underlying attribution data shown to the admin).
  // =========================================================

  await db.query(`
    ALTER TABLE internal_staff
    ADD COLUMN IF NOT EXISTS epf_applicable BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS etf_applicable BOOLEAN NOT NULL DEFAULT true
  `);

  await db.query(`
    ALTER TABLE transactions
    ADD COLUMN IF NOT EXISTS internal_staff_id UUID REFERENCES internal_staff(id)
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff_salary_presets (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      type VARCHAR(10) NOT NULL CHECK (type IN ('ALLOWANCE', 'DEDUCTION')),
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_internal_salary_presets_unique
    ON internal_staff_salary_presets (type, lower(name));
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff_salary_sheets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      staff_id UUID NOT NULL REFERENCES internal_staff(id),
      month VARCHAR(7) NOT NULL,
      basic_salary NUMERIC(12,2) NOT NULL DEFAULT 0,
      epf_employee_applicable BOOLEAN NOT NULL DEFAULT true,
      etf_employer_applicable BOOLEAN NOT NULL DEFAULT true,
      epf_employee_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      epf_employer_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      etf_employer_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      gross_earnings NUMERIC(12,2) NOT NULL DEFAULT 0,
      total_deductions NUMERIC(12,2) NOT NULL DEFAULT 0,
      net_payable NUMERIC(12,2) NOT NULL DEFAULT 0,
      status VARCHAR(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'FINALIZED')),
      transaction_id UUID REFERENCES transactions(transaction_id),
      pdf_url TEXT,
      notes TEXT,
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      finalized_at TIMESTAMP WITH TIME ZONE
    );
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_internal_salary_sheets_staff_month
    ON internal_staff_salary_sheets (staff_id, month);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff_salary_line_items (
      id SERIAL PRIMARY KEY,
      sheet_id UUID NOT NULL REFERENCES internal_staff_salary_sheets(id) ON DELETE CASCADE,
      item_type VARCHAR(10) NOT NULL CHECK (item_type IN ('ALLOWANCE', 'DEDUCTION')),
      preset_id INTEGER REFERENCES internal_staff_salary_presets(id),
      label VARCHAR(150) NOT NULL,
      amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_internal_salary_line_items_sheet
    ON internal_staff_salary_line_items(sheet_id);
  `);

  // Client-identity fields captured on a proxy service request when the staff
  // member registers a brand-new (not-yet-existing) client, so that a full
  // client_profiles record (not just a bare name + phone) can be created at
  // booking-conversion time.
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS payer_email VARCHAR(255)`);
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS payer_gender gender_enum`);
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS client_type client_type_enum DEFAULT 'INDIVIDUAL'`);
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS company_name VARCHAR(150)`);
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS honorific VARCHAR(10)`);

  // =========================================================
  // SEED DEFAULT PRESET ITEMS
  // =========================================================
  // STAFF LANGUAGES & YOUTUBE LINKS
  // languages: spoken languages selected from a static frontend list (no
  // separate lookup table, since the list never needs admin management).
  // youtube_links: admin-only video links shown on the public profile;
  // staff themselves cannot add these.
  // =========================================================

  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS languages TEXT[] DEFAULT '{}'`);
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS youtube_links TEXT[] DEFAULT '{}'`);
  await db.query(`ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS languages TEXT[] DEFAULT '{}'`);

  // =========================================================
  // SECONDARY PHONE NUMBERS
  // Extra contact numbers for a staff member, stored E.164-normalized (same
  // shape as users.mobile_number). These are contact-only: the primary number
  // on users.mobile_number remains the login identity and the UNIQUE one, so
  // secondary numbers are deliberately not constrained and may be shared
  // (e.g. a household landline listed by two staff members).
  // =========================================================

  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS secondary_phone_numbers TEXT[] DEFAULT '{}'`);
  await db.query(`ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS secondary_phone_numbers TEXT[] DEFAULT '{}'`);

  // Admin switch to lock a staff member out of the staff dashboard (/services/*)
  // without deactivating the whole user account (which would also block a
  // dual-role client login and hide them from bookings).
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS portal_access_disabled BOOLEAN NOT NULL DEFAULT false`);

  // Admin opt-in for showing a staff profile on the public site (landing page
  // "Meet our staff" + /services/view-staff). Off by default: nobody is public
  // until an admin explicitly selects them.
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS show_on_public_site BOOLEAN NOT NULL DEFAULT false`);

  // =========================================================
  // PER-BOOKING WALLET EARMARKING
  // Service-charge money lives in the shared client_profiles.wallet_balance and
  // is only drawn onto a booking when a day/shift is actually invoiced (see
  // services/walletService.js). wallet_earmarked records how much of that shared
  // balance was funded for THIS booking and hasn't been consumed yet — it is the
  // amount the admin is asked to settle when a booking ends early.
  //
  // Invariant: for any client, SUM(wallet_earmarked) over their non-closed
  // bookings <= client_profiles.wallet_balance. The remainder is "unearmarked"
  // (overpayments, and deliberate top-ups the admin allocated to the wallet).
  // =========================================================

  await db.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS wallet_earmarked NUMERIC(12,2) NOT NULL DEFAULT 0`);

  // Audit trail linking a WALLET_TOPUP credit back to the booking it was funding.
  // Deliberately NOT transactions.booking_id: that column is summed as "total paid"
  // by getBookingFinancialTotals (services/bookingSettlement.js) and by a dozen
  // inline copies of the same SQL — including billingService.checkAndFlagBookingOverdue,
  // which excludes no categories at all — so stamping booking_id on a WALLET_TOPUP
  // row would double-count the money in every one of them. Nothing existing reads
  // this new column, so it carries the attribution with no blast radius.
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS earmarked_booking_id UUID REFERENCES bookings(booking_id)`);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_transactions_earmarked_booking_id
      ON transactions(earmarked_booking_id) WHERE earmarked_booking_id IS NOT NULL
  `);

  // Settlement of an early-ended booking's unused earmark. CLIENT_REFUND is real
  // cash leaving for a bank refund; SETTLEMENT_FORFEITURE is money the client
  // forfeited, recognised as company income. Both must also be classified in
  // utils/transactionFlow.js (IN/OUT) and financesController's P&L groupings,
  // or they stay NEUTRAL and never appear in any report.
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'CLIENT_REFUND';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'SETTLEMENT_FORFEITURE';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  // ── Wallet adjustments and the wallet audit trail ─────────────────────────────
  // client_profiles.wallet_balance is a running figure that several code paths (and,
  // occasionally, a person with database access) nudge up and down; the ledger is the
  // only record of why. Two additions make any drift traceable:
  //
  //  1. WALLET_ADJUSTMENT — a NEUTRAL ledger category (not cash in, not a charge; see
  //     services/walletLedger.js) for money the wallet holds that no other entry
  //     explains, e.g. a prepayment carried over from a hard-deleted booking.
  //  2. client_wallet_movements — a row for EVERY change to the stored balance, written
  //     by a database trigger so it also catches scripts and manual edits. changed_at
  //     is the transaction's start time, which is the same instant the ledger rows
  //     posted in that transaction carry, so a movement can be paired with its entry;
  //     a movement with no matching entry is a change the ledger never heard about.
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'WALLET_ADJUSTMENT';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS client_wallet_movements (
      movement_id      BIGSERIAL PRIMARY KEY,
      client_id        UUID NOT NULL REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      kind             VARCHAR(12) NOT NULL DEFAULT 'CHANGE',   -- BASELINE | CHANGE
      old_balance      NUMERIC(12,2),
      new_balance      NUMERIC(12,2) NOT NULL,
      delta            NUMERIC(12,2) NOT NULL,
      changed_at       TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      recorded_at      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
      db_user          TEXT DEFAULT current_user,
      application_name TEXT DEFAULT current_setting('application_name', true)
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_client_wallet_movements_client
    ON client_wallet_movements(client_id, movement_id);
  `);

  await db.query(`
    CREATE OR REPLACE FUNCTION log_client_wallet_change() RETURNS trigger AS $fn$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        IF COALESCE(NEW.wallet_balance, 0) <> 0 THEN
          INSERT INTO client_wallet_movements (client_id, old_balance, new_balance, delta)
          VALUES (NEW.client_profile_id, 0, NEW.wallet_balance, NEW.wallet_balance);
        END IF;
      ELSIF COALESCE(OLD.wallet_balance, 0) IS DISTINCT FROM COALESCE(NEW.wallet_balance, 0) THEN
        INSERT INTO client_wallet_movements (client_id, old_balance, new_balance, delta)
        VALUES (NEW.client_profile_id, COALESCE(OLD.wallet_balance, 0), COALESCE(NEW.wallet_balance, 0),
                COALESCE(NEW.wallet_balance, 0) - COALESCE(OLD.wallet_balance, 0));
      END IF;
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql;
  `);
  await db.query(`DROP TRIGGER IF EXISTS trg_log_client_wallet_change ON client_profiles`);
  await db.query(`
    CREATE TRIGGER trg_log_client_wallet_change
    AFTER INSERT OR UPDATE OF wallet_balance ON client_profiles
    FOR EACH ROW EXECUTE FUNCTION log_client_wallet_change()
  `);

  // Whatever each wallet held when auditing began. Everything before this moment has
  // no per-change record, so it is the one figure the page can only take on trust.
  await db.query(`
    INSERT INTO client_wallet_movements (client_id, kind, old_balance, new_balance, delta, changed_at)
    SELECT cp.client_profile_id, 'BASELINE', 0, cp.wallet_balance, cp.wallet_balance, now()
    FROM client_profiles cp
    WHERE COALESCE(cp.wallet_balance, 0) <> 0
      AND NOT EXISTS (SELECT 1 FROM client_wallet_movements m WHERE m.client_id = cp.client_profile_id)
  `);

  // =========================================================
  // OVERDUE INVOICES
  // Generic ledger of "invoiced but not yet paid" amounts, shared across every
  // invoice-producing flow in the system (currently just registration fees —
  // see clientController.sendRegFeeInvoice). source_type/source_id point at
  // whichever concrete invoice row generated this entry (e.g.
  // client_reg_fee_invoices.invoice_id for REGISTRATION_FEE), so future
  // sources (daily/product/combined invoices) can plug in without a schema
  // change. A row is created the moment an invoice is sent and flipped to
  // RESOLVED the moment that specific obligation is paid/waived — see
  // services/overdueInvoices.js.
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS overdue_invoices (
      overdue_invoice_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      client_id UUID NOT NULL REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      source_type VARCHAR(30) NOT NULL,
      source_id UUID,
      invoice_code VARCHAR(50),
      amount NUMERIC(12,2) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'OVERDUE',
      resolution VARCHAR(20),
      invoiced_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      resolved_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_overdue_invoices_client_id
    ON overdue_invoices(client_id);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_overdue_invoices_status
    ON overdue_invoices(status) WHERE status = 'OVERDUE';
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_overdue_invoices_source
    ON overdue_invoices(source_type, source_id);
  `);

  // Emergency contact(s) for the care recipient, captured at proxy service
  // request creation time. Mirrors patient_profiles' emergency_contact_name/
  // emergency_contact_number pattern (TEXT so multiple contacts can be
  // " | "-joined, same as AddCareProfileDrawer's serializeEmergencyContacts)
  // and is carried over to the patient_profiles row created at
  // booking-conversion time for a brand-new care profile.
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS emergency_contact_name TEXT`);
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS emergency_contact_number TEXT`);

  // =========================================================
  // FRONTDESK CASH REGISTER
  // One shared till per business day. A session is opened with a cash float and
  // closed against a counted total; ledger rows taken at the desk are stamped with
  // the session they belong to (transactions.register_session_id) so the day's
  // entries, per-method totals and expected cash can all be derived from the
  // existing transactions ledger rather than a parallel one.
  // =========================================================
  await db.query(`
    CREATE TABLE IF NOT EXISTS cash_register_sessions (
      session_id          UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      business_date       DATE NOT NULL UNIQUE,
      status              VARCHAR(10) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
      opening_float       NUMERIC(12,2) NOT NULL DEFAULT 0,
      suggested_float     NUMERIC(12,2),
      opening_float_note  TEXT,
      opened_by           UUID REFERENCES users(user_id),
      opened_by_name      VARCHAR(255),
      opened_at           TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      expected_cash       NUMERIC(12,2),
      counted_cash        NUMERIC(12,2),
      variance            NUMERIC(12,2),
      variance_note       TEXT,
      flagged             BOOLEAN NOT NULL DEFAULT FALSE,
      closed_by           UUID REFERENCES users(user_id),
      closed_by_name      VARCHAR(255),
      closed_at           TIMESTAMP WITH TIME ZONE,
      reviewed_by         UUID REFERENCES users(user_id),
      reviewed_by_name    VARCHAR(255),
      reviewed_at         TIMESTAMP WITH TIME ZONE,
      review_note         TEXT,
      reopen_count        INTEGER NOT NULL DEFAULT 0,
      last_reopened_by    UUID REFERENCES users(user_id),
      last_reopened_by_name VARCHAR(255),
      last_reopened_at    TIMESTAMP WITH TIME ZONE,
      last_reopen_reason  TEXT
    );
  `);
  // At most one session can be open at a time - yesterday has to be closed before
  // today's can be opened.
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_cash_register_one_open
    ON cash_register_sessions ((status)) WHERE status = 'OPEN'
  `);

  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS register_session_id UUID REFERENCES cash_register_sessions(session_id)`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS register_cashier_id UUID REFERENCES users(user_id)`);
  // PAYMENT | PETTY_CASH | CLIENT_REFUND | BANKING - what kind of desk entry this is.
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS register_entry_kind VARCHAR(20)`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS register_voided_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS register_voided_by UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS register_void_reason TEXT`);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_transactions_register_session
    ON transactions(register_session_id) WHERE register_session_id IS NOT NULL
  `);
  // A payment taken at the desk is reconciled on its receipt (one receipt = one payment,
  // however many ledger lines it fans out into). Stamped by receiptService when the
  // request carries a register scope; an edit's replacement receipt inherits both.
  await db.query(`ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS register_session_id UUID REFERENCES cash_register_sessions(session_id)`);
  await db.query(`ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS register_cashier_id UUID REFERENCES users(user_id)`);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_payment_receipts_register_session
    ON payment_receipts(register_session_id) WHERE register_session_id IS NOT NULL
  `);

  // Audit trail of everything that happens to a session (open, close, reopen,
  // review, entry void/edit) so a manager can reconstruct the day.
  await db.query(`
    CREATE TABLE IF NOT EXISTS cash_register_events (
      event_id      UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      session_id    UUID NOT NULL REFERENCES cash_register_sessions(session_id) ON DELETE CASCADE,
      event_type    VARCHAR(30) NOT NULL,
      actor_id      UUID REFERENCES users(user_id),
      actor_name    VARCHAR(255),
      details       JSONB NOT NULL DEFAULT '{}',
      created_at    TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_cash_register_events_session ON cash_register_events(session_id, created_at)`);

  // =========================================================
  // Secondary phone numbers: TEXT[] -> JSONB, so each entry can optionally
  // carry a name (e.g. "Son - Kasun") for numbers that aren't the person's
  // own. Existing plain-string entries are wrapped as {number, name: ''}.
  // =========================================================
  await migrateSecondaryPhonesToJsonb('client_profiles');
  await migrateSecondaryPhonesToJsonb('staff_profiles');
  await migrateSecondaryPhonesToJsonb('staff_applications');

  // =========================================================
  // AMOUNT CORRECTIONS
  // Restates the figure on a day that was already decided — a salary already
  // PAID, or a client invoice already INVOICED — when the amount itself was
  // wrong (e.g. the nightly cron billed at the wrong rate for a week).
  //
  // Deliberately NOT the same thing as revoking a day (dailyAttendanceController
  // .revokeDays): a revoke says the day should never have been charged/paid at
  // all, hands the money back under a settlement choice, and gives the client
  // the day back. A correction says the day was right and only the number was
  // wrong, so the day stays PAID/INVOICED and only the DIFFERENCE moves.
  //
  // Corrections post a delta rather than reversing and re-charging, because
  // reverseServiceInvoice credits the full invoice back to the client's wallet
  // regardless of how much was ever drawn from it, and its amount_paid
  // decrement is overwritten by drawWalletForBooking's recompute — both of
  // which would corrupt the numbers on a reverse-then-recharge cycle.
  //
  // A day may be corrected repeatedly; every pass appends a row here, so the
  // reconciliation invariant is:
  //   row.amount == original transaction + SUM(corrections.delta_amount)
  // where, for corrections applied in place (applied_in_place, added below), the
  // delta is already folded into the original transaction's amount and its
  // original_amount holds the figure first posted.
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS booking_amount_corrections (
      correction_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      booking_id UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      target_type VARCHAR(10) NOT NULL CHECK (target_type IN ('SALARY', 'INVOICE')),
      attendance_id UUID REFERENCES staff_daily_attendance(attendance_id),
      daily_invoice_id UUID REFERENCES booking_daily_invoices(daily_invoice_id),
      service_date DATE NOT NULL,
      old_amount NUMERIC(12,2) NOT NULL,
      new_amount NUMERIC(12,2) NOT NULL,
      delta_amount NUMERIC(12,2) NOT NULL,
      adjustment_transaction_id UUID REFERENCES transactions(transaction_id),
      reason TEXT NOT NULL,
      corrected_by UUID REFERENCES users(user_id),
      corrected_by_name VARCHAR(255),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_amount_corrections_booking_id
    ON booking_amount_corrections(booking_id);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_amount_corrections_service_date
    ON booking_amount_corrections(booking_id, service_date);
  `);

  // Cheap "this day was corrected" marker for the timeline/day modal, so the
  // common render path doesn't have to join booking_amount_corrections.
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS corrected_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE staff_daily_attendance ADD COLUMN IF NOT EXISTS corrected_at TIMESTAMP WITH TIME ZONE`);

  // ── Day-based staff payouts ─────────────────────────────────────────────────
  // A credited day (salary_status PAID) is "unsettled" until a payout covers it.
  //   paid_out_at          — when the day was settled (NULL = still owed)
  //   paid_out_payout_id   — the payout that settled it (NULL for legacy days)
  //   paid_out_legacy      — settled by the one-time backfill of payouts made before
  //                          payouts were tied to days (see services/staffPayoutDays.js)
  // staff_payout_lines holds the extra lines of a payout (bonus / deduction /
  // rounding / balance brought forward); amount is signed (+ adds to the payout).
  {
    // staff_payout_lines is created LAST, after the backfill succeeds, so it doubles as the
    // "already done" marker: a failed or timed-out backfill is retried on the next run.
    const backfillDone = (await db.query(`SELECT to_regclass('staff_payout_lines') AS t`)).rows[0].t !== null;

    await db.query(`
      ALTER TABLE staff_daily_attendance
      ADD COLUMN IF NOT EXISTS paid_out_payout_id UUID REFERENCES staff_payments_tracking(staff_payment_id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS paid_out_at TIMESTAMP WITH TIME ZONE,
      ADD COLUMN IF NOT EXISTS paid_out_legacy BOOLEAN NOT NULL DEFAULT false
    `);
    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_staff_attendance_unsettled
      ON staff_daily_attendance (staff_profile_id, service_date) WHERE paid_out_at IS NULL
    `);
    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_staff_attendance_paid_out_payout
      ON staff_daily_attendance (paid_out_payout_id) WHERE paid_out_payout_id IS NOT NULL
    `);
    // First run only: mark each staff member's oldest credited days as settled, up to
    // what has already been taken off their balance. Any remainder shows up live as
    // the "balance brought forward" line in the payout drawer.
    if (!backfillDone) {
      const { backfillSettledDays } = require('./services/staffPayoutDays');
      const settled = await backfillSettledDays(db);
      console.log(`Day-based payouts: marked ${settled} credited days as already paid (legacy backfill)`);
    }

    await db.query(`
      CREATE TABLE IF NOT EXISTS staff_payout_lines (
        line_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
        staff_payment_id UUID NOT NULL REFERENCES staff_payments_tracking(staff_payment_id) ON DELETE CASCADE,
        kind VARCHAR(12) NOT NULL,
        amount NUMERIC(12,2) NOT NULL,
        reason TEXT,
        transaction_id UUID,
        voided_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_staff_payout_lines_payment ON staff_payout_lines (staff_payment_id)`);
  }

  // Salary month on payouts / bonuses / deductions / advances (services/salaryMonth.js).
  {
    const { ensureSalaryMonth } = require('./services/salaryMonth');
    const added = await ensureSalaryMonth(db);
    if (added.length) console.log(`Salary month added to: ${added.join(', ')}`);
  }

  // How much of each staff advance each payout has taken off (see services/staffPayoutDays.js).
  {
    const { ensureAdvanceRecoveries } = require('./services/staffPayoutDays');
    const marked = await ensureAdvanceRecoveries(db);
    if (marked !== null) console.log(`Advance recoveries: marked ${marked} earlier advances as already recovered`);
  }

  // ── In-place amount edits on the ledger ──────────────────────────────────────
  // Amount corrections now restate the day's ORIGINAL transaction instead of
  // appending a separate adjustment row, so the ledger shows one line per day at
  // its correct figure. These columns are the visible "this was edited" marker:
  // original_amount is the figure first posted (set once, on the first edit) and
  // the edited_* fields describe the most recent edit. The full edit-by-edit
  // history stays in booking_amount_corrections (adjustment_transaction_id points
  // at the edited row). Corrections made before this change remain as separate
  // adjustment rows and carry no marker.
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS original_amount NUMERIC(12,2)`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS edited_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS edited_by UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS edited_by_name VARCHAR(255)`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS edit_reason TEXT`);
  await db.query(`ALTER TABLE transactions ADD COLUMN IF NOT EXISTS edit_count INTEGER NOT NULL DEFAULT 0`);
  // true = adjustment_transaction_id is the day's own (edited) row; false = a
  // separate delta row (pre-in-place corrections, or a day with no linked row).
  await db.query(`ALTER TABLE booking_amount_corrections ADD COLUMN IF NOT EXISTS applied_in_place BOOLEAN NOT NULL DEFAULT false`);

  // Day-row lookups for the latest correction (invoice lists, day modal).
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_amount_corrections_daily_invoice_id
    ON booking_amount_corrections(daily_invoice_id);
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_amount_corrections_attendance_id
    ON booking_amount_corrections(attendance_id);
  `);

  // Same "Edited" marker on the other invoice documents a client can be billed
  // with — product/rental and extra-charge invoices, registration-fee invoices,
  // and the combined quotation invoice (on quotations; its amount column is
  // total_amount, and original_amount there is the service quote's own total).
  // See services/invoiceAmountEdits.js.
  for (const table of ['invoices', 'client_reg_fee_invoices', 'quotations']) {
    await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS original_amount NUMERIC(12,2)`);
    await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS edited_at TIMESTAMP WITH TIME ZONE`);
    await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS edited_by UUID REFERENCES users(user_id)`);
    await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS edited_by_name VARCHAR(255)`);
    await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS edit_reason TEXT`);
    await db.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS edit_count INTEGER NOT NULL DEFAULT 0`);
  }

  // ── Per-staff client invoicing on a LIVE_IN mid-swap day ────────────────────
  // A day with 2+ concurrently active assignments (outgoing staff not yet closed
  // out) has always billed the client as one lump amount for the whole day. This
  // lets the admin split that into one invoice line per assignment instead —
  // mirrors shift_slot_id's existing "one row per unit of the day" pattern above,
  // just keyed by assignment instead of by shift.
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS assignment_id UUID REFERENCES booking_staff_assignments(assignment_id)`);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_booking_daily_invoices_assignment_id
    ON booking_daily_invoices(assignment_id);
  `);

  // A second charge for a day on which an extra staff member was on duty (see
  // services/logoutDateCorrection.js) — marks it apart from a day billed twice by mistake.
  await db.query(`ALTER TABLE booking_daily_invoices ADD COLUMN IF NOT EXISTS is_additional BOOLEAN NOT NULL DEFAULT FALSE`);

  // uniq_daily_invoice_no_slot (the ordinary one-row-per-day case) must now also
  // exclude assignment-scoped rows, or the first per-assignment insert on a day
  // would collide with it (assignment_id didn't exist when that index was defined,
  // so every existing row already satisfies "assignment_id IS NULL" here for free).
  await db.query(`DROP INDEX IF EXISTS uniq_daily_invoice_no_slot`);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_daily_invoice_no_slot
      ON booking_daily_invoices (booking_id, service_date)
      WHERE shift_slot_id IS NULL AND assignment_id IS NULL
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_daily_invoice_with_assignment
      ON booking_daily_invoices (booking_id, service_date, assignment_id)
      WHERE assignment_id IS NOT NULL
  `);

  // =========================================================
  // ADMIN-INITIATED STAFF LEAVE + EARLY RETURN ("report back")
  // source distinguishes a leave the staff member requested themselves from
  // one an admin logged directly on their behalf (admin-logged leaves are
  // auto-approved — there's no one else to approve them). actual_return_date
  // is set when an admin reports the staff member back before the originally
  // approved end_date; NULL means the leave is expected to run its full course.
  // =========================================================
  await db.query(`ALTER TABLE staff_leave_requests ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'STAFF'`);
  await db.query(`ALTER TABLE staff_leave_requests ADD COLUMN IF NOT EXISTS created_by_user_id UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE staff_leave_requests ADD COLUMN IF NOT EXISTS created_by_name TEXT`);
  await db.query(`ALTER TABLE staff_leave_requests ADD COLUMN IF NOT EXISTS actual_return_date DATE`);
  await db.query(`ALTER TABLE staff_leave_requests ADD COLUMN IF NOT EXISTS returned_by_user_id UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE staff_leave_requests ADD COLUMN IF NOT EXISTS returned_by_name TEXT`);
  await db.query(`ALTER TABLE staff_leave_requests ADD COLUMN IF NOT EXISTS returned_at TIMESTAMP WITH TIME ZONE`);

  // Why the staff dashboard is locked, so an automatic lock (leave expired without the
  // staff member being reported back) can be undone on report-back without touching a
  // lock an admin applied by hand. NULL when access is enabled.
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS portal_access_disabled_reason VARCHAR(30)`);
  await db.query(`UPDATE staff_profiles SET portal_access_disabled_reason = 'MANUAL' WHERE portal_access_disabled = true AND portal_access_disabled_reason IS NULL`);

  // expiry_handled_at marks a leave whose expiry the staff-leave cron has already
  // processed. On first creation every leave that has ALREADY expired is stamped as
  // handled, so old leaves (which predate report-back) don't mass-disable staff the
  // first time the cron runs. Guarded on the column not existing so a later restart
  // can't silently swallow a freshly expired leave.
  const expiryCol = await db.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'staff_leave_requests' AND column_name = 'expiry_handled_at'`
  );
  if (!expiryCol.rows.length) {
    await db.query(`ALTER TABLE staff_leave_requests ADD COLUMN expiry_handled_at TIMESTAMP WITH TIME ZONE`);
    await db.query(`UPDATE staff_leave_requests SET expiry_handled_at = NOW() WHERE end_date < CURRENT_DATE`);
  }

  // =========================================================
  // INTERNAL STAFF GOALS, PERFORMANCE TIERS & ADVANCES
  // Extends the internal staff salary system (see "INTERNAL STAFF SALARY"
  // above) with a performance-allowance engine and a direct advance-payout
  // mechanism for office staff (separate from staff_advances, which is the
  // field-staff/caregiver wallet advance workflow).
  //
  // internal_staff_goals: an admin-set monthly target for a staff member.
  // Only REGISTRATION_COUNT exists today; goal_type is kept free-text so a
  // second metric can be added later without a migration.
  //
  // internal_staff_performance_tiers: the admin-editable range/reward table
  // used when no goal is active (or the "per-tier" mode is chosen) — e.g.
  // 0-5 registrations = no bonus, 6-10 = Rs.5000, etc. max_count NULL means
  // "and above" (the open-ended top tier).
  //
  // internal_staff_advances: admin hands out an advance directly (no
  // request/approve cycle, unlike staff_advances) against a specific salary
  // month. settled_sheet_id is stamped once a salary sheet has pulled it in
  // as a deduction, so it is never deducted twice.
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff_goals (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      staff_id UUID NOT NULL REFERENCES internal_staff(id) ON DELETE CASCADE,
      month VARCHAR(7),
      goal_type VARCHAR(20) NOT NULL DEFAULT 'REGISTRATION_COUNT',
      target_count INTEGER NOT NULL,
      reward_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      status VARCHAR(12) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ACHIEVED', 'CLOSED')),
      created_by UUID REFERENCES users(user_id),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_internal_staff_goals_staff
    ON internal_staff_goals(staff_id, month);
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff_performance_tiers (
      id SERIAL PRIMARY KEY,
      min_count INTEGER NOT NULL,
      max_count INTEGER,
      reward_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // PAID status: DRAFT → FINALIZED → PAID.
  await db.query(`
    ALTER TABLE internal_staff_salary_sheets
    DROP CONSTRAINT IF EXISTS internal_staff_salary_sheets_status_check
  `);
  await db.query(`
    ALTER TABLE internal_staff_salary_sheets
    ADD CONSTRAINT internal_staff_salary_sheets_status_check CHECK (status IN ('DRAFT', 'FINALIZED', 'PAID'))
  `);
  await db.query(`
    ALTER TABLE internal_staff_salary_sheets
    ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS registration_commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS goal_reward_amount NUMERIC(12,2) NOT NULL DEFAULT 0
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS internal_staff_advances (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      staff_id UUID NOT NULL REFERENCES internal_staff(id) ON DELETE CASCADE,
      amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      reason TEXT,
      month VARCHAR(7) NOT NULL,
      status VARCHAR(12) NOT NULL DEFAULT 'GIVEN' CHECK (status IN ('GIVEN', 'SETTLED')),
      transaction_id UUID REFERENCES transactions(transaction_id),
      given_by UUID REFERENCES users(user_id),
      given_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      settled_sheet_id UUID REFERENCES internal_staff_salary_sheets(id)
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_internal_staff_advances_staff_month
    ON internal_staff_advances(staff_id, month);
  `);

  await db.query(`
    ALTER TABLE internal_staff_salary_sheets
    ADD COLUMN IF NOT EXISTS performance_allowance_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS performance_allowance_mode VARCHAR(16) NOT NULL DEFAULT 'NONE'
      CHECK (performance_allowance_mode IN ('NONE', 'GOAL', 'TIER', 'PER_REGISTRATION', 'BOTH')),
    ADD COLUMN IF NOT EXISTS advances_deducted NUMERIC(12,2) NOT NULL DEFAULT 0
  `);

  // ADD COLUMN IF NOT EXISTS above is a no-op on databases that already have the
  // column, so widen the mode CHECK explicitly (idempotent) to allow the newer
  // PER_REGISTRATION / BOTH values.
  await db.query(`
    ALTER TABLE internal_staff_salary_sheets
    DROP CONSTRAINT IF EXISTS internal_staff_salary_sheets_performance_allowance_mode_check
  `);
  await db.query(`
    ALTER TABLE internal_staff_salary_sheets
    ADD CONSTRAINT internal_staff_salary_sheets_performance_allowance_mode_check
    CHECK (performance_allowance_mode IN ('NONE', 'GOAL', 'TIER', 'PER_REGISTRATION', 'BOTH'))
  `);
  await db.query(`
    ALTER TABLE internal_staff_salary_sheets
    ALTER COLUMN performance_allowance_mode TYPE VARCHAR(16)
  `);

  // =========================================================
  // RECRUITMENTS: dates, salary link and pay. See services/recruiterService.js.
  // =========================================================
  await db.query(`
    ALTER TABLE staff_recruiter_assignments
    ADD COLUMN IF NOT EXISTS recruited_on DATE,
    ADD COLUMN IF NOT EXISTS source VARCHAR(12),
    ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS settled_sheet_id UUID REFERENCES internal_staff_salary_sheets(id) ON DELETE SET NULL
  `);
  await db.query(`
    UPDATE staff_recruiter_assignments sra
    SET recruited_on = COALESCE(sra.recruited_on, (sp.created_at AT TIME ZONE 'Asia/Colombo')::date),
        source = COALESCE(sra.source, ${require('./services/recruiterService').SOURCE_SQL})
    FROM staff_profiles sp
    WHERE sp.staff_profile_id = sra.staff_profile_id AND (sra.recruited_on IS NULL OR sra.source IS NULL)
  `);
  await db.query(`
    ALTER TABLE staff_recruiter_assignments
    ALTER COLUMN recruited_on SET DEFAULT (NOW() AT TIME ZONE 'Asia/Colombo')::date,
    ALTER COLUMN recruited_on SET NOT NULL
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_staff_recruiter_period
    ON staff_recruiter_assignments(recruiter_id, recruited_on) WHERE is_current
  `);
  // Recruits counted before records existed. Worked out once, when the column is first added.
  const legacyRecruitCol = await db.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'internal_staff' AND column_name = 'legacy_recruited_count'`
  );
  if (!legacyRecruitCol.rows.length) {
    await db.query(`
      ALTER TABLE internal_staff ADD COLUMN legacy_recruited_count INTEGER NOT NULL DEFAULT 0;
      UPDATE internal_staff s SET legacy_recruited_count = GREATEST(0, s.staff_recruited_count - (
        SELECT COUNT(*) FROM staff_recruiter_assignments a WHERE a.recruiter_id = s.id AND a.is_origin));
    `);
  }
  await db.query(`
    ALTER TABLE internal_staff_salary_sheets
    ADD COLUMN IF NOT EXISTS recruitment_pay_mode VARCHAR(12) NOT NULL DEFAULT 'NONE'
      CHECK (recruitment_pay_mode IN ('NONE', 'PER_RECRUIT', 'GOAL', 'BOTH')),
    ADD COLUMN IF NOT EXISTS recruitment_commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS recruitment_goal_amount NUMERIC(12,2) NOT NULL DEFAULT 0
  `);

  // Per-registration commission: the admin can set how much the internal
  // staff member personally earns for having brought in this specific
  // registration — separate from credited_amount (the client's registration
  // fee, used for company-side sales reporting). Summed across a staff
  // member's registrations for a given month, this is the "PER_REGISTRATION"
  // performance allowance mode's source amount (see internalStaffSalaryController.
  // resolvePerformanceAllowance).
  await db.query(`
    ALTER TABLE client_salesperson_assignments
    ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(12,2) NOT NULL DEFAULT 0
  `);

  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'INTERNAL_STAFF_ADVANCE';
    EXCEPTION WHEN duplicate_object THEN NULL; END $$;
  `);

  // =========================================================
  // COORDINATOR LOCKING (proxy-created records)
  // A proxy-mode-created service request / booking / client / care profile is
  // "owned" by exactly one internal staff member (the coordinator) — enforced
  // in authMiddleware.requireOwnCoordinatorRecord. coordinator_staff_id on
  // client_profiles / bookings is a denormalized "current owner" pointer kept
  // in sync with client_salesperson_assignments / booking_salesperson_
  // assignments (the existing, history-tracked sales-crediting tables);
  // service_requests / patient_profiles have no such history table, so they
  // just carry the column directly.
  // =========================================================

  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS coordinator_staff_id UUID REFERENCES internal_staff(id)`);
  // How the request was entered: CLIENT = public/client portal, PROXY = admin proxy mode.
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS entered_via VARCHAR(10) NOT NULL DEFAULT 'CLIENT'`);
  await db.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS coordinator_staff_id UUID REFERENCES internal_staff(id)`);
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS coordinator_staff_id UUID REFERENCES internal_staff(id)`);
  await db.query(`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS coordinator_staff_id UUID REFERENCES internal_staff(id)`);

  await db.query(`CREATE INDEX IF NOT EXISTS idx_service_requests_coordinator ON service_requests(coordinator_staff_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_bookings_coordinator ON bookings(coordinator_staff_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_client_profiles_coordinator ON client_profiles(coordinator_staff_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_patient_profiles_coordinator ON patient_profiles(coordinator_staff_id)`);

  // =========================================================
  // SRI LANKA CITIES (staff location master list)
  // Staff/applicants used to type their city as free text (staff_profiles.location,
  // staff_applications.location), which can't drive a staff map. sl_cities is a
  // curated master list (province > district > city, with coordinates); staff now
  // point at it through city_id. The free-text `location` column is kept and is
  // written with the chosen city's name so every existing read of `location`
  // (lists, documents, change requests) keeps working. Rows created before this
  // list existed have city_id NULL until they are matched in a follow-up backfill.
  // Seed data: backend/data/sriLankaLocations.json (GeoNames, CC BY 4.0).
  // =========================================================

  await db.query(`
    CREATE TABLE IF NOT EXISTS sl_cities (
      city_id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      district VARCHAR(50) NOT NULL,
      province VARCHAR(50) NOT NULL,
      latitude NUMERIC(8,5) NOT NULL,
      longitude NUMERIC(8,5) NOT NULL,
      is_district_hq BOOLEAN NOT NULL DEFAULT false,
      is_active BOOLEAN NOT NULL DEFAULT true,
      UNIQUE (name, district)
    );
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_sl_cities_district ON sl_cities(district)`);
  await db.query(`ALTER TABLE staff_profiles ADD COLUMN IF NOT EXISTS city_id INTEGER REFERENCES sl_cities(city_id)`);
  await db.query(`ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS city_id INTEGER REFERENCES sl_cities(city_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_staff_profiles_city ON staff_profiles(city_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_staff_applications_city ON staff_applications(city_id)`);

  // Clients (incl. walk-in customers, who are registered as full client_profiles rows)
  // get the same city reference. Unlike staff there is no legacy free-text city
  // column - primary_address stays the street-level address. pending_registrations
  // carries the city between sign-up and OTP verification.
  await db.query(`ALTER TABLE client_profiles ADD COLUMN IF NOT EXISTS city_id INTEGER REFERENCES sl_cities(city_id)`);
  await db.query(`ALTER TABLE pending_registrations ADD COLUMN IF NOT EXISTS city_id INTEGER REFERENCES sl_cities(city_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_client_profiles_city ON client_profiles(city_id)`);

  // Priority Membership (public "register" on /priority-membership) is just a
  // registration-fee lead: a service_requests row with service_type =
  // 'PRIORITY_MEMBERSHIP'. Guests verify their mobile by OTP first; this table
  // holds those one-off codes (one live row per mobile). The guest's city rides
  // on the request so the client profile created at payment time can use it.
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS city_id INTEGER REFERENCES sl_cities(city_id)`);
  // Hospital Care requests: the hospital the patient is admitted at
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS hospital_name VARCHAR(255)`);
  // Optional end date the client asked for on the public booking forms
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS requested_end_date DATE`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS priority_membership_otps (
      mobile_number VARCHAR(20) PRIMARY KEY,
      otp_code      VARCHAR(10) NOT NULL,
      expires_at    TIMESTAMPTZ NOT NULL,
      attempts      INTEGER NOT NULL DEFAULT 0,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // OTP proof for guests submitting a public service request with a number that already belongs to a client
  await db.query(`
    CREATE TABLE IF NOT EXISTS service_request_otps (
      mobile_number VARCHAR(20) PRIMARY KEY,
      otp_code      VARCHAR(10) NOT NULL,
      expires_at    TIMESTAMPTZ NOT NULL,
      attempts      INTEGER NOT NULL DEFAULT 0,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await seedSriLankaCities();

  // =========================================================

  await seedPerformanceTiers();

  await seedQuotePresetItems();

  // =========================================================
  // SEED DEFAULT SUPER ADMIN USER
  // =========================================================

  await seedDefaultAdminUser();

  // =========================================================
  // SEED PETTY CASH ACCOUNT
  // =========================================================

  await seedPettyCashAccount();

  // Key/value system settings (messaging on/off switches, etc.)
  await db.query(`
    CREATE TABLE IF NOT EXISTS system_settings (
      setting_key VARCHAR(100) PRIMARY KEY,
      setting_value JSONB NOT NULL,
      updated_by UUID,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // One-time: the Statement of Accounts moved to the Zoho Books convention (owing = positive, wallet
  // draws no longer counted as payments; see services/statementLedger.js). Re-state the totals kept
  // on every saved statement with the new rules, and drop stored PDF links (they are the old format
  // and old figures; opening a statement always regenerates it now).
  try {
    const done = await db.query(`SELECT 1 FROM system_settings WHERE setting_key = 'statement_zoho_format_v1'`);
    if (!done.rows.length) {
      const { getClientStatementData } = require('./services/statementLedger');
      const saved = await db.query(
        `SELECT statement_id, client_id, period_start::text AS ps, period_end::text AS pe FROM saved_statements`
      );
      let restated = 0;
      for (const row of saved.rows) {
        try {
          const st = await getClientStatementData(row.client_id, row.ps, row.pe);
          await db.query(
            `UPDATE saved_statements SET opening_balance = $2, total_invoiced = $3, total_paid = $4, balance_due = $5, pdf_url = NULL
             WHERE statement_id = $1`,
            [row.statement_id, st.opening, st.invoiced, st.paid, st.balance]
          );
          restated++;
        } catch (err) {
          console.error(`Statement restate skipped for ${row.statement_id}:`, err.message);
        }
      }
      await db.query(
        `INSERT INTO system_settings (setting_key, setting_value) VALUES ('statement_zoho_format_v1', 'true'::jsonb)
         ON CONFLICT (setting_key) DO NOTHING`
      );
      console.log(`Restated ${restated}/${saved.rows.length} saved statements to the new format`);
    }
  } catch (err) {
    console.error('Saved-statement restate failed (non-fatal):', err.message);
  }

  // WhatsApp inbox: one conversation per phone number, plus every message in or out.
  // contact_type/contact_id link a number back to a client / staff / applicant when one matches.
  // last_inbound_at drives Meta's 24-hour window for free-form replies.
  await db.query(`
    CREATE TABLE IF NOT EXISTS wa_conversations (
      conversation_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      phone_e164 VARCHAR(20) NOT NULL UNIQUE,
      contact_type VARCHAR(20) NOT NULL DEFAULT 'UNKNOWN',
      contact_id UUID,
      display_name VARCHAR(255),
      wa_profile_name VARCHAR(255),
      last_message_at TIMESTAMP WITH TIME ZONE,
      last_message_preview TEXT,
      last_inbound_at TIMESTAMP WITH TIME ZONE,
      unread_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`ALTER TABLE wa_conversations ADD COLUMN IF NOT EXISTS last_message_direction VARCHAR(3)`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS wa_messages (
      message_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      conversation_id UUID NOT NULL REFERENCES wa_conversations(conversation_id) ON DELETE CASCADE,
      wamid VARCHAR(255) UNIQUE,
      direction VARCHAR(3) NOT NULL CHECK (direction IN ('IN', 'OUT')),
      msg_type VARCHAR(20) NOT NULL,
      body TEXT,
      template_name VARCHAR(100),
      template_params JSONB,
      media_id VARCHAR(100),
      media_url TEXT,
      media_mime VARCHAR(100),
      media_filename VARCHAR(255),
      status VARCHAR(15) NOT NULL DEFAULT 'sent',
      error_code VARCHAR(20),
      error_message TEXT,
      sent_by_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      status_updated_at TIMESTAMP WITH TIME ZONE
    );
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_wa_messages_conversation
    ON wa_messages (conversation_id, created_at DESC)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_wa_conversations_last_message
    ON wa_conversations (last_message_at DESC NULLS LAST)
  `);

  // Managed documents: the fixed PDFs the system sends out (contractor agreement, ...),
  // editable from the admin panel. One current file per document_key, plus full history.
  await db.query(`
    CREATE TABLE IF NOT EXISTS managed_documents (
      document_key VARCHAR(60) PRIMARY KEY,
      title VARCHAR(150) NOT NULL,
      description TEXT,
      audience VARCHAR(30) NOT NULL,
      language VARCHAR(10),
      sent_via TEXT,
      file_url TEXT NOT NULL,
      file_name VARCHAR(200) NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_by UUID,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS managed_document_versions (
      id SERIAL PRIMARY KEY,
      document_key VARCHAR(60) NOT NULL REFERENCES managed_documents(document_key) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      file_url TEXT NOT NULL,
      file_name VARCHAR(200) NOT NULL,
      note TEXT,
      uploaded_by UUID,
      uploaded_by_name VARCHAR(150),
      uploaded_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (document_key, version)
    );
  `);
  await db.query(`
    INSERT INTO managed_documents (document_key, title, description, audience, language, sent_via, file_url, file_name, sort_order)
    VALUES
      ('STAFF_AGREEMENT_EN', 'Independent Contractor Agreement (English)',
       'Terms & conditions of engagement for service-team staff.', 'STAFF', 'en',
       'WhatsApp when an approved applicant is sent the agreement; linked on the public worker registration page.',
       'https://vcarenursing-files.s3.eu-north-1.amazonaws.com/contracts/VCare_Contractor_Agreement_Final+(1).pdf',
       'VCare_Independent_Contractor_Agreement_English.pdf', 1),
      ('STAFF_AGREEMENT_SI', 'Independent Contractor Agreement (Sinhala)',
       'Sinhala version of the contractor agreement.', 'STAFF', 'si',
       'WhatsApp when an approved applicant is sent the agreement; linked on the public worker registration page.',
       'https://vcarenursing-files.s3.eu-north-1.amazonaws.com/contracts/VCare_Contractor_Agreement_Sinhala+(1).pdf',
       'VCare_Independent_Contractor_Agreement_Sinhala.pdf', 2)
    ON CONFLICT (document_key) DO NOTHING
  `);
  // Website legal documents start with no file (version 0) until an admin uploads the first PDF.
  await db.query(`ALTER TABLE managed_documents ALTER COLUMN file_url DROP NOT NULL`);
  await db.query(`ALTER TABLE managed_documents ALTER COLUMN file_name DROP NOT NULL`);
  await db.query(`
    INSERT INTO managed_documents (document_key, title, description, audience, language, sent_via, file_url, file_name, version, sort_order)
    VALUES
      ('PRIVACY_POLICY', 'Privacy Policy',
       'How VCare collects, uses and protects personal information.', 'PUBLIC', NULL,
       'Linked as "Privacy Policy" in the website footer.', NULL, NULL, 0, 3),
      ('TERMS_OF_SERVICE', 'Terms of Service',
       'The terms that apply to everyone using the VCare website and services.', 'PUBLIC', NULL,
       'Linked as "Terms of Service" in the website footer.', NULL, NULL, 0, 4)
    ON CONFLICT (document_key) DO NOTHING
  `);
  await db.query(`
    INSERT INTO managed_document_versions (document_key, version, file_url, file_name, note, uploaded_by_name)
    SELECT document_key, 1, file_url, file_name, 'Original file', 'System'
    FROM managed_documents
    WHERE file_url IS NOT NULL
    ON CONFLICT (document_key, version) DO NOTHING
  `);

  // Success stories: admin-authored articles / YouTube videos shown on the public site.
  // content_html is sanitised server-side before it is stored. featured_order only matters
  // while is_featured is true (lower = earlier in the landing-page carousel).
  await db.query(`
    CREATE TABLE IF NOT EXISTS success_stories (
      story_id SERIAL PRIMARY KEY,
      title VARCHAR(200) NOT NULL,
      slug VARCHAR(220) NOT NULL UNIQUE,
      summary TEXT,
      cover_image_url TEXT,
      youtube_video_id VARCHAR(20),
      content_html TEXT,
      person_name VARCHAR(150),
      display_date DATE,
      status VARCHAR(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PUBLISHED')),
      is_archived BOOLEAN NOT NULL DEFAULT false,
      is_featured BOOLEAN NOT NULL DEFAULT false,
      featured_order INTEGER NOT NULL DEFAULT 0,
      published_at TIMESTAMP WITH TIME ZONE,
      created_by UUID,
      updated_by UUID,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_success_stories_public ON success_stories (status, is_archived, display_date DESC)`);

  // Care profiles can carry an optional honorific too (existing rows stay NULL).
  await db.query(`ALTER TABLE patient_profiles ADD COLUMN IF NOT EXISTS honorific VARCHAR(10)`);
  // ...and a service request records the care recipient's honorific (distinct from the client's own
  // `honorific` column) so it carries onto the care profile created when the request is converted.
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS patient_honorific VARCHAR(10)`);
  // Which internal staff member keyed in a proxy-mode request ("Received via" shows their name). Separate from
  // coordinator_staff_id (the salesperson), which can later be reassigned. Existing proxy rows: best available
  // answer is their current salesperson, which was the creator until now.
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS entered_by_staff_id UUID REFERENCES internal_staff(id) ON DELETE SET NULL`);
  await db.query(`UPDATE service_requests SET entered_by_staff_id = coordinator_staff_id WHERE entered_via = 'PROXY' AND entered_by_staff_id IS NULL AND coordinator_staff_id IS NOT NULL`);

  // Honorifics stay canonical in the database itself (Mr. not Mr, Dr. not Doc): normalises existing
  // rows once and installs a trigger on every table with an honorific column. See utils/honorificSql.js.
  for (const stmt of require('./utils/honorificSql').statements) {
    await db.query(stmt);
  }

  // Admin global search: trigram indexes so partial/fuzzy matches on names, codes and phones stay
  // fast as tables grow. pg_trgm needs CREATE EXTENSION rights; if the DB role lacks them we log
  // and carry on - the search endpoint still works via plain ILIKE, just without index support.
  try {
    await db.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
    const trgm = (name, table, expr) =>
      db.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} USING gin ((${expr}) gin_trgm_ops)`);
    const digits = (col) => `regexp_replace(COALESCE(${col}, ''), '\\D', '', 'g')`;
    await Promise.all([
      trgm('trgm_client_name', 'client_profiles', `lower(COALESCE(full_name, ''))`),
      trgm('trgm_client_code', 'client_profiles', `lower(COALESCE(client_code, ''))`),
      trgm('trgm_staff_name', 'staff_profiles', `lower(COALESCE(full_name, ''))`),
      trgm('trgm_staff_code', 'staff_profiles', `lower(COALESCE(staff_code, ''))`),
      trgm('trgm_user_mobile', 'users', digits('mobile_number')),
      trgm('trgm_patient_name', 'patient_profiles', `lower(COALESCE(full_name, ''))`),
      trgm('trgm_booking_code', 'bookings', `lower(COALESCE(booking_code, ''))`),
      trgm('trgm_invoice_code', 'invoices', `lower(COALESCE(invoice_code, ''))`),
      trgm('trgm_internal_staff_name', 'internal_staff', `lower(COALESCE(full_name, ''))`),
      trgm('trgm_vendor_name', 'vendors', `lower(COALESCE(name, ''))`),
      trgm('trgm_product_name', 'products', `lower(COALESCE(name, ''))`),
    ]);
  } catch (error) {
    console.error('Skipping trigram search indexes (pg_trgm unavailable):', error.message);
  }

  // Product and rental invoices on the client ledger (services/invoiceCharges.js).
  // Each chargeable invoice posts one PRODUCT_INVOICE DEBIT so it counts in Total
  // Invoiced and appears on statements; invoices.booking_id ties an invoice (e.g. a
  // booking's transport charge) to a booking so its charge counts on that booking.
  await db.query(`
    DO $$ BEGIN
      ALTER TYPE transaction_category ADD VALUE IF NOT EXISTS 'PRODUCT_INVOICE';
    EXCEPTION
      WHEN duplicate_object THEN null;
    END $$;
  `);
  await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS booking_id UUID REFERENCES bookings(booking_id) ON DELETE SET NULL`);
  await db.query(`ALTER TABLE invoices ADD COLUMN IF NOT EXISTS charge_transaction_id UUID REFERENCES transactions(transaction_id) ON DELETE SET NULL`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_invoices_booking ON invoices(booking_id) WHERE booking_id IS NOT NULL`);
  // Deleting an invoice (booking hard-delete, removed custom charge, any script) takes
  // its ledger charge with it, so Total Invoiced never keeps a charge for an invoice
  // that no longer exists.
  await db.query(`
    CREATE OR REPLACE FUNCTION invoice_charge_cleanup() RETURNS trigger AS $$
    BEGIN
      IF OLD.charge_transaction_id IS NOT NULL THEN
        DELETE FROM transactions WHERE transaction_id = OLD.charge_transaction_id;
      END IF;
      RETURN OLD;
    END;
    $$ LANGUAGE plpgsql
  `);
  await db.query(`DROP TRIGGER IF EXISTS trg_invoice_charge_cleanup ON invoices`);
  await db.query(`
    CREATE TRIGGER trg_invoice_charge_cleanup
    AFTER DELETE ON invoices
    FOR EACH ROW EXECUTE PROCEDURE invoice_charge_cleanup()
  `);

  // Ledger health check (services/ledgerHealth.js): a read-only nightly audit of the books.
  // One row per run, and one row per distinct problem (identified by `fingerprint`) so a problem
  // that persists is tracked across runs, can be acknowledged with a note, and is marked
  // resolved when a later run no longer sees it.
  await db.query(`
    CREATE TABLE IF NOT EXISTS ledger_health_runs (
      run_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      started_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      finished_at TIMESTAMP WITH TIME ZONE,
      status VARCHAR(12) NOT NULL DEFAULT 'RUNNING',
      trigger_source VARCHAR(10) NOT NULL DEFAULT 'CRON',
      triggered_by UUID REFERENCES users(user_id) ON DELETE SET NULL,
      error_count INTEGER DEFAULT 0,
      warning_count INTEGER DEFAULT 0,
      new_error_count INTEGER DEFAULT 0,
      duration_ms INTEGER,
      notes TEXT
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS ledger_health_findings (
      finding_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      check_key VARCHAR(60) NOT NULL,
      severity VARCHAR(8) NOT NULL,
      entity_type VARCHAR(30),
      entity_id TEXT,
      entity_label TEXT,
      client_id UUID,
      booking_id UUID,
      amount NUMERIC(12,2),
      title TEXT NOT NULL,
      detail TEXT,
      first_seen_run UUID REFERENCES ledger_health_runs(run_id) ON DELETE SET NULL,
      first_seen_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      last_seen_run UUID REFERENCES ledger_health_runs(run_id) ON DELETE SET NULL,
      last_seen_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      resolved_at TIMESTAMP WITH TIME ZONE,
      acknowledged_at TIMESTAMP WITH TIME ZONE,
      acknowledged_by UUID REFERENCES users(user_id) ON DELETE SET NULL,
      acknowledged_by_name TEXT,
      acknowledge_note TEXT
    )
  `);
  await db.query(`ALTER TABLE ledger_health_findings ADD COLUMN IF NOT EXISTS link_path TEXT`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_ledger_health_findings_open ON ledger_health_findings(severity, last_seen_at DESC) WHERE resolved_at IS NULL`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_ledger_health_findings_check ON ledger_health_findings(check_key)`);

  // =========================================================
  // CLIENT COMPLAINTS (see PLAN_complaints.md)
  // =========================================================
  // complaints ............ one row per complaint; status + SLA + outcome live here
  // complaint_messages .... the timeline: client replies, admin replies, internal notes, system events
  // complaint_attachments . S3 files on a complaint (internal ones never reach the client)
  // complaint_actions ..... corrective actions taken for a complaint (swap, revoke, credit, ...)
  // staff_disciplinary_records . warnings for care staff OR internal staff, optionally from a complaint
  await db.query(`CREATE SEQUENCE IF NOT EXISTS complaint_code_seq`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS complaints (
      complaint_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      complaint_code       VARCHAR(15) UNIQUE NOT NULL
                           DEFAULT 'CP-' || LPAD(nextval('complaint_code_seq')::text, 6, '0'),
      client_profile_id    UUID NOT NULL REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      category             VARCHAR(30) NOT NULL,
      subcategory          VARCHAR(40),
      subject              VARCHAR(200) NOT NULL,
      description          TEXT NOT NULL,
      priority             VARCHAR(10) NOT NULL DEFAULT 'NORMAL'
                           CHECK (priority IN ('LOW','NORMAL','HIGH','URGENT')),
      status               VARCHAR(15) NOT NULL DEFAULT 'OPEN'
                           CHECK (status IN ('OPEN','IN_REVIEW','ESCALATED','RESOLVED','REJECTED','CLOSED')),
      source               VARCHAR(20) NOT NULL DEFAULT 'CLIENT_PORTAL'
                           CHECK (source IN ('CLIENT_PORTAL','ADMIN_ON_BEHALF')),
      received_via         VARCHAR(15),
      preferred_contact    VARCHAR(10) CHECK (preferred_contact IN ('PHONE','WHATSAPP','EMAIL')),

      booking_id           UUID REFERENCES bookings(booking_id) ON DELETE SET NULL,
      staff_profile_id     UUID REFERENCES staff_profiles(staff_profile_id) ON DELETE SET NULL,
      internal_staff_id    UUID REFERENCES internal_staff(id) ON DELETE SET NULL,
      invoice_kind         VARCHAR(20) CHECK (invoice_kind IN ('DAILY','INVOICE','REG_FEE')),
      invoice_ref_id       UUID,
      quote_id             UUID REFERENCES quotations(quote_id) ON DELETE SET NULL,
      product_id           UUID REFERENCES products(product_id) ON DELETE SET NULL,
      rental_agreement_id  UUID REFERENCES rental_agreements(rental_agreement_id) ON DELETE SET NULL,

      assigned_to_user_id  UUID REFERENCES users(user_id) ON DELETE SET NULL,
      escalated_to_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL,
      sla_due_at           TIMESTAMP WITH TIME ZONE NOT NULL,
      first_response_at    TIMESTAMP WITH TIME ZONE,
      overdue_notified_at  TIMESTAMP WITH TIME ZONE,

      resolution_outcome   VARCHAR(20) CHECK (resolution_outcome IN ('UPHELD','PARTIALLY_UPHELD','NOT_UPHELD')),
      resolution_summary   TEXT,
      rejection_reason     TEXT,
      resolved_at          TIMESTAMP WITH TIME ZONE,
      resolved_by_user_id  UUID REFERENCES users(user_id) ON DELETE SET NULL,
      client_satisfied     BOOLEAN,
      reopen_count         INTEGER NOT NULL DEFAULT 0,
      closed_at            TIMESTAMP WITH TIME ZONE,

      created_by_user_id   UUID REFERENCES users(user_id) ON DELETE SET NULL,
      created_at           TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at           TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_complaints_status_sla ON complaints(status, sla_due_at)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_complaints_client ON complaints(client_profile_id, created_at DESC)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_complaints_staff ON complaints(staff_profile_id) WHERE staff_profile_id IS NOT NULL`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_complaints_internal_staff ON complaints(internal_staff_id) WHERE internal_staff_id IS NOT NULL`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_complaints_booking ON complaints(booking_id) WHERE booking_id IS NOT NULL`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_complaints_assignee ON complaints(assigned_to_user_id) WHERE assigned_to_user_id IS NOT NULL`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS complaint_messages (
      message_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      complaint_id    UUID NOT NULL REFERENCES complaints(complaint_id) ON DELETE CASCADE,
      kind            VARCHAR(15) NOT NULL
                      CHECK (kind IN ('CLIENT_REPLY','ADMIN_REPLY','INTERNAL_NOTE','SYSTEM')),
      body            TEXT NOT NULL,
      client_body     TEXT,          -- SYSTEM rows: softened wording shown to the client (NULL = hidden from client)
      author_user_id  UUID REFERENCES users(user_id) ON DELETE SET NULL,
      author_name     VARCHAR(255),
      created_at      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_complaint_messages_complaint ON complaint_messages(complaint_id, created_at)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS complaint_attachments (
      attachment_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      complaint_id        UUID NOT NULL REFERENCES complaints(complaint_id) ON DELETE CASCADE,
      message_id          UUID REFERENCES complaint_messages(message_id) ON DELETE CASCADE,
      file_url            TEXT NOT NULL,
      file_name           VARCHAR(255),
      mime_type           VARCHAR(100),
      is_internal         BOOLEAN NOT NULL DEFAULT FALSE,
      uploaded_by_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL,
      created_at          TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_complaint_attachments_complaint ON complaint_attachments(complaint_id)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS complaint_actions (
      action_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      complaint_id         UUID NOT NULL REFERENCES complaints(complaint_id) ON DELETE CASCADE,
      action_type          VARCHAR(40) NOT NULL,
      entity_type          VARCHAR(40),
      entity_id            VARCHAR(64),
      summary              TEXT NOT NULL,
      amount               NUMERIC(12,2),
      performed_by_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL,
      performed_by_name    VARCHAR(255),
      created_at           TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_complaint_actions_complaint ON complaint_actions(complaint_id, created_at)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_disciplinary_records (
      record_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      staff_profile_id   UUID REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
      internal_staff_id  UUID REFERENCES internal_staff(id) ON DELETE CASCADE,
      complaint_id       UUID REFERENCES complaints(complaint_id) ON DELETE SET NULL,
      level              VARCHAR(10) NOT NULL CHECK (level IN ('NOTE','VERBAL','WRITTEN','FINAL')),
      reason             TEXT NOT NULL,
      issued_by_user_id  UUID REFERENCES users(user_id) ON DELETE SET NULL,
      issued_by_name     VARCHAR(255),
      created_at         TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (staff_profile_id IS NOT NULL OR internal_staff_id IS NOT NULL)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_disciplinary_staff ON staff_disciplinary_records(staff_profile_id) WHERE staff_profile_id IS NOT NULL`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_disciplinary_internal ON staff_disciplinary_records(internal_staff_id) WHERE internal_staff_id IS NOT NULL`);

  // Complaint timing settings — only inserted when missing, so admin edits survive re-runs.
  await db.query(`
    INSERT INTO system_settings (setting_key, setting_value) VALUES
      ('complaint_sla_hours_urgent', '4'::jsonb),
      ('complaint_sla_hours_high', '24'::jsonb),
      ('complaint_sla_hours_normal', '72'::jsonb),
      ('complaint_sla_hours_low', '120'::jsonb),
      ('complaint_reopen_window_days', '7'::jsonb),
      ('complaint_auto_close_days', '7'::jsonb)
    ON CONFLICT (setting_key) DO NOTHING
  `);

  // Temporary "statement sent" ticks on the Client Management list — one row per
  // ticked client, shared by all staff. Reset = delete every row.
  await db.query(`
    CREATE TABLE IF NOT EXISTS client_statement_ticks (
      client_profile_id  UUID PRIMARY KEY REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      ticked_by_user_id  UUID REFERENCES users(user_id) ON DELETE SET NULL,
      ticked_at          TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await migrateComplianceDocuments();

  await migrateApplicationBankDetails();

  await migrateBookingQuotations();

  console.log('Migration completed successfully!');
}

// Quotations raised directly against an ongoing booking (quote_purpose = 'BOOKING'). They have no
// service request, so quote_parties gives every quotation the same "who is this for" columns a
// service request would: queries join the view instead of service_requests.
async function migrateBookingQuotations() {
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS quote_purpose VARCHAR(20) NOT NULL DEFAULT 'REQUEST'`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS bill_products_now BOOLEAN NOT NULL DEFAULT false`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS rate_applied_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE quotations ADD COLUMN IF NOT EXISTS rate_applied_by UUID REFERENCES users(user_id) ON DELETE SET NULL`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS quote_wallet_applications (
      application_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      quote_id            UUID NOT NULL REFERENCES quotations(quote_id) ON DELETE CASCADE,
      booking_id          UUID NOT NULL REFERENCES bookings(booking_id) ON DELETE CASCADE,
      client_id           UUID NOT NULL REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      amount              NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      from_unreserved     NUMERIC(12,2) NOT NULL DEFAULT 0,
      from_other_bookings NUMERIC(12,2) NOT NULL DEFAULT 0,
      source_breakdown    JSONB NOT NULL DEFAULT '[]'::jsonb,
      reason              TEXT,
      applied_by          UUID REFERENCES users(user_id) ON DELETE SET NULL,
      applied_at          TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_quote_wallet_applications_quote ON quote_wallet_applications(quote_id)`);
  await db.query(`DROP VIEW IF EXISTS quote_parties`);
  await db.query(`
    CREATE VIEW quote_parties AS
    SELECT q.quote_id, sr.request_id, sr.client_id, sr.payer_name, sr.payer_mobile, sr.patient_id, sr.patient_name,
           sr.service_type::text AS service_type, sr.service_model::text AS service_model,
           sr.status::text AS status, sr.active_quote_id, sr.service_request_code, sr.created_at
    FROM quotations q
    JOIN service_requests sr ON sr.request_id = q.request_id
    UNION ALL
    SELECT q.quote_id, NULL::uuid, q.client_id,
           CASE WHEN cp.display_name_source = 'COMPANY_NAME' AND NULLIF(cp.company_name, '') IS NOT NULL
                THEN cp.company_name ELSE cp.full_name END,
           u.mobile_number, b.patient_id, pp.full_name,
           b.service_type::text, b.service_model::text,
           NULL::text, NULL::uuid, NULL, q.created_at
    FROM quotations q
    JOIN bookings b ON b.booking_id = q.booking_id
    JOIN client_profiles cp ON cp.client_profile_id = q.client_id
    LEFT JOIN users u ON u.user_id = cp.user_id
    LEFT JOIN patient_profiles pp ON pp.patient_id = b.patient_id
    WHERE q.request_id IS NULL AND q.quote_purpose = 'BOOKING' AND q.quote_type = 'SERVICE'
  `);

  // One definition of "salary earned" (reversals netted, day worked) — see services/salaryLedger.js.
  await db.query(require('./services/salaryLedger').SALARY_LEDGER_VIEW_SQL);
}

// Upserts the curated city list. Idempotent: re-running refreshes name/coordinates
// but never touches is_active, so a city an admin later switches off stays off.
async function seedSriLankaCities() {
  try {
    const { cities } = require('./data/sriLankaLocations.json');
    await db.query(
      `INSERT INTO sl_cities (name, district, province, latitude, longitude, is_district_hq)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::numeric[], $5::numeric[], $6::boolean[])
       ON CONFLICT (name, district) DO UPDATE SET
         province = EXCLUDED.province,
         latitude = EXCLUDED.latitude,
         longitude = EXCLUDED.longitude,
         is_district_hq = EXCLUDED.is_district_hq`,
      [
        cities.map(c => c.name),
        cities.map(c => c.district),
        cities.map(c => c.province),
        cities.map(c => c.latitude),
        cities.map(c => c.longitude),
        cities.map(c => c.isDistrictHq),
      ]
    );
    console.log(`Seeded/updated ${cities.length} Sri Lanka cities`);
  } catch (error) {
    console.error('Error seeding Sri Lanka cities:', error.message);
    // Don't fail migration if seeding fails
  }
}

async function seedPettyCashAccount() {
  try {
    const existing = await db.query('SELECT account_id FROM bank_accounts WHERE is_petty_cash = true');
    if (existing.rows.length > 0) {
      console.log('Petty cash account already seeded. Skipping...');
      return;
    }

    await db.query(
      `INSERT INTO bank_accounts (
        account_nickname, account_number, account_holder_name, bank_name,
        branch_name, currency, opening_balance, opening_balance_date,
        is_active, is_petty_cash
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_DATE, true, true)`,
      [
        'Petty Cash', 'PETTY-CASH', 'VCare Nursing', 'Internal - Petty Cash',
        null, 'LKR', 0,
      ]
    );

    console.log('Seeded default Petty Cash account (opening balance: 0)');
  } catch (error) {
    console.error('Error seeding petty cash account:', error.message);
    // Don't fail migration if seeding fails
  }
}

async function seedDefaultAdminUser() {
  try {
    const mobileNumber = '0000000000';

    const existing = await db.query('SELECT user_id FROM users WHERE mobile_number = $1', [mobileNumber]);
    if (existing.rows.length > 0) {
      console.log('Default admin user already seeded. Skipping...');
      return;
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash('admin@vcare', salt);

    await db.query(
      `INSERT INTO users (mobile_number, password_hash, is_active, role)
       VALUES ($1, $2, true, ARRAY['SUPER_ADMIN'::user_role_enum])`,
      [mobileNumber, passwordHash]
    );

    console.log('Seeded default SUPER_ADMIN user (mobile_number: 0000000000)');
  } catch (error) {
    console.error('Error seeding default admin user:', error.message);
    // Don't fail migration if seeding fails
  }
}

async function seedPerformanceTiers() {
  try {
    const existing = await db.query('SELECT COUNT(*) FROM internal_staff_performance_tiers');
    if (parseInt(existing.rows[0].count) > 0) {
      console.log('Internal staff performance tiers already seeded. Skipping...');
      return;
    }

    const tiers = [
      { min_count: 0, max_count: 5, reward_amount: 0 },
      { min_count: 6, max_count: 10, reward_amount: 5000 },
      { min_count: 11, max_count: 15, reward_amount: 10000 },
      { min_count: 16, max_count: null, reward_amount: 15000 },
    ];

    for (const tier of tiers) {
      await db.query(
        `INSERT INTO internal_staff_performance_tiers (min_count, max_count, reward_amount) VALUES ($1, $2, $3)`,
        [tier.min_count, tier.max_count, tier.reward_amount]
      );
    }

    console.log(`Seeded ${tiers.length} default internal staff performance tiers`);
  } catch (error) {
    console.error('Error seeding internal staff performance tiers:', error.message);
  }
}

async function seedQuotePresetItems() {
  try {
    // Check if presets already exist
    const existingPresets = await db.query('SELECT COUNT(*) FROM quote_preset_items');
    if (parseInt(existingPresets.rows[0].count) > 0) {
      console.log('Quote preset items already seeded. Skipping...');
      return;
    }

    const presets = [
      {
        name: 'Daily Care Rate',
        item_type: 'CHARGE',
        description: 'Daily nursing/caretaker service rate',
        default_quantity: 7,
        default_unit_price: 0,
        sort_order: 2
      }
    ];

    for (const preset of presets) {
      await db.query(`
        INSERT INTO quote_preset_items 
        (name, item_type, description, default_quantity, default_unit_price, sort_order, is_active)
        VALUES ($1, $2, $3, $4, $5, $6, true)
      `, [preset.name, preset.item_type, preset.description, preset.default_quantity, preset.default_unit_price, preset.sort_order]);
    }

    console.log(`Seeded ${presets.length} default quote preset items`);
  } catch (error) {
    console.error('Error seeding quote preset items:', error.message);
    // Don't fail migration if seeding fails
  }
}

// Multi-page compliance documents (Grama Niladhari report, Police report).
// One compliance_documents row per owner + type, holding the review status; one
// compliance_document_pages row per uploaded file. A document belongs to a staff
// application (uploaded before acceptance), a staff profile, or both (an accepted
// application's documents are linked to the new profile, not copied).
// The old single-file columns staff_profiles.grama_niladhari_url / police_report_url
// are kept but no longer written; their files are moved in here once as page 1,
// awaiting review. See services/complianceDocs.js.
// Bank details entered on the document upload page. Applicants have no staff profile
// yet, so their details are held here and copied into staff_bank_accounts when the
// application is accepted (services/onboardingBank.js).
async function migrateApplicationBankDetails() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_application_bank_details (
      application_id        UUID PRIMARY KEY REFERENCES staff_applications(application_id) ON DELETE CASCADE,
      account_holder_name   VARCHAR(255) NOT NULL,
      bank_name             VARCHAR(100) NOT NULL,
      branch_name           VARCHAR(100),
      branch_code           VARCHAR(3),
      account_number        VARCHAR(50) NOT NULL,
      is_verified           BOOLEAN NOT NULL DEFAULT false,
      verified_at           TIMESTAMP WITH TIME ZONE,
      verified_by_user_id   UUID REFERENCES users(user_id),
      verified_by_name      VARCHAR(255),
      staff_bank_account_id UUID REFERENCES staff_bank_accounts(staff_bank_account_id) ON DELETE SET NULL,
      updated_by_kind       VARCHAR(20),
      created_at            TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at            TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Who marked a staff bank account verified, and when (new "Mark verified" button).
  await db.query(`ALTER TABLE staff_bank_accounts ADD COLUMN IF NOT EXISTS verified_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`ALTER TABLE staff_bank_accounts ADD COLUMN IF NOT EXISTS verified_by_user_id UUID REFERENCES users(user_id)`);
  await db.query(`ALTER TABLE staff_bank_accounts ADD COLUMN IF NOT EXISTS verified_by_name VARCHAR(255)`);
}

async function migrateComplianceDocuments() {
  // Set when the applicant passes OTP verification. The public applicant upload
  // link (keyed on application_id) only works once this is set.
  await db.query(`ALTER TABLE staff_applications ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMP WITH TIME ZONE`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS compliance_documents (
      document_id       UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      doc_type          VARCHAR(30) NOT NULL CHECK (doc_type IN ('GRAMA_NILADHARI', 'POLICE_REPORT')),
      application_id    UUID REFERENCES staff_applications(application_id) ON DELETE SET NULL,
      staff_profile_id  UUID REFERENCES staff_profiles(staff_profile_id) ON DELETE CASCADE,
      status            VARCHAR(20) NOT NULL DEFAULT 'NOT_SUBMITTED'
                        CHECK (status IN ('NOT_SUBMITTED', 'AWAITING_REVIEW', 'VERIFIED', 'REJECTED')),
      rejection_reason  TEXT,
      reviewed_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
      reviewed_by_name  VARCHAR(150),
      reviewed_at       TIMESTAMP WITH TIME ZONE,
      created_at        TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at        TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (application_id IS NOT NULL OR staff_profile_id IS NOT NULL)
    )
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_compliance_doc_profile_type
    ON compliance_documents (staff_profile_id, doc_type) WHERE staff_profile_id IS NOT NULL
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uq_compliance_doc_application_type
    ON compliance_documents (application_id, doc_type) WHERE application_id IS NOT NULL
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS compliance_document_pages (
      page_id              UUID DEFAULT gen_random_uuid() PRIMARY KEY,
      document_id          UUID NOT NULL REFERENCES compliance_documents(document_id) ON DELETE CASCADE,
      file_url             TEXT NOT NULL,
      file_name            VARCHAR(255),
      mime_type            VARCHAR(100),
      size_bytes           INTEGER,
      sort_order           INTEGER NOT NULL DEFAULT 0,
      uploaded_by_kind     VARCHAR(20) NOT NULL CHECK (uploaded_by_kind IN ('APPLICANT', 'STAFF', 'ADMIN', 'LEGACY')),
      uploaded_by_user_id  UUID REFERENCES users(user_id) ON DELETE SET NULL,
      uploaded_by_name     VARCHAR(150),
      uploaded_at          TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      -- Deleting a page only hides it; the row and the S3 file are kept as history.
      deleted_at           TIMESTAMP WITH TIME ZONE,
      deleted_by_kind      VARCHAR(20),
      deleted_by_user_id   UUID REFERENCES users(user_id) ON DELETE SET NULL,
      deleted_by_name      VARCHAR(150)
    )
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS idx_compliance_pages_document
    ON compliance_document_pages (document_id, sort_order) WHERE deleted_at IS NULL
  `);

  // One-off backfill of the legacy single files (idempotent: a document is only
  // created when the profile has none of that type, and a page only when the
  // document has never had any page — so a page deleted later is not re-added).
  for (const [docType, column] of [['GRAMA_NILADHARI', 'grama_niladhari_url'], ['POLICE_REPORT', 'police_report_url']]) {
    await db.query(`
      INSERT INTO compliance_documents (doc_type, staff_profile_id, status)
      SELECT $1::varchar, sp.staff_profile_id, 'AWAITING_REVIEW'
      FROM staff_profiles sp
      WHERE sp.${column} IS NOT NULL AND sp.${column} <> ''
        AND NOT EXISTS (
          SELECT 1 FROM compliance_documents cd
          WHERE cd.staff_profile_id = sp.staff_profile_id AND cd.doc_type = $1::varchar
        )
    `, [docType]);
    await db.query(`
      INSERT INTO compliance_document_pages (document_id, file_url, file_name, sort_order, uploaded_by_kind, uploaded_by_name)
      SELECT cd.document_id, sp.${column}, regexp_replace(sp.${column}, '^.*/', ''), 1, 'LEGACY', 'Earlier upload'
      FROM compliance_documents cd
      JOIN staff_profiles sp ON sp.staff_profile_id = cd.staff_profile_id
      WHERE cd.doc_type = $1::varchar
        AND sp.${column} IS NOT NULL AND sp.${column} <> ''
        AND NOT EXISTS (SELECT 1 FROM compliance_document_pages p WHERE p.document_id = cd.document_id)
    `, [docType]);
  }

  // Staff added to a booking after it was closed (services/closedBookingDays.js). Their days have no
  // in/out times, so the allocation history must not ask for any.
  await db.query(`ALTER TABLE booking_staff_assignments ADD COLUMN IF NOT EXISTS added_after_close BOOLEAN NOT NULL DEFAULT false`);

  // Transport charges waiting for a decision (services/billingApprovals.js), one row per quotation line.
  await db.query(`
    CREATE TABLE IF NOT EXISTS billing_approvals (
      approval_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      kind                VARCHAR(30) NOT NULL CHECK (kind IN ('SECOND_TRANSPORT', 'UNBILLED_AT_CLOSE', 'QUOTED_NOT_USED')),
      status              VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
      line_item_id        UUID NOT NULL UNIQUE REFERENCES quote_line_items(line_item_id) ON DELETE CASCADE,
      quote_id            UUID NOT NULL REFERENCES quotations(quote_id) ON DELETE CASCADE,
      booking_id          UUID REFERENCES bookings(booking_id) ON DELETE CASCADE,
      client_id           UUID REFERENCES client_profiles(client_profile_id) ON DELETE CASCADE,
      amount              NUMERIC(12,2) NOT NULL,
      earlier_invoice_id  UUID REFERENCES invoices(invoice_id) ON DELETE SET NULL,
      quoted_by           UUID REFERENCES users(user_id) ON DELETE SET NULL,
      requested_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
      created_at          TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
      decided_by          UUID REFERENCES users(user_id) ON DELETE SET NULL,
      decided_at          TIMESTAMP WITH TIME ZONE,
      decision_note       TEXT
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_billing_approvals_status ON billing_approvals(status, created_at)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_billing_approvals_quote ON billing_approvals(quote_id)`);

  // Payments the system could not match to anything (services/paymentReviews.js).
  await db.query(`ALTER TABLE client_payment_records ADD COLUMN IF NOT EXISTS review_status VARCHAR(10)`);
  await db.query(`ALTER TABLE client_payment_records ADD COLUMN IF NOT EXISTS review_reason VARCHAR(20)`);
  await db.query(`ALTER TABLE client_payment_records ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(user_id) ON DELETE SET NULL`);
  await db.query(`ALTER TABLE client_payment_records ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP WITH TIME ZONE`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_client_payment_records_review ON client_payment_records(created_at) WHERE review_status = 'PENDING'`);

  // A request copied from one whose care has finished (services/quoteRouting.js).
  await db.query(`ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS continued_from_request_id UUID REFERENCES service_requests(request_id) ON DELETE SET NULL`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_service_requests_continued ON service_requests(continued_from_request_id) WHERE continued_from_request_id IS NOT NULL`);
}

// Run migration if this file is executed directly
if (require.main === module) {
  migrate()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}


module.exports = migrate;