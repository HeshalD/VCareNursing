// Shared bits for the closed-booking windows: undecided days, Add days, Reopen booking, Undo revoke.
export const CLOSED_STATUSES = ['COMPLETED', 'TERMINATED', 'CANCELLED'];
export const isClosedStatus = (s) => CLOSED_STATUSES.includes(String(s || '').toUpperCase());

const parseISO = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d); };
export const fmtDay = (iso) => (iso ? parseISO(iso).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' }) : '—');
export const addDaysISO = (iso, n) => {
  const d = parseISO(iso); d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
export const daysBetween = (from, to) => { const out = []; for (let d = from; d <= to; d = addDaysISO(d, 1)) out.push(d); return out; };
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
export const shiftName = (s) => s?.label || s?.shift_label || (s?.shift_number ? `Shift ${s.shift_number}` : null);

export const BTN = 'inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-3.5 text-[13px] font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50';
export const BTN_PRIMARY = `${BTN} border-blue-600 bg-blue-600 text-white hover:bg-blue-700`;
export const BTN_PLAIN = `${BTN} border-slate-300 bg-white text-slate-700 hover:bg-slate-50`;
export const INPUT = 'h-9 w-full rounded-md border border-slate-300 bg-white px-2.5 text-sm outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100';
export const LABEL = 'text-xs font-bold uppercase tracking-wide text-slate-500';

// ── undecided days ──────────────────────────────────────────────────────────────
// choices: { [itemKey]: { on: true | false, amount: '' } }. No entry = decide later.
export const invoiceKey = (day) => `${day.key}|invoice`;
export const payKey = (day, pay) => `${day.key}|${pay.assignment_id}`;

export const dayItems = (day, { canPay = true, canInvoice = true } = {}) => [
  ...(canPay ? day.pays.map((p) => ({ key: payKey(day, p), fallback: p.amount })) : []),
  ...(canInvoice && day.invoice_missing ? [{ key: invoiceKey(day), fallback: day.invoice_amount }] : []),
];

const amountOf = (choice, fallback) => (choice.amount !== '' && choice.amount != null ? Number(choice.amount) : Number(fallback || 0));

// The request body for POST /decide-days, or an error message when an amount is missing.
export const buildDecisions = (days, choices) => {
  const decisions = [];
  for (const day of days) {
    const base = { service_date: day.service_date, shift_slot_id: day.shift_slot_id || null, reschedule_id: day.reschedule_id || null };
    for (const p of day.pays) {
      const c = choices[payKey(day, p)];
      if (!c) continue;
      const amount = amountOf(c, p.amount);
      if (c.on && !(amount > 0)) return { error: `Enter the pay amount for ${p.staff_name} on ${fmtDay(day.service_date)}.` };
      decisions.push({ ...base, assignment_id: p.assignment_id, pay: c.on, ...(c.on ? { amount } : {}) });
    }
    const c = day.invoice_missing ? choices[invoiceKey(day)] : null;
    if (c) {
      const amount = amountOf(c, day.invoice_amount);
      if (c.on && !(amount > 0)) return { error: `Enter the invoice amount for ${fmtDay(day.service_date)}.` };
      decisions.push({ ...base, invoice: c.on, ...(c.on ? { invoice_amount: amount } : {}) });
    }
  }
  return { decisions };
};
