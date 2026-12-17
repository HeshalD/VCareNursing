// Record payout — a 3-step wizard: Choose days → Adjust (optional) → Pay.
// Step 1 picks the salary month this payout is labelled with, then ticks the days to pay on a calendar
// (only ticked days are paid, the rest stay owed).
// Step 2 is optional: change daily rates (several rates in one payout), bonuses, deductions, rounding.
// Step 3 takes the payment details and shows a summary. Everything is sent in one request
// (POST /staff/:id/payouts/by-days) and commits together.
//
// Presentational + local state: data loading and submitting come from props.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, Landmark, Loader2, X } from 'lucide-react';
import DateInput, { todayISO } from '../../../components/common/DateInput';
import SalaryMonthSelect, { currentSalaryMonth, salaryMonthName } from '../../../components/common/SalaryMonthSelect';
import PayoutMonthFinance from './PayoutMonthFinance';
import { Dialog } from './payoutUi';
import { useFocusTrap } from './payoutFormat';

// ── helpers ──────────────────────────────────────────────────────────────────
const num = (v) => Number(v || 0);
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const fmtNum = (n) => num(n).toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(num(n)) ? 0 : 2, maximumFractionDigits: 2 });
const rs = (n) => `Rs. ${fmtNum(n)}`;
const signedRs = (n) => `${n < 0 ? '−' : '+'} ${rs(Math.abs(n))}`;
const digits = (v) => String(v).replace(/[^0-9.]/g, '');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const day10 = (iso) => String(iso).slice(0, 10);
const parts = (iso) => { const [y, m, d] = day10(iso).split('-').map(Number); return { y, m, d }; };
const dShort = (iso) => { const p = parts(iso); return `${p.d} ${MONTHS[p.m - 1]}`; };
const dLong = (iso) => { const p = parts(iso); return `${p.d} ${MONTHS[p.m - 1]} ${p.y}`; };
const weekday = (iso) => { const p = parts(iso); return WEEKDAYS[(new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay() + 6) % 7]; };
const monthOf = (iso) => day10(iso).slice(0, 7);
const monthLabel = (key) => { const [y, m] = key.split('-').map(Number); return `${MONTHS_LONG[m - 1]} ${y}`; };
const nextDay = (iso) => { const p = parts(iso); return new Date(Date.UTC(p.y, p.m - 1, p.d + 1)).toISOString().slice(0, 10); };
const byDate = (a, b) => { const x = day10(a.service_date); const y = day10(b.service_date); return x < y ? -1 : x > y ? 1 : 0; };
// `16–29 Nov` (same month), `29 Nov – 2 Dec` (across months), `24 Nov` (single day).
const rangeLabel = (from, to) => {
  if (from === to) return dShort(from);
  const a = parts(from); const b = parts(to);
  return a.m === b.m && a.y === b.y ? `${a.d}–${b.d} ${MONTHS[a.m - 1]}` : `${dShort(from)} – ${dShort(to)}`;
};
// Consecutive calendar days of the same booking → { bk, from, to, days }.
const runs = (list) => {
  const out = []; let cur = null;
  [...list].sort(byDate).forEach((d) => {
    const date = day10(d.service_date);
    if (cur && cur.bk === d.booking_code && nextDay(cur.to) === date) { cur.to = date; cur.days.push(d); }
    else { cur = { bk: d.booking_code, from: date, to: date, days: [d] }; out.push(cur); }
  });
  return out;
};
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const last4 = (n) => { const s = String(n || '').replace(/\s/g, ''); return s ? `•••• ${s.slice(-4)}` : ''; };
const companyLabel = (a) => ({ main: a.bank_name || a.account_nickname || 'Company account', line: [a.account_nickname || a.account_holder_name, last4(a.account_number)].filter(Boolean).join(' · ') });
const staffLabel = (a) => ({ main: a.bank_name || 'Bank account', line: [a.account_holder_name, last4(a.account_number)].filter(Boolean).join(' · ') });

const BOOKING_COLORS = ['#2563eb', '#7c3aed', '#0d9488', '#db2777', '#ea580c', '#65a30d', '#0891b2', '#b45309'];

const FIELD = 'h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100 disabled:bg-slate-50';
const BTN = 'inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-4 text-sm font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50';
const BTN_TONE = {
  neutral: 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50',
  primary: 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700',
  danger: 'border-red-600 bg-red-600 text-white hover:bg-red-700',
  ghost: 'border-transparent bg-transparent text-blue-700 hover:bg-blue-50',
  dangerGhost: 'border-transparent bg-transparent text-red-700 hover:bg-red-50',
};
const Btn = ({ tone = 'neutral', small = false, className = '', ...p }) => <button type="button" className={`${BTN} ${small ? '!h-8 !px-3 !text-[13px]' : ''} ${BTN_TONE[tone]} ${className}`} {...p} />;
const Chip = ({ on, children, ...p }) => (
  <button type="button" aria-pressed={!!on} className={`whitespace-nowrap rounded-full border px-3.5 py-1.5 text-[13px] font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${on ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'}`} {...p}>{children}</button>
);
const Cap = ({ children, className = '' }) => <div className={`text-xs font-bold uppercase tracking-wide text-slate-500 ${className}`}>{children}</div>;
const Dot = ({ color, size = 8 }) => <span aria-hidden="true" className="inline-block flex-none rounded-full" style={{ width: size, height: size, background: color }} />;
const Pill = ({ tone = 'info', children }) => {
  const t = { ok: 'bg-emerald-50 text-emerald-700', bad: 'bg-red-50 text-red-700', warn: 'bg-amber-50 text-amber-700', mute: 'bg-slate-100 text-slate-600', info: 'bg-blue-50 text-blue-700' }[tone];
  return <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[13px] font-semibold ${t}`}>{children}</span>;
};
const Card = ({ className = '', children }) => <div className={`rounded-xl border border-slate-200 bg-white ${className}`}>{children}</div>;
const Label = ({ htmlFor, children }) => <label htmlFor={htmlFor} className="mb-1 block text-xs font-semibold text-slate-600">{children}</label>;

const AccountCards = ({ items, selected, onSelect, idKey, labelFn }) => (
  <div className="flex flex-col gap-2">
    {items.map(a => {
      const on = String(selected) === String(a[idKey]);
      const l = labelFn(a);
      return (
        <button key={a[idKey]} type="button" aria-pressed={on} onClick={() => onSelect(a[idKey])}
          className={`block w-full rounded-xl border px-3.5 py-2.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${on ? 'border-blue-600 bg-blue-50' : 'border-slate-300 bg-white hover:bg-slate-50'}`}>
          <b className="text-sm text-slate-900">{l.main}</b>
          {l.line && <span className="block text-[13px] text-slate-500">{l.line}</span>}
        </button>
      );
    })}
  </div>
);

const ROUND_STEPS = [10, 50, 100, 500, 1000];
const STEPS = [['days', 'Choose days'], ['adjust', 'Adjust (optional)'], ['pay', 'Pay']];
const FRESH_ROUND = { kind: 'none', step: 100, exact: '' };

/**
 * @param open, onClose
 * @param staffName, staffCode
 * @param loadDays            () => Promise<{ current_earnings, carry, awaiting_time_count, days: [...] }>
 * @param onSubmit            (payload) => Promise<{ data?: { staff_payment_id } }> — throws with a message on failure
 * @param onSendSheet         (staff_payment_id) => Promise — sends the salary sheet (optional)
 * @param onSaveRates         ({ edits, assignment_rates, reason }) => Promise — saves rate changes now, without paying (optional)
 * @param companyBankAccounts [{ account_id, ... }], bankAccounts [{ staff_bank_account_id, ... }]
 * @param onAddBankAccount    () => void (optional)
 * @param can                 { rates, bonus, deduction } — what the admin may do inside the window
 */
export default function RecordPayoutModal({
  open, onClose, staffName = '', staffCode = '', loadDays, onSubmit, onSendSheet = null, onSaveRates = null,
  companyBankAccounts = [], bankAccounts = [], onAddBankAccount = null,
  can = { rates: false, bonus: false, deduction: false }, loadStatement = null,
}) {
  const [data, setData] = useState({ loading: true, error: '', days: [], paidDays: [], advances: [], carry: 0, earnings: 0, awaiting: 0 });
  const [step, setStep] = useState('days');
  const [salaryMonth, setSalaryMonth] = useState(currentSalaryMonth);
  const [statement, setStatement] = useState({ loading: true, data: null, error: '' });
  // The month's figures. A failure here never blocks recording a payout.
  const refreshStatement = () => {
    if (!loadStatement) return;
    loadStatement()
      .then(d => setStatement({ loading: false, data: d, error: '' }))
      .catch(e => setStatement({ loading: false, data: null, error: e?.message || 'Could not load the month’s figures.' }));
  };
  const [selected, setSelected] = useState(() => new Set());
  const [lastClicked, setLastClicked] = useState(null);
  const [edits, setEdits] = useState({});               // attendance_id → new amount for that day
  const [assignRates, setAssignRates] = useState({});   // assignment_id → new staff rate going forward
  const [rateOpen, setRateOpen] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  const [lastPicked, setLastPicked] = useState(null);
  const [rateInput, setRateInput] = useState('');
  const [rateFuture, setRateFuture] = useState(false);
  const [rateMsg, setRateMsg] = useState('');
  const [rateReason, setRateReason] = useState('');
  const [includeCarry, setIncludeCarry] = useState(true);
  const [bonuses, setBonuses] = useState([]);
  const [deductions, setDeductions] = useState([]);
  const [round, setRound] = useState(FRESH_ROUND);
  const freshPay = () => ({ date: todayISO(), method: 'BANK_TRANSFER', companyId: companyBankAccounts.length === 1 ? companyBankAccounts[0].account_id : '', staffId: bankAccounts.length === 1 ? bankAccounts[0].staff_bank_account_id : '', reference: '', notes: '' });
  const [pay, setPay] = useState(freshPay);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [discardOpen, setDiscardOpen] = useState(false);
  const [confirmRatesOpen, setConfirmRatesOpen] = useState(false);
  const [savingRates, setSavingRates] = useState(false);
  const [ratesSaved, setRatesSaved] = useState('');
  const [done, setDone] = useState(null);               // { total, n, date, paymentId }
  const [sheet, setSheet] = useState({ busy: false, msg: '' });
  const overlayRef = useRef(null);
  const dialogRef = useRef(null);

  const reload = useCallback(async () => {
    setData(d => ({ ...d, loading: true, error: '' }));
    // The month figures and the payment details start fresh too, so "Record another payout" never
    // shows the figures or the details of the last payout.
    setStatement(s => ({ ...s, loading: true }));
    refreshStatement();
    setPay(freshPay());
    try {
      const res = await loadDays();
      const days = res?.days || [];
      setData({ loading: false, error: '', days, paidDays: res?.paid_days || [], advances: res?.advances || [], carry: num(res?.carry), earnings: num(res?.current_earnings), awaiting: num(res?.awaiting_time_count) });
      // Default: pay everything already credited (matches "pay the full outstanding").
      setSelected(new Set(days.filter(d => d.status === 'CREDITED').map(d => d.attendance_id)));
      setLastClicked(null); setEdits({}); setAssignRates({});
      setRateOpen(false); setPicked(new Set()); setLastPicked(null); setRateInput(''); setRateFuture(false); setRateMsg(''); setRateReason('');
      setIncludeCarry(true); setBonuses([]); setDeductions([]); setRound(FRESH_ROUND);
      setStep('days'); setSalaryMonth(currentSalaryMonth()); setError(''); setDone(null); setSheet({ busy: false, msg: '' }); setDiscardOpen(false); setConfirmRatesOpen(false); setRatesSaved('');
    } catch (e) {
      setData(d => ({ ...d, loading: false, error: e?.message || 'Could not load the days.' }));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadDays]);

  useEffect(() => {
    if (!open) return;
    reload();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // ── derived ──
  const days = data.days;
  const sortedDays = useMemo(() => [...days].sort(byDate), [days]);
  const bookingCodes = useMemo(() => [...new Set(sortedDays.map(d => d.booking_code))], [sortedDays]);
  const bookingInfo = useMemo(() => {
    const m = {};
    bookingCodes.forEach((code, i) => { m[code] = { color: BOOKING_COLORS[i % BOOKING_COLORS.length], client: sortedDays.find(d => d.booking_code === code)?.client_name || '' }; });
    return m;
  }, [bookingCodes, sortedDays]);
  const colorOf = (code) => bookingInfo[code]?.color || '#94a3b8';

  const selDays = sortedDays.filter(d => selected.has(d.attendance_id));
  // An edit only counts while its day is ticked.
  const amountOf = (d) => (selected.has(d.attendance_id) && edits[d.attendance_id] !== undefined ? edits[d.attendance_id] : d.amount);
  const isChanged = (d) => amountOf(d) !== d.amount;
  const creditedChanged = selDays.filter(d => d.status === 'CREDITED' && isChanged(d));
  const assignChanges = Object.entries(assignRates).filter(([id, v]) => {
    const forId = selDays.filter(x => x.assignment_id === id);
    return forId.length > 0 && r2(v) !== forId[0].assignment_rate;
  });
  const needsReason = creditedChanged.length > 0 || assignChanges.length > 0;

  const baseTotal = r2(selDays.reduce((s, d) => s + d.amount, 0));
  const daysTotal = r2(selDays.reduce((s, d) => s + amountOf(d), 0));
  const carryIncl = includeCarry ? data.carry : 0;
  // An outstanding advance is part of the brought-forward figure; show it on its own, and mark
  // which ticked days it covers (oldest first).
  const advanceTotal = r2(data.advances.reduce((s, a) => s + num(a.amount), 0));
  const advanceIncl = includeCarry ? advanceTotal : 0;
  const otherCarry = r2(data.carry + advanceTotal);
  const covered = new Map();
  let advanceLeft = advanceIncl;
  selDays.forEach(d => {
    const part = r2(Math.min(amountOf(d), advanceLeft));
    if (part > 0) { covered.set(d.attendance_id, part); advanceLeft = r2(advanceLeft - part); }
  });
  const advanceGiven = data.advances.map(a => dLong(a.date)).join(', ');
  const cleanBonuses = bonuses.filter(l => num(l.amount) > 0 || String(l.reason || '').trim());
  const cleanDeductions = deductions.filter(l => num(l.amount) > 0 || String(l.reason || '').trim());
  const bonusTotal = r2(cleanBonuses.reduce((s, l) => s + num(l.amount), 0));
  const deductionTotal = r2(cleanDeductions.reduce((s, l) => s + num(l.amount), 0));
  const computed = r2(daysTotal + carryIncl + bonusTotal - deductionTotal);
  const rounding = useMemo(() => {
    if (round.kind === 'none') return 0;
    const s = num(round.step) || 1;
    let target = computed;
    if (round.kind === 'down') target = Math.floor(computed / s) * s;
    else if (round.kind === 'up') target = Math.ceil(computed / s) * s;
    else if (round.kind === 'nearest') target = Math.round(computed / s) * s;
    else if (round.kind === 'exact') target = round.exact === '' ? computed : num(round.exact);
    return r2(target - computed);
  }, [round, computed]);
  const total = r2(computed + rounding);
  // The balance the payout is checked against is the balance AFTER the rate edits (they move it by
  // the difference) and after undecided days are confirmed (that credits them).
  const creditAdj = r2(selDays.reduce((s, d) => s + (d.status === 'CREDITED' ? amountOf(d) - d.amount : amountOf(d)), 0));
  const earningsAfterDays = r2(data.earnings + creditAdj);
  const overBalance = r2(daysTotal + carryIncl) > earningsAfterDays + 0.009;
  const unticked = sortedDays.filter(d => !selected.has(d.attendance_id));

  const dirty = useMemo(() => {
    const init = days.filter(d => d.status === 'CREDITED').map(d => d.attendance_id).sort().join('|');
    return [...selected].sort().join('|') !== init || Object.keys(edits).length > 0 || Object.keys(assignRates).length > 0
      || bonuses.length > 0 || deductions.length > 0 || round.kind !== 'none' || !includeCarry || !!pay.reference || !!pay.notes;
  }, [days, selected, edits, assignRates, bonuses, deductions, round, includeCarry, pay.reference, pay.notes]);

  // ── closing ──
  const requestClose = useCallback(() => {
    if (submitting) return;
    if (step !== 'done' && dirty) setDiscardOpen(true); else onClose();
  }, [submitting, step, dirty, onClose]);

  // Focus moves in, Tab stays inside, Escape asks to close. The two small dialogs on top own their own keys.
  useFocusTrap(dialogRef, open, { onEscape: requestClose });

  // ── step 1 actions ──
  const setMany = (ids, on) => { setSelected(prev => { const n = new Set(prev); ids.forEach(id => (on ? n.add(id) : n.delete(id))); return n; }); setError(''); };
  const clickDate = (items, e) => {
    const ids = items.map(d => d.attendance_id);
    if (e?.shiftKey && lastClicked) {
      const i = sortedDays.findIndex(x => x.attendance_id === lastClicked);
      const j = sortedDays.findIndex(x => x.attendance_id === ids[0]);
      if (i >= 0 && j >= 0) {
        setMany(sortedDays.slice(Math.min(i, j), Math.max(i, j) + 1).map(x => x.attendance_id), true);
        setLastClicked(ids[0]);
        return;
      }
    }
    const allOn = ids.every(id => selected.has(id));
    setMany(ids, !allOn);
    setLastClicked(ids[0]);
  };

  // ── step 2 actions ──
  const pickMany = (ids, on) => { setPicked(prev => { const n = new Set(prev); ids.forEach(id => (on ? n.add(id) : n.delete(id))); return n; }); setRateMsg(''); };
  const pickDay = (d, e) => {
    if (e?.shiftKey && lastPicked) {
      const i = selDays.findIndex(x => x.attendance_id === lastPicked);
      const j = selDays.findIndex(x => x.attendance_id === d.attendance_id);
      if (i >= 0 && j >= 0) { pickMany(selDays.slice(Math.min(i, j), Math.max(i, j) + 1).map(x => x.attendance_id), true); setLastPicked(d.attendance_id); return; }
    }
    pickMany([d.attendance_id], !picked.has(d.attendance_id));
    setLastPicked(d.attendance_id);
  };
  const pickedDays = selDays.filter(d => picked.has(d.attendance_id));
  const applyRate = () => {
    if (!pickedDays.length) { setRateMsg('Tick the days that should get this rate first.'); return; }
    const v = parseFloat(rateInput);
    if (!Number.isFinite(v) || v < 0) { setRateMsg('Enter the new rate per day.'); return; }
    const rate = r2(v);
    setEdits(prev => {
      const next = { ...prev };
      pickedDays.forEach(d => { if (rate === d.amount) delete next[d.attendance_id]; else next[d.attendance_id] = rate; });
      return next;
    });
    if (rateFuture) {
      setAssignRates(prev => {
        const next = { ...prev };
        pickedDays.forEach(d => { next[d.assignment_id] = rate; });
        return next;
      });
    }
    setPicked(new Set()); setLastPicked(null); setRateInput(''); setRateFuture(false); setRateMsg(''); setError(''); setRatesSaved('');
  };
  const changedDays = selDays.filter(isChanged);
  const appliedGroups = (() => {
    const m = new Map();
    changedDays.forEach(d => { const r = amountOf(d); if (!m.has(r)) m.set(r, []); m.get(r).push(d); });
    return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([rate, list]) => ({ rate, list }));
  })();
  const futureChanges = assignChanges.map(([id, rate]) => ({ id, rate, bk: selDays.find(d => d.assignment_id === id)?.booking_code }));
  const undoGroup = (list) => setEdits(prev => { const n = { ...prev }; list.forEach(d => delete n[d.attendance_id]); return n; });
  const undoFuture = (id) => setAssignRates(prev => { const n = { ...prev }; delete n[id]; return n; });

  // Rate changes that can be saved right now: credited days (undecided ones are fixed when paid).
  const undecidedEdited = selDays.filter(d => d.status === 'UNDECIDED' && isChanged(d));
  const hasSavableRates = !!onSaveRates && can.rates && (creditedChanged.length > 0 || assignChanges.length > 0);
  const askSaveRates = () => {
    if (!rateReason.trim()) { setError('Enter a reason for the rate change.'); return; }
    setError(''); setConfirmRatesOpen(true);
  };
  // The small "Save rates without paying" link: open the rate panel with its reason box if the reason is missing.
  const saveWithoutPaying = () => {
    if (!rateReason.trim()) { setRateOpen(true); setError('Enter a reason for the rate change.'); return; }
    askSaveRates();
  };
  const saveRates = async () => {
    setSavingRates(true); setError('');
    const savedIds = creditedChanged.map(d => d.attendance_id);
    try {
      await onSaveRates({
        edits: creditedChanged.map(d => ({ attendance_id: d.attendance_id, new_amount: amountOf(d) })),
        assignment_rates: assignChanges.map(([assignment_id, daily_rate]) => ({ assignment_id, daily_rate: r2(daily_rate) })),
        reason: rateReason.trim(),
      });
      // Reload the days so the new amounts become the current rates; keep everything else as it is.
      refreshStatement();
      const res = await loadDays();
      const fresh = res?.days || [];
      const ids = new Set(fresh.map(d => d.attendance_id));
      setData({ loading: false, error: '', days: fresh, paidDays: res?.paid_days || [], advances: res?.advances || [], carry: num(res?.carry), earnings: num(res?.current_earnings), awaiting: num(res?.awaiting_time_count) });
      setSelected(prev => new Set([...prev].filter(id => ids.has(id))));
      setEdits(prev => { const n = {}; Object.entries(prev).forEach(([k, v]) => { if (ids.has(k) && !savedIds.includes(k)) n[k] = v; }); return n; });
      setAssignRates({}); setRateReason(''); setPicked(new Set()); setLastPicked(null); setRateMsg('');
      setRatesSaved(`Rate changes saved${savedIds.length ? ` on ${plural(savedIds.length, 'day')}` : ''}${assignChanges.length ? `${savedIds.length ? ' and' : ''} for future days of ${plural(assignChanges.length, 'booking')}` : ''}. Nothing has been paid yet.`);
      setConfirmRatesOpen(false);
    } catch (e) {
      setConfirmRatesOpen(false);
      setError(e?.message || 'Could not save the rate changes.');
    } finally {
      setSavingRates(false);
    }
  };

  const updateLine = (setter, i, patch) => { setter(list => list.map((l, idx) => (idx === i ? { ...l, ...patch } : l))); setError(''); };
  const removeLine = (setter, i) => setter(list => list.filter((_, idx) => idx !== i));

  // ── validation, navigation ──
  // "Tick credited days up to the end of {month}": the later days are left owed.
  const pickMonth = (key) => {
    setSalaryMonth(key); setError(''); setLastClicked(null);
    setSelected(new Set(days.filter(d => d.status === 'CREDITED' && String(d.service_date).slice(0, 7) <= key).map(d => d.attendance_id)));
  };
  // `stage` is the index of the step being entered (0 days, 1 adjust, 2 pay, 3 submit).
  const validate = (stage) => {
    if (!salaryMonth) return 'Choose which month this salary is for.';
    if (stage < 1) return '';
    if (!selDays.length) return 'Tick at least one day to pay.';
    if (overBalance) return `The ticked days come to more than the outstanding balance (${rs(earningsAfterDays)}). Include the ${advanceTotal ? 'advance' : '“already paid” line'}, or pay fewer days.`;
    if (stage < 2) return '';
    if (needsReason && !rateReason.trim()) return 'Enter a reason for the rate change.';
    if ([...cleanBonuses, ...cleanDeductions].some(l => !(num(l.amount) > 0) || !String(l.reason || '').trim())) return 'Each bonus or deduction needs an amount and a reason.';
    if ([...cleanBonuses, ...cleanDeductions].some(l => !/^\d{4}-\d{2}-\d{2}$/.test(l.date || '') || l.date > todayISO())) return 'Each bonus or deduction needs a date that is not in the future.';
    if (!(total > 0)) return advanceIncl > daysTotal ? `The ticked days don’t cover the advance of ${rs(advanceIncl)}, so there is nothing to pay. Tick more days.` : 'The payout total must be more than zero.';
    if (selDays.some(d => d.status === 'UNDECIDED' && !(amountOf(d) > 0))) return 'Undecided days need an amount above zero to be confirmed.';
    if (stage < 3) return '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pay.date || '') || pay.date > todayISO()) return 'Enter a payment date that is not in the future.';
    if (pay.method === 'BANK_TRANSFER' && !pay.companyId) return 'Choose the company account the transfer is paid from.';
    // With two or more accounts the money has to go to one of them; with one it is chosen for you.
    if (pay.method === 'BANK_TRANSFER' && bankAccounts.length >= 2 && !pay.staffId) return 'Choose the staff account the money is paid to.';
    return '';
  };
  const order = STEPS.map(s => s[0]);
  const idx = order.indexOf(step);
  const goStep = (to) => {
    const ti = order.indexOf(to);
    if (ti > idx) {
      for (let k = idx + 1; k <= ti; k += 1) { const m = validate(k); if (m) { setError(m); return; } }
    }
    setStep(to); setError('');
    overlayRef.current?.scrollTo?.({ top: 0 });
  };

  const submit = async () => {
    const m = validate(3);
    if (m) { setError(m); return; }
    setSubmitting(true); setError('');
    try {
      const res = await onSubmit({
        days: selDays.map(d => ({ attendance_id: d.attendance_id, ...(d.status === 'UNDECIDED' || isChanged(d) ? { new_amount: amountOf(d) } : {}) })),
        rate_reason: needsReason ? rateReason.trim() : undefined,
        assignment_rates: assignChanges.map(([assignment_id, daily_rate]) => ({ assignment_id, daily_rate: r2(daily_rate) })),
        include_carry: includeCarry && (data.carry !== 0 || advanceTotal > 0),
        bonuses: cleanBonuses.map(l => ({ amount: r2(l.amount), reason: l.reason.trim(), date: l.date })),
        deductions: cleanDeductions.map(l => ({ amount: r2(l.amount), reason: l.reason.trim(), date: l.date })),
        rounding,
        expected_amount: total,
        payment_method: pay.method,
        company_bank_account_id: pay.method === 'CASH' ? null : pay.companyId || null,
        staff_bank_account_id: pay.method === 'CASH' ? null : pay.staffId || null,
        payment_date: pay.date,
        reference_number: pay.reference.trim() || null,
        notes: pay.notes.trim() || null,
        salary_month: salaryMonth,
      });
      setDone({ total, n: selDays.length, date: pay.date, month: salaryMonth, paymentId: res?.data?.staff_payment_id ?? null });
      setStep('done');
    } catch (e) {
      const msg = e?.message || 'Failed to record the payout.';
      setError(msg);
      if (/salary month|which month|day|balance|changed|already paid|reload/i.test(msg)) setStep('days');
      else if (/reason|bonus|deduction|date|total must/i.test(msg)) setStep('adjust');
      overlayRef.current?.scrollTo?.({ top: 0 });
    } finally {
      setSubmitting(false);
    }
  };

  const sendSheet = async () => {
    if (!onSendSheet || !done?.paymentId) return;
    setSheet({ busy: true, msg: '' });
    try { await onSendSheet(done.paymentId); setSheet({ busy: false, msg: 'Salary sheet sent.' }); }
    catch (e) { setSheet({ busy: false, msg: e?.message || 'Could not send the salary sheet.' }); }
  };

  if (!open) return null;

  const noStaffBank = bankAccounts.length === 0;
  const companyAccounts = companyBankAccounts.filter(a => !a.is_petty_cash);
  const nSel = selDays.length;
  const totalSub = `${plural(nSel, 'day')} · ${unticked.length ? `${unticked.length} left owed` : 'nothing left owed'} · ${salaryMonthName(salaryMonth, 'short')} salary`;
  const creditedCount = days.filter(d => d.status === 'CREDITED').length;
  const undecidedCount = days.length - creditedCount;
  const todayIso = todayISO();

  // ── calendar (step 1) ──
  const dayGroups = {};
  sortedDays.forEach(d => { const k = day10(d.service_date); (dayGroups[k] = dayGroups[k] || []).push(d); });
  const paidByDate = {};
  data.paidDays.forEach(d => { const k = day10(d.service_date); (paidByDate[k] = paidByDate[k] || []).push(d); });
  const monthKeys = [...new Set([...sortedDays, ...data.paidDays].map(d => monthOf(d.service_date)))].sort();

  const renderMonth = (key) => {
    const md = sortedDays.filter(d => monthOf(d.service_date) === key);
    const tickedHere = md.filter(d => selected.has(d.attendance_id));
    const sum = tickedHere.reduce((s, d) => s + amountOf(d), 0);
    const allOn = md.length > 0 && tickedHere.length === md.length;
    const [y, m] = key.split('-').map(Number);
    const first = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7;
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const cells = [];
    for (let i = 0; i < first; i += 1) cells.push(<div key={`b${i}`} className="h-[58px]" />);
    for (let n = 1; n <= dim; n += 1) {
      const iso = `${key}-${String(n).padStart(2, '0')}`;
      const items = dayGroups[iso];
      if (!items && paidByDate[iso]) {
        const pd = paidByDate[iso];
        cells.push(
          <button key={iso} type="button" disabled aria-label={`${weekday(iso)} ${dLong(iso)}, ${pd.map(x => x.booking_code).join(' and ')}, already paid, ${rs(pd.reduce((s, x) => s + x.amount, 0))}`}
            title="Already paid"
            className="flex h-[58px] cursor-not-allowed flex-col justify-between rounded-lg border border-slate-200 bg-slate-100 px-2 py-1.5 text-left text-slate-400">
            <span className="flex items-center gap-1.5 text-[13px] font-bold"><Dot color="#cbd5e1" size={7} />{n}</span>
            <span className="text-xs tabular-nums">{fmtNum(pd.reduce((s, x) => s + x.amount, 0))} · paid</span>
          </button>
        );
        continue;
      }
      if (!items) {
        if (iso === todayIso) {
          cells.push(
            <button key={iso} type="button" disabled aria-label={`${n} ${MONTHS_LONG[m - 1]}, no time logged yet`}
              className="flex h-[58px] cursor-not-allowed flex-col justify-between rounded-lg border border-dashed border-slate-400 bg-slate-50 px-2 py-1.5 text-left text-slate-500">
              <span className="text-[13px] font-bold">{n}</span><span className="text-xs">today</span>
            </button>
          );
        } else cells.push(<div key={iso} className="h-[58px] px-2 py-1.5 text-[13px] text-slate-400">{n}</div>);
        continue;
      }
      const on = items.every(d => selected.has(d.attendance_id));
      const undecided = items.some(d => d.status === 'UNDECIDED');
      const changed = on && items.some(isChanged);
      const amt = items.reduce((s, d) => s + amountOf(d), 0);
      const adv = items.reduce((s, d) => s + (covered.get(d.attendance_id) || 0), 0);
      const fullAdv = adv > 0 && adv >= amt;
      const advText = !adv ? '' : fullAdv ? 'Advance' : `${fmtNum(r2(amt - adv))} due`;
      const cls = on
        ? fullAdv ? 'border-2 border-violet-500 bg-violet-50 text-violet-900' : (undecided ? 'border-2 border-amber-600 bg-amber-100 text-amber-900' : 'border-2 border-blue-600 bg-blue-50 text-blue-900')
        : (undecided ? 'border border-amber-300 bg-amber-50 text-amber-800' : 'border border-slate-300 bg-white text-slate-900');
      cells.push(
        <button key={iso} type="button" aria-pressed={on} onClick={(e) => clickDate(items, e)}
          aria-label={`${weekday(iso)} ${dLong(iso)}, ${items.map(d => d.booking_code).join(' and ')}, ${undecided ? 'needs confirming, ' : ''}${rs(amt)}${adv ? `, ${rs(adv)} covered by advance` : ''}`}
          title={adv ? `${rs(adv)} of this day is covered by the advance` : undefined}
          className={`flex h-[58px] flex-col justify-between rounded-lg px-2 py-1.5 text-left hover:brightness-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${cls}`}>
          <span className="flex w-full items-center justify-between">
            <span className="flex items-center gap-1.5 text-[13px] font-bold"><Dot color={colorOf(items[0].booking_code)} size={7} />{n}</span>
            {on && <Check className={`h-3.5 w-3.5 ${fullAdv ? 'text-violet-600' : 'text-blue-600'}`} strokeWidth={3.2} aria-hidden="true" />}
          </span>
          <span className={`whitespace-nowrap text-xs tabular-nums ${advText ? 'font-bold text-violet-700' : changed ? 'font-bold text-amber-700' : undecided ? 'text-amber-800' : 'text-slate-600'}`}>{advText || fmtNum(amt)}</span>
        </button>
      );
    }
    return (
      <div key={key} className="min-w-0">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div><span className="text-[15px] font-semibold text-slate-900">{monthLabel(key)}</span>
            <span className="ml-2 text-[13px] text-slate-500">{md.length ? `${tickedHere.length} of ${md.length} ticked${tickedHere.length ? ` · ${rs(sum)}` : ''}` : 'all paid'}</span></div>
          {md.length > 0 && <Btn tone="ghost" small onClick={() => setMany(md.map(d => d.attendance_id), !allOn)}>{allOn ? 'Clear month' : 'Select month'}</Btn>}
        </div>
        <div className="mb-1 grid grid-cols-7 gap-1.5">{WEEKDAYS.map(w => <span key={w} className="text-center text-[11px] font-bold uppercase tracking-wide text-slate-500">{w}</span>)}</div>
        <div className="grid grid-cols-7 gap-1.5">{cells}</div>
      </div>
    );
  };

  // ── step bodies ──
  const stepDays = (
    <>
      <Card className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3 px-[18px] py-3.5">
        <div>
          <div className="text-sm font-semibold text-slate-900">Which month’s salary is this payout for?</div>
          <div className="text-[13px] text-slate-500">Separate from the payment date. It decides which month the payout counts against.</div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SalaryMonthSelect id="rp-salary-month" value={salaryMonth} onChange={(v) => { setSalaryMonth(v); setError(''); }} className="h-9 min-w-[170px] rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900" />
          <Btn tone="ghost" small disabled={!days.length} onClick={() => pickMonth(salaryMonth)}>Tick credited days up to end of {salaryMonthName(salaryMonth)}</Btn>
        </div>
      </Card>
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <div className="text-base font-semibold text-slate-900">Which days are you paying?</div>
          <div className="text-[13px] text-slate-500">Tick the days. Days you leave unticked stay owed.{data.awaiting ? ` ${data.awaiting} more day${data.awaiting === 1 ? ' has' : 's have'} no in/out time logged yet and can’t be paid.` : ''}</div>
        </div>
        <div className="flex gap-2">
          <Chip onClick={() => setSelected(new Set(days.filter(d => d.status === 'CREDITED').map(d => d.attendance_id)))}>All credited</Chip>
          <Chip onClick={() => setSelected(new Set())}>None</Chip>
        </div>
      </div>
      {advanceTotal > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-violet-200 bg-violet-50 px-3.5 py-2.5">
          <div>
            <div className="text-sm font-semibold text-violet-900">Advance to take off</div>
            <div className="text-[13px] text-violet-700">Given {advanceGiven}. It covers the oldest ticked days.{advanceLeft > 0 ? ` ${rs(advanceLeft)} is not covered by the ticked days.` : ''}</div>
          </div>
          <div className="flex items-center gap-2.5">
            <span className="text-[15px] font-semibold tabular-nums text-violet-900">{includeCarry ? signedRs(-advanceTotal) : '—'}</span>
            <Chip on={includeCarry} onClick={() => { setIncludeCarry(v => !v); setError(''); }}>{includeCarry ? 'Included' : 'Excluded'}</Chip>
          </div>
        </div>
      )}
      {days.length === 0 ? (
        <Card className="border-dashed px-6 py-10 text-center text-slate-500">
          There are no unpaid days for this staff member.
          {otherCarry !== 0 && <div className="mt-1 text-[13px]">Balance brought forward: {rs(otherCarry)}.</div>}
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-slate-600">
            {bookingCodes.map(code => <span key={code} className="inline-flex items-center gap-1.5"><Dot color={colorOf(code)} />{code}{bookingInfo[code].client ? ` · ${bookingInfo[code].client}` : ''}</span>)}
            {undecidedCount > 0 && <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-3 w-3 rounded-[3px] border border-amber-300 bg-amber-50" />Needs confirming (ticking confirms and pays it)</span>}
            {covered.size > 0 && <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-3 w-3 rounded-[3px] border border-violet-500 bg-violet-50" />Covered by advance</span>}
            {data.paidDays.length > 0 && <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-3 w-3 rounded-[3px] border border-slate-200 bg-slate-100" />Already paid (can’t be changed)</span>}
            <span className="inline-flex items-center gap-1.5"><span aria-hidden="true" className="inline-block h-3 w-3 rounded-[3px] border border-dashed border-slate-400 bg-slate-50" />No time logged yet</span>
          </div>
          <Card className="grid gap-6 p-4 lg:grid-cols-2">{monthKeys.map(renderMonth)}</Card>
          <div className="text-xs text-slate-500">Tip: Shift-click a second day to tick everything in between. {creditedCount} credited{undecidedCount ? ` · ${undecidedCount} waiting to be confirmed` : ''}.</div>
        </>
      )}
      {otherCarry !== 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-violet-200 bg-violet-50 px-3.5 py-2.5">
          <div>
            <div className="text-sm font-semibold text-violet-900">{otherCarry < 0 ? 'Already paid toward earlier days' : 'Balance brought forward'}</div>
            <div className="text-[13px] text-violet-700">{otherCarry < 0 ? 'Part of an earlier day was already paid. This takes it off the payout.' : 'Owed to the staff member but not part of any day above (bonuses, earlier leftovers).'}</div>
          </div>
          <div className="flex items-center gap-2.5">
            <span className="text-[15px] font-semibold tabular-nums text-violet-900">{includeCarry ? signedRs(otherCarry) : '—'}</span>
            <Chip on={includeCarry} onClick={() => { setIncludeCarry(v => !v); setError(''); }}>{includeCarry ? 'Included' : 'Excluded'}</Chip>
          </div>
        </div>
      )}
    </>
  );

  const rateSub = changedDays.length
    ? `${plural(changedDays.length, 'day')} changed, in ${plural(appliedGroups.length, 'rate')}`
    : `Ticked days use ${[...new Set(selDays.map(d => d.amount))].sort((a, b) => a - b).map(rs).join(' and ') || 'their current rates'} per day. Give different days different rates if you need to.`;
  const addLineCard = (title, sub, list, setter, label, tone) => (
    <Card className="px-4 py-3.5">
      <div className="flex items-center justify-between gap-3">
        <div><div className="text-[15px] font-semibold text-slate-900">{title}</div><div className="text-[13px] text-slate-500">{list.length ? `${list.length} added` : sub}</div></div>
        <Btn small onClick={() => setter(l => [...l, { amount: '', reason: '', date: todayISO() }])}>+ Add {label}</Btn>
      </div>
      {list.map((l, i) => (
        <div key={i} className="mt-3 flex flex-wrap items-center gap-2">
          <div className="w-40"><DateInput aria-label={`${tone} date`} value={l.date || todayISO()} max={todayISO()} onChange={(e) => updateLine(setter, i, { date: e.target.value })} className={FIELD} required /></div>
          <input type="text" inputMode="decimal" aria-label={`${tone} amount`} placeholder="Rs." value={l.amount} onChange={(e) => updateLine(setter, i, { amount: digits(e.target.value) })} className={`${FIELD} w-32 text-right tabular-nums`} />
          <input type="text" aria-label={`${tone} reason`} placeholder="Reason" value={l.reason} onChange={(e) => updateLine(setter, i, { reason: e.target.value })} className={`${FIELD} min-w-[160px] flex-1`} />
          <Btn tone="dangerGhost" small aria-label={`Remove ${label}`} onClick={() => removeLine(setter, i)}>Remove</Btn>
        </div>
      ))}
    </Card>
  );

  const stepAdjust = (
    <>
      <div><div className="text-base font-semibold text-slate-900">Anything to change?</div><div className="text-[13px] text-slate-500">All optional. Most payouts need none of these, so you can press Next.</div></div>

      {can.rates && (
        <Card className="px-4 py-3.5">
          <div className="flex items-center justify-between gap-3">
            <div><div className="text-[15px] font-semibold text-slate-900">Change the daily rate</div><div className="text-[13px] text-slate-500">{rateSub}</div></div>
            <div className="flex items-center gap-2">
              {hasSavableRates && <Btn tone="ghost" small onClick={saveWithoutPaying}>Save rates without paying</Btn>}
              <Btn small onClick={() => { setRateOpen(o => !o); setRateMsg(''); }}>{rateOpen ? 'Close' : changedDays.length ? 'Edit rates' : 'Change rates'}</Btn>
            </div>
          </div>
          {rateOpen && (
            <div className="mt-3.5 flex flex-col gap-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="text-[13px] font-semibold text-slate-700">1. Tick the days that share a rate <span className="font-normal text-slate-500">(Shift-click picks a range)</span></div>
                <div className="flex gap-2"><Btn tone="ghost" small onClick={() => pickMany(selDays.map(d => d.attendance_id), true)}>All days</Btn><Btn tone="ghost" small onClick={() => { setPicked(new Set()); setLastPicked(null); setRateMsg(''); }}>Clear</Btn></div>
              </div>
              {bookingCodes.map(code => {
                const g = selDays.filter(d => d.booking_code === code);
                if (!g.length) return null;
                const allOn = g.every(d => picked.has(d.attendance_id));
                return (
                  <div key={code}>
                    <div className="mb-1.5 flex items-center gap-2 text-[13px]"><Dot color={colorOf(code)} /><b>{code}</b><span className="text-slate-500">{bookingInfo[code].client}</span>
                      <Btn tone="ghost" small onClick={() => pickMany(g.map(d => d.attendance_id), !allOn)}>{allOn ? 'Clear' : 'Select all'}</Btn></div>
                    <div className="flex flex-wrap gap-1.5">
                      {g.map(d => {
                        const on = picked.has(d.attendance_id); const ch = isChanged(d); const u = d.status === 'UNDECIDED';
                        return (
                          <button key={d.attendance_id} type="button" aria-pressed={on} onClick={(e) => pickDay(d, e)}
                            aria-label={`${weekday(d.service_date)} ${dLong(d.service_date)}, ${d.booking_code}, ${u ? 'needs confirming, ' : ''}${rs(amountOf(d))}`}
                            className={`flex min-w-[76px] flex-col items-start rounded-lg px-2.5 py-1.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${on ? 'border-2 border-blue-600 bg-blue-50' : ch ? 'border border-amber-300 bg-amber-50' : u ? 'border border-dashed border-amber-600 bg-white' : 'border border-slate-300 bg-white'}`}>
                            <span className="text-[13px] font-bold text-slate-900">{dShort(d.service_date)}</span>
                            <span className={`text-xs tabular-nums ${ch ? 'font-bold text-amber-700' : 'text-slate-600'}`}>{fmtNum(amountOf(d))}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              <div className="flex flex-wrap items-end gap-3.5 border-t border-slate-200 pt-3.5">
                <div className="w-48"><Label htmlFor="rate-in">2. New rate per day (Rs.)</Label>
                  <input id="rate-in" type="text" inputMode="decimal" placeholder="e.g. 9000" value={rateInput} onChange={(e) => { setRateInput(digits(e.target.value)); setRateMsg(''); }} className={`${FIELD} text-right tabular-nums`} /></div>
                <Chip on={rateFuture} onClick={() => setRateFuture(v => !v)}>Also use for future days</Chip>
                <Btn tone="primary" disabled={!pickedDays.length} onClick={applyRate}>{pickedDays.length ? `Apply to ${plural(pickedDays.length, 'day')}` : 'Apply rate'}</Btn>
              </div>
              {rateMsg && <div className="text-[13px] text-red-700">{rateMsg}</div>}
              {(appliedGroups.length > 0 || futureChanges.length > 0) && (
                <div>
                  <Cap className="mb-1.5">Rate changes so far</Cap>
                  <div className="overflow-hidden rounded-xl border border-slate-200">
                    {appliedGroups.map(g => (
                      <div key={g.rate} className="flex items-center justify-between gap-2.5 border-t border-slate-100 px-3 py-2 text-[13px] first:border-t-0">
                        <div><b className="tabular-nums">{rs(g.rate)}</b> <span className="text-slate-500">per day · {plural(g.list.length, 'day')}</span>
                          <div className="mt-0.5 text-slate-500">{runs(g.list).map(x => `${rangeLabel(x.from, x.to)}${bookingCodes.length > 1 ? ` (${x.bk})` : ''}`).join(', ')}</div></div>
                        <Btn tone="dangerGhost" small onClick={() => undoGroup(g.list)}>Undo</Btn>
                      </div>
                    ))}
                    {futureChanges.map(f => (
                      <div key={f.id} className="flex items-center justify-between gap-2.5 border-t border-slate-100 bg-amber-50 px-3 py-2 text-[13px] first:border-t-0">
                        <span>Future days for <b>{f.bk}</b> will use <b className="tabular-nums">{rs(f.rate)}</b></span>
                        <Btn tone="dangerGhost" small onClick={() => undoFuture(f.id)}>Undo</Btn>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {needsReason && (
                <div><Label htmlFor="rate-reason">Reason for the rate changes (required)</Label>
                  <input id="rate-reason" type="text" value={rateReason} onChange={(e) => { setRateReason(e.target.value); setError(''); }} placeholder="e.g. Agreed a higher rate for night care this month" className={FIELD} /></div>
              )}
              {hasSavableRates && (
                <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-blue-200 bg-blue-50/60 px-3.5 py-2.5">
                  <div className="text-[13px] text-blue-900">Save these rate changes now, before paying. They update the staff calendar and everything else straight away.{undecidedEdited.length > 0 && ` (${plural(undecidedEdited.length, 'undecided day')} will keep the new amount until paid.)`}</div>
                  <Btn tone="primary" onClick={askSaveRates}>Confirm rate changes</Btn>
                </div>
              )}
            </div>
          )}
          {ratesSaved && <div role="status" className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-[13px] font-semibold text-emerald-800">{ratesSaved}</div>}
        </Card>
      )}

      {can.bonus && addLineCard('Add a bonus', 'Added to this payout and to earnings', bonuses, setBonuses, 'bonus', 'Bonus')}
      {can.deduction && addLineCard('Add a deduction', 'Taken off this payout and off earnings', deductions, setDeductions, 'deduction', 'Deduction')}

      <Card className="px-4 py-3.5">
        <div><div className="text-[15px] font-semibold text-slate-900">Round the total</div>
          <div className="text-[13px] text-slate-500">{rounding ? `Rounding line ${signedRs(rounding)}, recorded as a ${rounding < 0 ? 'deduction' : 'bonus'} “Rounding adjustment”` : `Before rounding ${rs(computed)}`}</div></div>
        <div className="mt-3 flex flex-wrap gap-2">
          {[['none', 'No rounding'], ['down', 'Round down'], ['nearest', 'Nearest'], ['up', 'Round up'], ['exact', 'Pay exactly…']].map(([k, l]) => (
            <Chip key={k} on={round.kind === k} onClick={() => setRound(r => ({ ...r, kind: k, ...(k === 'exact' && r.exact === '' ? { exact: String(computed) } : {}) }))}>{l}</Chip>
          ))}
        </div>
        {['down', 'nearest', 'up'].includes(round.kind) && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2"><span className="text-[13px] text-slate-500">to the nearest</span>
            {ROUND_STEPS.map(n => <Chip key={n} on={Number(round.step) === n} onClick={() => setRound(r => ({ ...r, step: n }))}>Rs. {n.toLocaleString('en-US')}</Chip>)}</div>
        )}
        {round.kind === 'exact' && (
          <div className="mt-2.5 w-52"><Label htmlFor="round-exact">Pay exactly (Rs.)</Label>
            <input id="round-exact" type="text" inputMode="decimal" value={round.exact} onChange={(e) => setRound(r => ({ ...r, exact: digits(e.target.value) }))} className={`${FIELD} text-right tabular-nums`} /></div>
        )}
      </Card>
    </>
  );

  const summaryLines = [{ k: 'Salary month', v: salaryMonthName(salaryMonth), cls: 'font-semibold text-slate-900' }, { k: `Days (${nSel}) at the original rates`, v: rs(baseTotal), cls: 'text-slate-700' }];
  if (daysTotal !== baseTotal) summaryLines.push({ k: `Rate change on ${plural(selDays.filter(isChanged).length, 'day')}`, v: signedRs(r2(daysTotal - baseTotal)), cls: 'text-amber-800' });
  if (assignChanges.length) summaryLines.push({ k: `Future rate updated on ${plural(assignChanges.length, 'booking')}`, v: '', cls: 'text-amber-800' });
  if (advanceIncl) summaryLines.push({ k: `Advance given ${advanceGiven}`, v: signedRs(-advanceIncl), cls: 'text-violet-700' });
  if (includeCarry && otherCarry !== 0) summaryLines.push({ k: otherCarry < 0 ? 'Already paid toward earlier days' : 'Balance brought forward', v: signedRs(otherCarry), cls: 'text-slate-700' });
  if (bonusTotal) summaryLines.push({ k: `Bonuses (${cleanBonuses.length})`, v: signedRs(bonusTotal), cls: 'text-emerald-700' });
  if (deductionTotal) summaryLines.push({ k: `Deductions (${cleanDeductions.length})`, v: signedRs(-deductionTotal), cls: 'text-red-700' });
  if (rounding) summaryLines.push({ k: 'Rounding', v: signedRs(rounding), cls: 'text-slate-700' });

  const stepPay = (
    <>
      <div><div className="text-base font-semibold text-slate-900">Payment details</div><div className="text-[13px] text-slate-500">Then check the summary and confirm.</div></div>
      <div className="flex flex-wrap items-start gap-4">
        <Card className="flex min-w-0 flex-[1_1_440px] flex-col gap-4 p-4">
          <div className="flex flex-wrap gap-4">
            <div className="w-44"><Label htmlFor="pay-date">Payment date</Label>
              <DateInput id="pay-date" value={pay.date} max={todayISO()} onChange={(e) => { setPay(p => ({ ...p, date: e.target.value })); setError(''); }} className={FIELD} required /></div>
            <div><div className="mb-1 text-xs font-semibold text-slate-600">Method</div>
              <div className="flex flex-wrap gap-2">{[['BANK_TRANSFER', 'Bank transfer'], ['CHEQUE', 'Cheque'], ['CASH', 'Cash (petty cash)']].map(([k, l]) => <Chip key={k} on={pay.method === k} onClick={() => { setPay(p => ({ ...p, method: k })); setError(''); }}>{l}</Chip>)}</div></div>
          </div>
          {pay.method !== 'CASH' && (
            <div>
              <div className="mb-1 text-xs font-semibold text-slate-600">Pay from (company account){!pay.companyId && pay.method === 'BANK_TRANSFER' && <span className="ml-1 text-amber-700">· choose one</span>}</div>
              {companyAccounts.length === 0
                ? <div className="text-[13px] text-slate-500">No company bank accounts.</div>
                : <AccountCards items={companyAccounts} selected={pay.companyId} idKey="account_id" labelFn={companyLabel} onSelect={(id) => { setPay(p => ({ ...p, companyId: id })); setError(''); }} />}
            </div>
          )}
          {pay.method !== 'CASH' && <div>
            <div className="mb-1 text-xs font-semibold text-slate-600">Pay to (staff account)</div>
            {noStaffBank ? (
              <div className="flex flex-wrap items-center gap-3 text-[13px] text-slate-500">This staff member has no bank account.
                {onAddBankAccount && <Btn small onClick={() => { onClose(); onAddBankAccount(); }}><Landmark className="h-4 w-4" aria-hidden="true" />Add bank account</Btn>}
              </div>
            ) : <AccountCards items={bankAccounts} selected={pay.staffId} idKey="staff_bank_account_id" labelFn={staffLabel} onSelect={(id) => setPay(p => ({ ...p, staffId: id }))} />}
          </div>}
          <div className="grid gap-3.5 sm:grid-cols-2">
            <div><Label htmlFor="pay-ref">Reference (optional)</Label><input id="pay-ref" type="text" value={pay.reference} onChange={(e) => setPay(p => ({ ...p, reference: e.target.value }))} placeholder="TRF or receipt number" className={FIELD} /></div>
            <div><Label htmlFor="pay-notes">Notes (optional)</Label><input id="pay-notes" type="text" value={pay.notes} onChange={(e) => setPay(p => ({ ...p, notes: e.target.value }))} placeholder="Anything worth remembering" className={FIELD} /></div>
          </div>
        </Card>

        <Card className="flex min-w-0 max-w-[420px] flex-[1_1_360px] flex-col gap-3.5 p-4">
          <div><Cap>You are paying</Cap><div className="mt-0.5 text-[30px] font-bold tabular-nums text-slate-900">{rs(total)}</div>
            <div className="text-[13px] text-slate-500">to {staffName || 'the staff member'} on {pay.date ? dLong(pay.date) : '—'}</div></div>
          <div className="overflow-hidden rounded-xl border border-slate-200">
            {summaryLines.map((l, i) => <div key={i} className={`flex justify-between gap-2.5 border-t border-slate-100 px-3 py-2 text-[13px] first:border-t-0 ${l.cls}`}><span>{l.k}</span><span className="whitespace-nowrap tabular-nums">{l.v}</span></div>)}
          </div>
          <div>
            <Cap className="mb-1.5">Days being paid</Cap>
            {bookingCodes.map(code => {
              const g = selDays.filter(d => d.booking_code === code);
              if (!g.length) return null;
              return (
                <div key={code} className="mb-2">
                  <div className="flex items-center gap-1.5 text-[13px]"><Dot color={colorOf(code)} /><b>{code}</b><span className="text-slate-500">{plural(g.length, 'day')} · {rs(g.reduce((s, d) => s + amountOf(d), 0))}</span></div>
                  <div className="mt-1 flex flex-wrap gap-1.5">{runs(g).map(r => <Pill key={r.from}>{rangeLabel(r.from, r.to)}</Pill>)}</div>
                </div>
              );
            })}
          </div>
          <div>
            <Cap className="mb-1.5">Still owed after this</Cap>
            {unticked.length === 0
              ? <div className="text-[13px] text-slate-500">Nothing. Every payable day is being paid.</div>
              : <div className="flex flex-wrap gap-1.5">{runs(unticked).map(r => <Pill key={`${r.bk}${r.from}`} tone="warn">{rangeLabel(r.from, r.to)} · {r.bk}</Pill>)}</div>}
          </div>
          {needsReason && <div className="rounded-lg bg-amber-50 px-2.5 py-2 text-xs text-amber-800"><b>Rate change reason:</b> {rateReason}</div>}
          <div className="text-[13px] text-slate-500">The salary sheet is generated but not sent. You can send it afterwards.</div>
        </Card>
      </div>
    </>
  );

  const stepDone = done && (
    <Card className="mt-6 flex flex-col items-center gap-2.5 px-6 py-14 text-center">
      <CheckCircle2 className="h-14 w-14 text-emerald-600" aria-hidden="true" />
      <div className="text-2xl font-bold text-slate-900">{rs(done.total)} paid</div>
      <div className="max-w-md text-[13px] text-slate-500">{plural(done.n, 'day')} paid to {staffName || 'the staff member'} on {dLong(done.date)} as {salaryMonthName(done.month)} salary. The salary sheet is generated but not sent.</div>
      {sheet.msg && <div role="status" className="text-[13px] font-semibold text-slate-700">{sheet.msg}</div>}
      <div className="mt-2.5 flex flex-wrap justify-center gap-2">
        {onSendSheet && done.paymentId && <Btn disabled={sheet.busy} onClick={sendSheet}>{sheet.busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}Send salary sheet</Btn>}
        <Btn onClick={reload}>Record another payout</Btn>
        <Btn tone="primary" onClick={onClose}>Back to payouts</Btn>
      </div>
    </Card>
  );

  return (
    <>
      {/* The whole window scrolls as one; the header and footer stick to the top and bottom of the screen. */}
      <div ref={overlayRef} className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/40 px-3" onMouseDown={(e) => { if (e.target === e.currentTarget) requestClose(); }}>
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Record payout" className="mx-auto my-3 flex min-h-[calc(100vh-1.5rem)] max-w-[1100px] flex-col rounded-xl border border-slate-200 bg-slate-50 shadow-2xl outline-none sm:my-6 sm:min-h-[calc(100vh-3rem)]">
        {/* header + step bar */}
        <div className="sticky top-0 z-20 rounded-t-xl border-b border-slate-200 bg-white px-6 pb-3.5 pt-4">
          <div className="flex items-center justify-between gap-3">
            <div><div className="text-lg font-semibold text-slate-900">Record payout</div><div className="text-[13px] text-slate-500">{[staffName, staffCode].filter(Boolean).join(' · ')}</div></div>
            <Btn onClick={requestClose}><X className="h-4 w-4" aria-hidden="true" />Close</Btn>
          </div>
          <div className="mt-3.5 flex gap-2.5">
            {STEPS.map(([key, label], i) => {
              const cur = step === key; const isDone = step === 'done' || i < idx;
              return (
                <button key={key} type="button" aria-current={cur ? 'step' : undefined} disabled={data.loading || !!data.error || step === 'done' || submitting} onClick={() => goStep(key)}
                  className={`flex flex-1 items-center gap-2.5 rounded-xl px-3 py-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-default ${cur ? 'border-[1.5px] border-blue-600 bg-blue-50 text-blue-900' : isDone ? 'border border-emerald-200 bg-emerald-50 text-emerald-800' : 'border border-slate-200 bg-white text-slate-500'}`}>
                  <span className={`inline-flex h-6 w-6 flex-none items-center justify-center rounded-full text-[13px] font-bold ${isDone ? 'bg-emerald-600 text-white' : cur ? 'bg-blue-600 text-white' : 'bg-slate-200 text-slate-500'}`}>
                    {isDone ? <Check className="h-3.5 w-3.5" strokeWidth={3.4} aria-hidden="true" /> : i + 1}
                  </span>
                  <span className="text-sm font-semibold">{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* body */}
        <div className="flex flex-1 flex-col gap-4 px-6 py-5 text-sm text-slate-700">
          {loadStatement && !data.loading && !data.error && step !== 'done' && (
            <PayoutMonthFinance month={salaryMonth} statement={statement} balance={data.earnings}
              pending={{ dayChanges: r2(earningsAfterDays - data.earnings), bonus: bonusTotal, deduction: deductionTotal, rounding, total, after: r2(earningsAfterDays + bonusTotal - deductionTotal + rounding - total) }} />
          )}
          {data.loading ? (
            <div className="flex items-center justify-center gap-2 py-24 text-slate-500"><Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />Loading the days…</div>
          ) : data.error ? (
            <Card className="border-dashed p-10 text-center"><div className="font-semibold text-slate-700">{data.error}</div><Btn className="mt-3" onClick={reload}>Try again</Btn></Card>
          ) : step === 'days' ? stepDays : step === 'adjust' ? stepAdjust : step === 'pay' ? stepPay : stepDone}
        </div>

        {/* footer */}
        {!data.loading && !data.error && step !== 'done' && (
          <div className="sticky bottom-0 z-20 rounded-b-xl border-t border-slate-200 bg-white px-6 py-3 shadow-[0_-6px_16px_rgba(15,23,42,0.06)]">
            {error && (
              <div role="alert" className="mb-2.5 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[13px] font-semibold text-red-700">
                <AlertTriangle className="mt-0.5 h-4 w-4 flex-none" aria-hidden="true" /><span className="flex-1">{error}</span>
                {/changed|already paid|reload/i.test(error) && <Btn tone="ghost" small className="!h-6" onClick={reload}>Reload days</Btn>}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div><Cap>Payout total</Cap>
                <div className="flex flex-wrap items-baseline gap-3"><span className="text-2xl font-bold tabular-nums text-slate-900">{rs(total)}</span><span className="text-[13px] text-slate-500">{totalSub}</span></div></div>
              <div className="flex gap-2.5">
                {idx > 0 && <Btn disabled={submitting} onClick={() => { setStep(order[idx - 1]); setError(''); }}>Back</Btn>}
                <Btn tone="primary" className="min-w-[150px]" disabled={submitting || nSel === 0} onClick={() => (step === 'pay' ? submit() : goStep(order[idx + 1]))}>
                  {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  {submitting ? 'Recording…' : step === 'days' ? 'Next: Adjust' : step === 'adjust' ? 'Next: Pay' : 'Confirm payout'}
                </Btn>
              </div>
            </div>
          </div>
        )}
      </div>
      </div>

      {confirmRatesOpen && (
        <Dialog label="Save rates without paying" width={480} onClose={() => { if (!savingRates) setConfirmRatesOpen(false); }}>
          <div>
            <div className="text-lg font-semibold text-slate-900">Save these rates now?</div>
            <div className="mt-1 text-[13px] text-slate-500">Nothing is paid. The rate changes are saved to the days straight away, and you can pay later.</div>
            <ul className="mt-3 space-y-1 rounded-lg bg-slate-50 px-3 py-2.5 text-[13px] text-slate-700">
              {appliedGroups.filter(g => g.list.some(d => d.status === 'CREDITED')).map(g => <li key={g.rate}><b className="tabular-nums">{rs(g.rate)}</b> per day · {plural(g.list.filter(d => d.status === 'CREDITED').length, 'day')} <span className="text-slate-500">({runs(g.list.filter(d => d.status === 'CREDITED')).map(x => `${rangeLabel(x.from, x.to)}${bookingCodes.length > 1 ? ` ${x.bk}` : ''}`).join(', ')})</span></li>)}
              {futureChanges.map(f => <li key={f.id}>Future days for <b>{f.bk}</b> will use <b className="tabular-nums">{rs(f.rate)}</b></li>)}
              <li className="text-slate-500">Reason: {rateReason}</li>
            </ul>
            <div className="mt-4 flex justify-end gap-2">
              <Btn disabled={savingRates} onClick={() => setConfirmRatesOpen(false)}>Not yet</Btn>
              <Btn tone="primary" disabled={savingRates} onClick={saveRates}>{savingRates && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}{savingRates ? 'Saving…' : 'Save rates'}</Btn>
            </div>
          </div>
        </Dialog>
      )}

      {discardOpen && (
        <Dialog label="Discard changes" width={440} onClose={() => setDiscardOpen(false)}>
          <div>
            <div className="text-lg font-semibold text-slate-900">Discard changes?</div>
            <div className="mt-1 text-[13px] text-slate-500">Your ticked days, adjustments and payment details have not been saved.</div>
            <div className="mt-4 flex justify-end gap-2"><Btn onClick={() => setDiscardOpen(false)}>Keep editing</Btn><Btn tone="danger" onClick={() => { setDiscardOpen(false); onClose(); }}>Discard</Btn></div>
          </div>
        </Dialog>
      )}
    </>
  );
}
