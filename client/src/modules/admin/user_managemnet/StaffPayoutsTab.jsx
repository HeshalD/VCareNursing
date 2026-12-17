// Payouts tab of the admin staff profile, in one place: what is owed now, how each salary month adds
// up, and every payout / bonus / deduction / advance ever recorded. Click a row for the shared drawer
// (view, edit, void). "Record payout" opens the day-by-day window (RecordPayoutModal).
// Presentational — all data and handlers come from props.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Btn, Cap, Card, Chip, Pill, Skeleton } from './payoutUi';
import { Check, Download, Plus, Search } from 'lucide-react';
import { Dropdown, monthFilterOptions, salaryMonthName } from '../../../components/common/SalaryMonthSelect';
import PayoutEntryDrawer from './PayoutEntryDrawer';
import RecordPayoutModal from './RecordPayoutModal';
import { ALL_TIME, viewTotals } from './statementMath';
import {
  ENTRY_TYPE, FIELD, fmtNum, fmtShort, fmtYear, isoDay, methodLabel, num, rs, useFocusTrap } from './payoutFormat';

const MONTH_COLS = 'grid-cols-[1.5fr_.6fr_1fr_1fr_1fr_1fr_1fr_1fr]';
const LEDGER_COLS = 'grid-cols-[96px_1fr_130px_150px_140px]';
const ROW = 'grid items-center gap-x-4 px-5';
const TH = `${ROW} min-h-[38px] border-y border-slate-200 bg-slate-50 text-xs font-bold uppercase tracking-wide text-slate-500`;
const LATEST = 6;
const TYPES = [['ALL', 'All'], ['PAYOUT', 'Payouts'], ['BONUS', 'Bonuses'], ['DEDUCTION', 'Deductions'], ['ADVANCE', 'Advances'], ['VOIDED', 'Voided']];
const dash = (n, sign) => (n ? `${sign} ${fmtNum(n)}` : '—');

// Small popover under the header button: the minimum balance before an advance can be requested.
function ThresholdPopover({ value, staffName, canSave, onSave, onClose }) {
  const ref = useRef(null);
  const [text, setText] = useState(String(num(value)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useFocusTrap(ref, true, { onEscape: onClose });
  useEffect(() => {
    const onDown = (e) => { if (!ref.current?.contains(e.target) && !e.target.closest?.('[data-threshold-trigger]')) onClose(); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [onClose]);
  const save = async () => {
    const v = parseFloat(text);
    if (!(v >= 0)) { setError('Enter an amount of zero or more.'); return; }
    setBusy(true); setError('');
    try { await onSave(v); onClose(true); } catch (e) { setError(e?.message || 'Failed to update the threshold.'); } finally { setBusy(false); }
  };
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-label="Advance threshold" className="absolute right-0 top-12 z-20 flex w-[360px] max-w-full flex-col gap-2.5 rounded-xl border border-slate-200 bg-white p-4 shadow-xl outline-none">
      <div><div className="text-sm font-semibold text-slate-900">Advance threshold</div><div className="text-[13px] text-slate-500">Minimum accrued balance before {staffName || 'this staff member'} can request an advance.</div></div>
      <div className="flex gap-2">
        <input data-autofocus type="text" inputMode="decimal" aria-label="Advance threshold (LKR)" value={text} disabled={!canSave || busy}
          onChange={(e) => { setText(e.target.value.replace(/[^0-9.]/g, '')); setError(''); }} onKeyDown={(e) => { if (e.key === 'Enter' && canSave) save(); }}
          aria-invalid={!!error} className={`${FIELD} text-right tabular-nums`} />
        {canSave && <Btn tone="primary" disabled={busy} onClick={save}>Save</Btn>}
        <Btn onClick={() => onClose()} disabled={busy}>{canSave ? 'Cancel' : 'Close'}</Btn>
      </div>
      {error && <div role="alert" className="text-[13px] text-red-700">{error}</div>}
    </div>
  );
}

/**
 * @param statement             { loading, data, error } — GET /staff/:id/money-statement (data: totals, months, entries)
 * @param payoutsSummary        { all_time_paid, paid_this_month, outstanding } | null
 * @param overviewPayoutSummary { total_payouts } fallback from the staff detail payload
 * @param currentEarnings       number — fallback for "Owed now"
 * @param payouts               payout rows (staff_payments_tracking + company_account_name)
 * @param sectionErrors         { payouts?: string }
 * @param companyBankAccounts   [{ account_id, account_nickname, account_holder_name, bank_name, account_number }]
 * @param bankAccounts          [{ staff_bank_account_id, account_holder_name, bank_name, account_number }]
 * Optional: loading, staffName, staffCode, onAddBankAccount, advanceThreshold + onSaveAdvanceThreshold,
 * onVoidPayout / onEditPayout (STAFF_PAYOUT_VOID / STAFF_PAYOUT_EDIT), onEditEntry / onVoidEntry (STAFF_ENTRY_EDIT),
 * onEditAdvance / onVoidAdvance (ADVANCE_CORRECT), onSendPayoutSheet (id), onLoadPayoutBreakdown (id),
 * onLoadPayoutDays / onRecordPayout / onSavePayoutRates / canRates / canBonus / canDeduction (the Record payout
 * window), onLoadStatement (the window's own copy of the figures). A button is hidden when its handler is null.
 */
export default function StaffPayoutsTab({
  payoutsSummary = null, overviewPayoutSummary = {}, currentEarnings = 0,
  payouts = [], sectionErrors = {}, companyBankAccounts = [], bankAccounts = [],
  loading = false, staffName = '', staffCode = '', onAddBankAccount = null,
  advanceThreshold = null, onSaveAdvanceThreshold = null, onVoidPayout = null, onEditPayout = null,
  onLoadPayoutDays = null, onRecordPayout = null, onSendPayoutSheet = null, onSavePayoutRates = null, onLoadPayoutBreakdown = null,
  canRates = false, canBonus = false, canDeduction = false,
  statement = null, onLoadStatement = null, onReloadStatement = null,
  onEditEntry = null, onVoidEntry = null, onEditAdvance = null, onVoidAdvance = null,
}) {
  const [query, setQuery] = useState('');
  const [type, setType] = useState('ALL');
  const [month, setMonth] = useState(ALL_TIME);
  const [allMonths, setAllMonths] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [recOpen, setRecOpen] = useState(false);
  const [thrOpen, setThrOpen] = useState(false);
  const [highlightId, setHighlightId] = useState(null);
  const [toast, setToast] = useState('');
  const timers = useRef([]);
  const later = (fn, ms) => { timers.current.push(setTimeout(fn, ms)); };
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const flash = (m) => { setToast(m); later(() => setToast(''), 2600); };

  const data = statement?.data || null;
  const byNewest = (a, b) => new Date(b.paid_at || b.created_at || 0) - new Date(a.paid_at || a.created_at || 0);
  const sorted = useMemo(() => [...payouts].sort(byNewest), [payouts]);
  const paidRows = sorted.filter((p) => ['PAID', 'COMPLETED', 'SUCCESS', 'SUCCESSFUL'].includes(String(p.status).toUpperCase()));
  const payoutById = useMemo(() => new Map(payouts.map((p) => [p.staff_payment_id, p])), [payouts]);
  const owed = num(payoutsSummary?.outstanding ?? currentEarnings);
  const allTimePaid = payoutsSummary?.all_time_paid ?? overviewPayoutSummary.total_payouts ?? 0;
  const paidThisMonth = payoutsSummary?.paid_this_month ?? 0;
  const lastPayout = paidRows[0];

  // ── by salary month (earned counts in the month worked; everything else in its salary month) ──
  const monthRows = useMemo(() => {
    if (!data) return [];
    const keys = new Set(data.months.map((m) => m.month));
    data.entries.forEach((e) => { if (!e.voided && e.salary_month) keys.add(e.salary_month); });
    return [...keys].sort().reverse().map((m) => ({ month: m, ...viewTotals(data, m) }));
  }, [data]);
  const allTime = data ? viewTotals(data, ALL_TIME) : null;
  const rowOf = (m) => monthRows.find((r) => r.month === m);
  const visibleMonthRows = allMonths ? monthRows : monthRows.slice(0, LATEST).concat(monthRows.slice(LATEST).filter((r) => r.month === month));

  // ── the ledger ──
  const q = query.trim().toLowerCase();
  const describe = (e) => {
    const p = e.type === 'PAYOUT' ? payoutById.get(e.id) : null;
    const days = p ? num(p.day_count) : 0;
    let desc = e.note || 'No note';
    let meta = '';
    if (e.type === 'PAYOUT') {
      desc = p?.notes || (days ? 'Salary payout' : 'Payout');
      meta = [days ? `${days} day${days === 1 ? '' : 's'}` : '', e.period_from ? (e.period_from === e.period_to || !e.period_to ? fmtShort(e.period_from) : `${fmtShort(e.period_from)} – ${fmtShort(e.period_to)}`) : '', p?.reference_number].filter(Boolean).join(' · ');
    } else if (e.type === 'ADVANCE') {
      meta = [e.method ? methodLabel(e.method) : '', e.account_name ? `from ${e.account_name}` : ''].filter(Boolean).join(' ');
    } else if (e.from_payout) {
      meta = `${e.from_payout.kind === 'ROUNDING' ? 'Rounding adjustment' : 'Entered'} on the payout of ${fmtShort(e.from_payout.paid_at)}`;
    }
    const edited = e.type === 'PAYOUT' ? !!p?.edited_at : !!e.edited_at;
    const method = e.type === 'PAYOUT' ? (p?.payment_method || e.method) : e.method;
    return { desc, meta, edited, method: e.type === 'PAYOUT' || e.type === 'ADVANCE' ? (method ? methodLabel(method) : '') : '', ref: p?.reference_number || '', notes: p?.notes || '' };
  };
  const base = (data ? data.entries.filter((e) => {
    if (month !== ALL_TIME && e.salary_month !== month) return false;
    if (!q) return true;
    const d = describe(e);
    return [e.note, d.notes, d.ref, e.by, d.method, ENTRY_TYPE[e.type]?.label, d.meta].filter(Boolean).join(' ').toLowerCase().includes(q);
  }) : []);
  const live = (e) => !e.voided;
  const count = (t) => (t === 'ALL' ? base.filter(live).length : t === 'VOIDED' ? base.filter((e) => e.voided).length : base.filter((e) => live(e) && e.type === t).length);
  const list = base.filter((e) => (type === 'ALL' ? true : type === 'VOIDED' ? e.voided : live(e) && e.type === type));
  const groupMonths = [...new Set(list.map((e) => e.salary_month))].sort().reverse();
  const filtering = type !== 'ALL' || !!q || month !== ALL_TIME;
  const clearFilters = () => { setQuery(''); setType('ALL'); setMonth(ALL_TIME); };

  const exportCsv = () => {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['Type', 'Salary month', 'Date', 'Entry', 'Method', 'Status', 'Amount (LKR)', 'Recorded by'];
    const lines = list.map((e) => { const d = describe(e); return [ENTRY_TYPE[e.type]?.label, e.salary_month ? salaryMonthName(e.salary_month) : '', isoDay(e.date), [d.desc, d.meta].filter(Boolean).join(' · '), d.method, e.voided ? 'Voided' : d.edited ? 'Edited' : 'Applied', num(e.amount), e.by].map(esc).join(','); });
    const url = URL.createObjectURL(new Blob([[head.map(esc).join(','), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a'); a.href = url; a.download = `payouts${staffCode ? `-${staffCode}` : ''}.csv`; a.click(); URL.revokeObjectURL(url);
    flash(`Exported ${list.length} row${list.length === 1 ? '' : 's'} to CSV`);
  };

  // ── Record payout ──
  const canRecord = !!(onRecordPayout && onLoadPayoutDays);
  const openRecord = () => { setOpenId(null); setRecOpen(true); };
  const submitRecord = async (payload) => {
    const res = await onRecordPayout(payload);
    flash('Payout recorded');
    // Show the new payout in the list, highlighted for a moment.
    const newId = res?.data?.staff_payment_id;
    if (newId) { setHighlightId(newId); setType('ALL'); setQuery(''); setMonth(ALL_TIME); later(() => setHighlightId(null), 3000); }
    return res; // the window stays open to show its "paid" screen
  };

  if (loading) {
    return <div className="flex flex-col gap-4" aria-busy="true"><Skeleton className="h-9 w-64" /><Skeleton className="h-28" /><Skeleton className="h-56" /><Skeleton className="h-72" /></div>;
  }

  const open = data && openId ? data.entries.find((e) => e.id === openId) || null : null;
  const subtitle = [staffName, staffCode, 'everything paid to this staff member'].filter(Boolean).join(' · ');
  const owedTone = owed > 0 ? 'text-amber-700' : owed < 0 ? 'text-red-700' : 'text-slate-900';
  const leftTone = (n) => (n > 0 ? 'text-amber-700' : n < 0 ? 'text-red-700' : 'text-slate-900');

  return (
    <div className="flex flex-col gap-4 text-slate-900">
      {/* header */}
      <div className="relative flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[22px] font-semibold">Payouts</h2>
          <div className="mt-0.5 text-[13px] text-slate-500">{subtitle}</div>
        </div>
        <div className="flex flex-wrap gap-2.5">
          {advanceThreshold != null && (
            <Btn data-threshold-trigger aria-expanded={thrOpen} aria-haspopup="dialog" onClick={() => setThrOpen((v) => !v)}>Advance threshold · {rs(advanceThreshold)}</Btn>
          )}
          <Btn onClick={exportCsv} disabled={!list.length}><Download className="h-4 w-4" aria-hidden="true" />Export CSV</Btn>
          {canRecord && <Btn tone="primary" onClick={openRecord}><Plus className="h-4 w-4" aria-hidden="true" />Record payout</Btn>}
        </div>
        {thrOpen && (
          <ThresholdPopover value={advanceThreshold} staffName={staffName} canSave={!!onSaveAdvanceThreshold}
            onSave={async (v) => { await onSaveAdvanceThreshold(v); flash('Advance threshold updated'); }} onClose={() => setThrOpen(false)} />
        )}
      </div>

      {/* what is owed */}
      <Card className="flex flex-wrap items-center gap-x-12 gap-y-5 px-6 py-5">
        <div className="min-w-[280px]">
          <Cap>Owed now</Cap>
          <div className="mt-1 flex flex-wrap items-center gap-3.5">
            <span className={`text-[34px] font-bold tabular-nums ${owedTone}`}>{rs(owed)}</span>
            {owed > 0 && canRecord && <Btn tone="primary" small onClick={openRecord}>Pay now</Btn>}
            {owed === 0 && <Pill tone="ok"><Check className="h-3.5 w-3.5" aria-hidden="true" />All paid up</Pill>}
            {owed < 0 && <Pill tone="bad">Staff owes the company</Pill>}
          </div>
          <div className="mt-1 max-w-xs text-[13px] text-slate-500">Salary earned, plus bonuses, minus deductions, advances and payouts. Nothing is taken off twice.</div>
        </div>
        <div className="hidden h-16 w-px bg-slate-200 sm:block" />
        <div><Cap>All-time paid</Cap><div className="mt-1 text-2xl font-bold tabular-nums">{rs(allTimePaid)}</div></div>
        <div><Cap>Paid this month</Cap><div className="mt-1 text-2xl font-bold tabular-nums">{rs(paidThisMonth)}</div></div>
        <div><Cap>Last payout</Cap><div className="mt-2 text-[15px] font-semibold">{lastPayout ? `${fmtShort(lastPayout.paid_at)} · ${rs(lastPayout.amount_paid)}` : 'No payouts yet'}</div></div>
      </Card>

      {sectionErrors.payouts && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">Failed to load payouts: {sectionErrors.payouts}</div>}
      {statement?.loading && !data && <><Skeleton className="h-56" /><Skeleton className="h-72" /></>}
      {statement && !statement.loading && !data && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {statement.error || 'The money statement is not available.'}
          {onReloadStatement && <Btn small className="ml-3" onClick={onReloadStatement}>Try again</Btn>}
        </div>
      )}

      {data && (
        <>
          {/* by salary month */}
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-3 pt-4">
              <div><div className="text-base font-semibold">By salary month</div><div className="text-[13px] text-slate-500">How each month adds up. Click a month to show only its entries below.</div></div>
              {month !== ALL_TIME && <Btn tone="ghost" small onClick={() => setMonth(ALL_TIME)}>Show all months</Btn>}
            </div>
            <div className="overflow-x-auto">
              <div className="min-w-[860px] text-sm tabular-nums">
                <div className={`${TH} ${MONTH_COLS}`}><div>Salary month</div><div className="text-right">Days</div><div className="text-right">Earned</div><div className="text-right">Bonuses</div><div className="text-right">Deductions</div><div className="text-right">Advances</div><div className="text-right">Paid</div><div className="text-right">Left</div></div>
                {visibleMonthRows.map((r) => {
                  const on = month === r.month;
                  return (
                    <button key={r.month} type="button" aria-pressed={on} onClick={() => setMonth(on ? ALL_TIME : r.month)}
                      className={`${ROW} ${MONTH_COLS} min-h-[52px] w-full border-t border-slate-100 text-left hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600 ${on ? 'bg-blue-50 shadow-[inset_3px_0_0_#2563eb]' : 'bg-white'}`}>
                      <div className="font-semibold text-slate-900">{salaryMonthName(r.month)}</div>
                      <div className="text-right">{r.days}</div>
                      <div className="text-right">{fmtNum(r.earned)}</div>
                      <div className="text-right text-emerald-700">{dash(r.bonuses, '+')}</div>
                      <div className="text-right text-red-700">{dash(r.deductions, '−')}</div>
                      <div className="text-right text-violet-700">{dash(r.advances, '−')}</div>
                      <div className="text-right text-blue-700">{dash(r.paid, '−')}</div>
                      <div className={`text-right font-bold ${leftTone(r.left)}`}>{fmtNum(r.left)}</div>
                    </button>
                  );
                })}
                {monthRows.length > LATEST && (
                  <button type="button" onClick={() => setAllMonths((v) => !v)} className="flex min-h-[40px] w-full items-center justify-center border-t border-slate-100 text-[13px] font-semibold text-blue-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600">
                    {allMonths ? `Show latest ${LATEST} months` : `Show all ${monthRows.length} months`}
                  </button>
                )}
                {allTime.unexplained !== 0 && (
                  <div className={`${ROW} ${MONTH_COLS} min-h-[44px] border-t border-amber-200 bg-amber-50 text-[13px] text-amber-800`}>
                    <div className="col-span-7 font-semibold">Not explained by any record</div>
                    <div className="text-right font-bold">{allTime.unexplained > 0 ? '+ ' : '− '}{fmtNum(Math.abs(allTime.unexplained))}</div>
                  </div>
                )}
                <div className={`${ROW} ${MONTH_COLS} min-h-[52px] border-t-2 border-slate-300 bg-slate-50 font-bold`}>
                  <div>All time</div><div className="text-right">{allTime.days}</div><div className="text-right">{fmtNum(allTime.earned)}</div>
                  <div className="text-right text-emerald-700">{dash(allTime.bonuses, '+')}</div><div className="text-right text-red-700">{dash(allTime.deductions, '−')}</div>
                  <div className="text-right text-violet-700">{dash(allTime.advances, '−')}</div><div className="text-right text-blue-700">{dash(allTime.paid, '−')}</div>
                  <div className={`text-right ${leftTone(allTime.left)}`}>{fmtNum(allTime.left)}</div>
                </div>
              </div>
            </div>
          </Card>

          {/* everything recorded */}
          <Card className="overflow-hidden">
            <div className="flex flex-col gap-3 border-b border-slate-200 px-5 py-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div><div className="text-base font-semibold">Everything recorded</div><div className="text-[13px] text-slate-500">Payouts, bonuses, deductions and advances. Click a row to view, edit or void it.</div></div>
                <div className="relative w-[300px] max-w-full">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
                  <input value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search entries" placeholder="Search reference, reason, method…" className={`${FIELD} pl-9`} />
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap gap-2">
                  {TYPES.filter(([k]) => k !== 'VOIDED' || count('VOIDED') > 0 || type === 'VOIDED').map(([k, label]) => <Chip key={k} on={type === k} onClick={() => setType(k)}>{label} · {count(k)}</Chip>)}
                </div>
                <div className="flex items-center gap-2"><Cap>Month</Cap>
                  <Dropdown label="Month" value={month} onChange={setMonth} options={monthFilterOptions(monthRows.map((r) => r.month))} />
                </div>
              </div>
            </div>
            <div className="overflow-x-auto">
              <div className="min-w-[900px] text-sm">
                <div className={`${TH} ${LEDGER_COLS}`}><div>Date</div><div>Entry</div><div>Method</div><div>Recorded by</div><div className="text-right">Amount (LKR)</div></div>
                {groupMonths.map((m) => {
                  const r = rowOf(m);
                  return (
                    <React.Fragment key={m || "none"}>
                      <div className={`${ROW} min-h-[42px] grid-cols-[1fr_auto] border-t border-slate-200 bg-slate-50 text-[13px]`}>
                        <div className="font-bold text-slate-700">{m ? `${salaryMonthName(m)} salary` : 'No salary month'}</div>
                        {r && <div className="tabular-nums text-slate-600">Earned <b>{fmtNum(r.earned)}</b> · Paid <b>{fmtNum(r.paid)}</b> · Left <b className={leftTone(r.left)}>{fmtNum(r.left)}</b></div>}
                      </div>
                      {list.filter((e) => e.salary_month === m).sort((a, b) => new Date(b.date) - new Date(a.date)).map((e) => {
                        const T = ENTRY_TYPE[e.type];
                        const d = describe(e);
                        const plus = T.sign > 0;
                        return (
                          <button key={e.id} type="button" onClick={() => setOpenId(e.id)} aria-label={`Open ${T.label.toLowerCase()} ${rs(e.amount)}`}
                            className={`${ROW} ${LEDGER_COLS} min-h-[64px] w-full border-t border-slate-100 py-2.5 text-left hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600 ${highlightId === e.id ? 'bg-blue-50' : 'bg-white'} ${e.voided ? 'opacity-75' : ''}`}>
                            <div className="tabular-nums text-slate-700"><div className="font-semibold">{fmtShort(e.date)}</div><div className="text-xs text-slate-500">{fmtYear(e.date)}</div></div>
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <Pill small tone={e.voided ? 'mute' : T.tone}>{e.voided ? `Voided ${T.label.toLowerCase()}` : T.label}</Pill>
                                <span className={`font-semibold ${e.voided ? 'text-slate-500' : 'text-slate-900'}`}>{d.desc}</span>
                                {d.edited && !e.voided && <Pill small tone="warn">Edited</Pill>}
                              </div>
                              {d.meta && <div className="mt-0.5 text-[13px] text-slate-500">{d.meta}</div>}
                            </div>
                            <div className="text-slate-600">{d.method}</div>
                            <div className="text-slate-600">{e.by || '—'}</div>
                            <div className={`text-right font-semibold tabular-nums ${e.voided ? 'text-slate-400 line-through' : plus ? 'text-emerald-700' : 'text-slate-900'}`}>{plus ? '+' : '−'} {rs(e.amount)}</div>
                          </button>
                        );
                      })}
                    </React.Fragment>
                  );
                })}
                {!list.length && (
                  <div className="p-10 text-center text-slate-500">
                    {data.entries.length ? 'No entries match.' : 'Nothing recorded yet.'}
                    {filtering && <Btn small className="ml-3" onClick={clearFilters}>Clear filters</Btn>}
                  </div>
                )}
              </div>
            </div>
            <div className="border-t border-slate-100 px-5 py-2.5 text-[13px] text-slate-500">Voided entries stay on record but are never counted in the totals.</div>
          </Card>
        </>
      )}

      {open && (
        <PayoutEntryDrawer key={open.id} entry={open} payout={open.type === 'PAYOUT' ? payoutById.get(open.id) || null : null}
          owedNow={owed} companyBankAccounts={companyBankAccounts} bankAccounts={bankAccounts} flash={flash} onClose={() => setOpenId(null)}
          onEditPayout={onEditPayout} onVoidPayout={onVoidPayout} onEditEntry={onEditEntry} onVoidEntry={onVoidEntry}
          onEditAdvance={onEditAdvance} onVoidAdvance={onVoidAdvance} onSendPayoutSheet={onSendPayoutSheet} onLoadPayoutBreakdown={onLoadPayoutBreakdown} />
      )}

      {canRecord && (
        <RecordPayoutModal
          open={recOpen} onClose={() => setRecOpen(false)}
          staffName={staffName} staffCode={staffCode}
          loadDays={onLoadPayoutDays} onSubmit={submitRecord} onSendSheet={onSendPayoutSheet} onSaveRates={onSavePayoutRates}
          companyBankAccounts={companyBankAccounts} bankAccounts={bankAccounts} onAddBankAccount={onAddBankAccount}
          can={{ rates: canRates, bonus: canBonus, deduction: canDeduction }}
          loadStatement={onLoadStatement}
        />
      )}

      {toast && <div role="status" className="fixed bottom-6 left-1/2 z-[90] -translate-x-1/2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white">{toast}</div>}
    </div>
  );
}
