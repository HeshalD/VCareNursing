// Formats and small helpers shared by the staff Payouts / Bonuses / Deductions tabs and the Record payout window.
import { useEffect, useRef } from 'react';

// ── formats: "Rs. 1,234" (2 decimals only when needed), "17 Dec 2026" ──
export const num = (v) => Number(v || 0);
export const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
export const fmtNum = (n) => num(n).toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(num(n)) ? 0 : 2, maximumFractionDigits: 2 });
export const rs = (n) => `Rs. ${fmtNum(n)}`;
export const signedRs = (n) => `${n < 0 ? '−' : '+'} ${rs(Math.abs(n))}`;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// 'YYYY-MM-DD' stays as it is; a timestamp becomes its Sri Lanka calendar day.
export const isoDay = (v) => {
  if (!v) return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && (v.length === 10 || !v.includes('T'))) return v.slice(0, 10);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' });
};
const dparts = (v) => { const [y, m, d] = isoDay(v).split('-').map(Number); return y ? { y, m, d } : null; };
export const fmtDate = (v) => { const p = dparts(v); return p ? `${p.d} ${MON[p.m - 1]} ${p.y}` : '—'; };
export const fmtShort = (v) => { const p = dparts(v); return p ? `${p.d} ${MON[p.m - 1]}` : '—'; };
export const fmtYear = (v) => { const p = dparts(v); return p ? String(p.y) : ''; };
export const fmtTime = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Colombo' }); };
export const humanize = (v) => { const s = String(v || '').replace(/_/g, ' ').toLowerCase(); return s ? s[0].toUpperCase() + s.slice(1) : '—'; };
export const METHOD_LABEL = { BANK_TRANSFER: 'Bank transfer', CHEQUE: 'Cheque', CASH: 'Cash (petty cash)' };
export const methodLabel = (m) => METHOD_LABEL[m] || humanize(m);
export const last4 = (n) => { const s = String(n || '').replace(/\s/g, ''); return s ? `•••• ${s.slice(-4)}` : ''; };
export const companyLabel = (a) => ({ main: a.bank_name || a.account_nickname || 'Company account', line: [a.account_nickname || a.account_holder_name, last4(a.account_number)].filter(Boolean).join(' · ') });
export const staffLabel = (a) => ({ main: a.bank_name || 'Bank account', line: [a.account_holder_name, last4(a.account_number)].filter(Boolean).join(' · ') });
export const digitsOnly = (v) => String(v).replace(/[^0-9.]/g, '');

export const FIELD = 'h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100 disabled:bg-slate-50';

// What each kind of entry looks like. sign: +1 adds to what is owed, −1 takes off.
export const ENTRY_TYPE = {
  PAYOUT: { label: 'Payout', tone: 'info', sign: -1 },
  BONUS: { label: 'Bonus', tone: 'ok', sign: 1 },
  DEDUCTION: { label: 'Deduction', tone: 'bad', sign: -1 },
  ADVANCE: { label: 'Advance', tone: 'vio', sign: -1 },
};

// ── focus: in on open, Tab stays inside, back to where it was on close ──
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
export function useFocusTrap(ref, active, { onEscape } = {}) {
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    if (!active) return undefined;
    const node = ref.current;
    const before = document.activeElement;
    const first = node?.querySelector('[data-autofocus]') || node?.querySelector(FOCUSABLE) || node;
    first?.focus?.();
    const onKey = (e) => {
      // A dropdown list that is open closes itself first.
      if (e.key === 'Escape' && escape.current && !e.target.closest?.('[role="listbox"]')) { e.stopPropagation(); escape.current(); return; }
      if (e.key !== 'Tab' || !node) return;
      const list = [...node.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (!list.length) { e.preventDefault(); node.focus(); return; }
      const a = list[0]; const z = list[list.length - 1];
      if (e.shiftKey && (document.activeElement === a || !node.contains(document.activeElement))) { e.preventDefault(); z.focus(); }
      else if (!e.shiftKey && (document.activeElement === z || !node.contains(document.activeElement))) { e.preventDefault(); a.focus(); }
    };
    // Escape and Tab are handled on the overlay itself, so a dialog opened on top of another one owns them.
    node?.addEventListener('keydown', onKey);
    return () => {
      node?.removeEventListener('keydown', onKey);
      if (before && document.contains(before)) { try { before.focus(); } catch { /* gone */ } }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
}

