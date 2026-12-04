// Shared helpers for the Staff salaries page and its drawers.

export const money = new Intl.NumberFormat('en-LK', { style: 'currency', currency: 'LKR', maximumFractionDigits: 2 });
export const fmt = (v) => money.format(Number(v || 0));
export const num = (v) => parseFloat(v || 0) || 0;

export const fmtDate = (d) => (d
  ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
  : '—');
export const fmtDateTime = (d) => (d
  ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  : '');

export const METHOD_LABELS = { BANK_TRANSFER: 'Bank Transfer', CASH: 'Cash', CHEQUE: 'Cheque' };

// ─── Period ───────────────────────────────────────────────────────────────────
const pad = (n) => String(n).padStart(2, '0');
export const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fromIso = (s) => new Date(`${s}T00:00:00`);

export const PERIODS = [
  { key: 'this', label: 'This month', short: 'this month' },
  { key: 'prev', label: 'Previous month', short: 'last month' },
  { key: 'year', label: 'This year', short: 'this year' },
  { key: 'all', label: 'All time', short: 'all time' },
  { key: 'custom', label: 'Custom', short: 'this period' },
];

// -> { from, to } as YYYY-MM-DD, or both '' for all time / an unfinished custom range.
export const rangeFor = (period, custom) => {
  const now = new Date();
  if (period === 'this') return { from: isoDay(new Date(now.getFullYear(), now.getMonth(), 1)), to: isoDay(now) };
  if (period === 'prev') {
    return {
      from: isoDay(new Date(now.getFullYear(), now.getMonth() - 1, 1)),
      to: isoDay(new Date(now.getFullYear(), now.getMonth(), 0)),
    };
  }
  if (period === 'year') return { from: `${now.getFullYear()}-01-01`, to: `${now.getFullYear()}-12-31` };
  if (period === 'custom') return { from: custom?.startDate || '', to: custom?.endDate || '' };
  return { from: '', to: '' };
};

export const rangeLabel = (period, { from, to }) => {
  if (period === 'all') return 'All time';
  if (!from || !to) return 'Pick a start and end date';
  return `${fmtDate(`${from}T00:00:00`)} – ${fmtDate(`${to}T00:00:00`)}`;
};

export const periodNote = (period) => (period === 'all'
  ? 'Amount to pay = everything currently owed.'
  : 'Amount to pay = what is still unpaid from earnings recorded in this period (payouts count against the oldest earnings first). Paid = how much of those earnings has been paid, whenever it was paid.');

// Month a payout belongs to, only when the period is exactly one calendar month (used in the notification text).
export const monthYearFor = ({ from, to }) => {
  if (!from || !to) return null;
  const a = fromIso(from);
  const b = fromIso(to);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth()
    ? { year: a.getFullYear(), month: a.getMonth() + 1 }
    : null;
};

// Bank limit for REMARKS is 10 characters.
export const remarksFor = (to) => {
  if (!to) return 'SALARY';
  const d = new Date(`${to}T00:00:00`);
  return `SAL ${d.toLocaleDateString('en-GB', { month: 'short' }).slice(0, 3).toUpperCase()}${String(d.getFullYear()).slice(2)}`;
};

// ─── Staff rows ───────────────────────────────────────────────────────────────
// to_pay_in_period is what the bank file would pay; the pay drawer starts from it.
export const defaultAmount = (s) => {
  const toPay = num(s.to_pay_in_period);
  return toPay > 0 ? toPay : Math.max(num(s.current_earnings), 0);
};

export const categorize = (s) => {
  if (num(s.to_pay_in_period) > 0) return 'out';
  if (num(s.current_earnings) < 0) return 'owe';
  if (num(s.total_earned) > 0) return 'paid';
  return 'none';
};

export const TABS = [
  { key: 'all', label: 'All staff' },
  { key: 'out', label: 'To pay' },
  { key: 'owe', label: 'Owes company' },
  { key: 'paid', label: 'Nothing due' },
  { key: 'none', label: 'No earnings' },
];

// One short label for what is wrong with a staff member's bank details, or null when the bank file can take them.
export const bankIssue = (s) => {
  if (s.bank_status === 'ok') return null;
  if (s.bank_status === 'noacc') return { tone: 'bad', text: 'No bank account' };
  const only = s.bank_problems || [];
  return { tone: 'warn', text: only.length === 1 && only[0] === 'Missing branch code' ? 'No branch code' : (only[0] || 'Bank details incomplete') };
};

export const needsBankFix = (s) => num(s.to_pay_in_period) > 0 && s.bank_status !== 'ok';

// Salary sheets are the payouts from the ledger; voided ones stay listed but never count.
export const isVoided = (p) => p.status === 'VOIDED';
export const isUnsent = (p) => !isVoided(p) && !p.notification_sent_at;
