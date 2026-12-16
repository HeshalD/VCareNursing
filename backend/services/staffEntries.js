// Edit / void a single bonus or deduction. The same three balances move together as when it was
// added (current_earnings, staff_wallet, ledger rows). A voided entry's rows are removed, like a
// voided payout's ledger row; the activity log keeps the record and the money statement shows it.
// Advances have their own correct / delete (staffWalletController).
const { toDbMonth } = require('./salaryMonth');
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const fail = (status, message) => Object.assign(new Error(message), { httpStatus: status });
const SIGN = { STAFF_BONUS: 1, STAFF_DEDUCTION: -1 };

async function lockEntry(client, staffProfileId, transactionId) {
  // Profile first: same lock order as payouts.
  const prof = await client.query(`SELECT 1 FROM staff_profiles WHERE staff_profile_id = $1 FOR UPDATE`, [staffProfileId]);
  if (!prof.rows.length) throw fail(404, 'Staff profile not found');
  const res = await client.query(
    `SELECT transaction_id, category::text AS category, amount, notes,
            to_char(created_at AT TIME ZONE 'Asia/Colombo', 'YYYY-MM-DD') AS day,
            to_char(COALESCE(salary_month, date_trunc('month', created_at)::date), 'YYYY-MM') AS month
     FROM transactions
     WHERE transaction_id = $1 AND staff_profile_id = $2 AND category::text IN ('STAFF_BONUS', 'STAFF_DEDUCTION')
     FOR UPDATE`,
    [transactionId, staffProfileId]
  );
  if (!res.rows.length) throw fail(404, 'Entry not found. It may already have been voided.');
  return res.rows[0];
}

/** `effect` is what to add to the staff member's balance. */
async function moveBalance(client, staffProfileId, effect) {
  if (!effect) return;
  await client.query(
    `UPDATE staff_profiles SET current_earnings = COALESCE(current_earnings, 0) + $1 WHERE staff_profile_id = $2`,
    [effect, staffProfileId]
  );
  await client.query(
    `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at) VALUES ($2, $1::numeric, NOW())
     ON CONFLICT (staff_profile_id) DO UPDATE SET balance = staff_wallet.balance + $1::numeric, updated_at = NOW()`,
    [effect, staffProfileId]
  );
}

async function editEntry(client, { staffProfileId, transactionId, amount, date, note, salaryMonth, reason, actor }) {
  const row = await lockEntry(client, staffProfileId, transactionId);
  const sign = SIGN[row.category];
  const newAmount = amount === undefined ? round2(row.amount) : round2(amount);
  if (!(newAmount > 0)) throw fail(400, 'Amount must be greater than zero. To cancel it, void it instead.');
  const newDay = date || row.day;
  const newNote = note === undefined ? row.notes : String(note).trim();
  if (!newNote) throw fail(400, 'A note is required.');
  const delta = round2(newAmount - round2(row.amount));
  const newMonth = salaryMonth && salaryMonth !== row.month ? toDbMonth(salaryMonth) : null;
  if (!delta && newDay === row.day && newNote === row.notes && !newMonth) throw fail(400, 'Nothing changed.');

  await moveBalance(client, staffProfileId, round2(sign * delta));
  const moveDay = (col) => `((($2::date + (${col} AT TIME ZONE 'Asia/Colombo')::time)) AT TIME ZONE 'Asia/Colombo')`;
  await client.query(
    `UPDATE transactions
     SET original_amount = CASE WHEN amount <> $3 THEN COALESCE(original_amount, amount) ELSE original_amount END,
         amount = $3, notes = $4, created_at = ${moveDay('created_at')},
         edited_at = NOW(), edited_by = $5, edited_by_name = $6, edit_reason = $7,
         edit_count = COALESCE(edit_count, 0) + 1
     WHERE transaction_id = $1`,
    [transactionId, newDay, newAmount, newNote, actor.userId, actor.name, reason]
  );
  if (newMonth) await client.query(`UPDATE transactions SET salary_month = $2::date WHERE transaction_id = $1`, [transactionId, newMonth]);
  await client.query(
    `UPDATE staff_wallet_transactions SET amount = $3, created_at = ${moveDay('created_at')}
     WHERE reference_id = $1 AND reason IN ('MANUAL_BONUS', 'MANUAL_DEDUCTION')`,
    [transactionId, newDay, newAmount]
  );
  // Entered on a payout: keep that payout's line in step.
  await client.query(
    `UPDATE staff_payout_lines SET amount = $2 WHERE transaction_id = $1 AND voided_at IS NULL`,
    [transactionId, round2(sign * newAmount)]
  );
  return {
    kind: row.category, old_amount: round2(row.amount), new_amount: newAmount,
    old_date: row.day, new_date: newDay, old_note: row.notes, new_note: newNote, old_month: row.month, new_month: newMonth ? newMonth.slice(0, 7) : row.month,
  };
}

async function voidEntry(client, { staffProfileId, transactionId }) {
  const row = await lockEntry(client, staffProfileId, transactionId);
  await moveBalance(client, staffProfileId, round2(-SIGN[row.category] * row.amount));
  await client.query(
    `UPDATE staff_payout_lines SET voided_at = NOW(), transaction_id = NULL
     WHERE transaction_id = $1 AND voided_at IS NULL`,
    [transactionId]
  );
  await client.query(
    `DELETE FROM staff_wallet_transactions WHERE reference_id = $1 AND reason IN ('MANUAL_BONUS', 'MANUAL_DEDUCTION')`,
    [transactionId]
  );
  await client.query(`DELETE FROM transactions WHERE transaction_id = $1`, [transactionId]);
  return { kind: row.category, amount: round2(row.amount), date: row.day, note: row.notes };
}

module.exports = { editEntry, voidEntry };
