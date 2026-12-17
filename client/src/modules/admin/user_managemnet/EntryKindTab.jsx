// Bonuses tab and Deductions tab: one layout, chosen by `kind`. A stat strip, an "apply" card, and the
// history. Rows open the shared drawer (view, edit, void). The Deductions tab also holds the
// "Give over advance" card and the advance history.
import React, { useMemo, useState } from 'react';
import { Btn, Cap, Card, Chip, Dialog, ErrorNote, Label, Pill, Skeleton } from './payoutUi';
import { Loader2 } from 'lucide-react';
import DateInput, { todayISO } from '../../../components/common/DateInput';
import SalaryMonthSelect, { Dropdown, monthFilterOptions, salaryMonthName, salaryMonthOf, salaryMonthOptions } from '../../../components/common/SalaryMonthSelect';
import AdvancePaymentFields, { advancePaymentError } from '../components/AdvancePaymentFields';
import PayoutEntryDrawer from './PayoutEntryDrawer';
import { ENTRY_TYPE, FIELD, digitsOnly, fmtShort, fmtYear, methodLabel, r2, rs } from './payoutFormat';

const COLS = 'grid-cols-[96px_1fr_120px_130px_140px]';
const ROW = `grid ${COLS} items-center gap-x-4 px-5`;
const TH = `${ROW} min-h-[38px] border-y border-slate-200 bg-slate-50 text-xs font-bold uppercase tracking-wide text-slate-500`;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const COPY = {
  BONUS: { title: 'Bonuses', total: 'Total bonuses', apply: 'Apply a bonus', applySub: 'Added to what is owed for the salary month you choose.', button: 'Apply bonus', history: 'Bonus history', empty: 'No bonuses yet.', reason: 'e.g. Festival bonus, attendance bonus', sign: '+', tone: 'text-emerald-700' },
  DEDUCTION: { title: 'Deductions', total: 'Total deductions', apply: 'Apply a deduction', applySub: 'Taken off what is owed for the salary month you choose.', button: 'Apply deduction', history: 'Deduction history', empty: 'No deductions yet.', reason: 'e.g. Uniform deposit, advance repayment', sign: '−', tone: 'text-slate-900' },
};

// One row of a history list.
function HistoryRow({ e, onOpen, extra = null }) {
  const T = ENTRY_TYPE[e.type];
  const status = e.voided ? { label: 'Voided', tone: 'mute' } : e.edited_at ? { label: 'Edited', tone: 'warn' } : { label: 'Applied', tone: 'ok' };
  const plus = T.sign > 0;
  const meta = e.type === 'ADVANCE' ? [e.method ? methodLabel(e.method) : '', e.account_name ? `from ${e.account_name}` : '', e.by ? `by ${e.by}` : ''].filter(Boolean).join(' · ') : [e.by ? `by ${e.by}` : '', e.from_payout ? `entered on the payout of ${fmtShort(e.from_payout.paid_at)}` : ''].filter(Boolean).join(' · ');
  return (
    <button type="button" onClick={onOpen} aria-label={`Open ${T.label.toLowerCase()} ${rs(e.amount)}`}
      className={`${ROW} min-h-[64px] w-full border-t border-slate-100 bg-white py-2.5 text-left hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600 ${e.voided ? 'opacity-75' : ''}`}>
      <div className="tabular-nums text-slate-700"><div className="font-semibold">{fmtShort(e.date)}</div><div className="text-xs text-slate-500">{fmtYear(e.date)}</div></div>
      <div className="min-w-0"><div className={`font-semibold ${e.voided ? 'text-slate-500' : 'text-slate-900'}`}>{e.note || 'No note'}</div>{meta && <div className="mt-0.5 text-[13px] text-slate-500">{meta}</div>}</div>
      <div className="text-slate-600">{e.salary_month ? salaryMonthName(e.salary_month, 'short') : '—'}</div>
      <div className="flex flex-wrap gap-1.5"><Pill small tone={status.tone}>{status.label}</Pill>{extra}</div>
      <div className={`text-right font-semibold tabular-nums ${e.voided ? 'text-slate-400 line-through' : plus ? 'text-emerald-700' : 'text-slate-900'}`}>{plus ? '+' : '−'} {rs(e.amount)}</div>
    </button>
  );
}

/**
 * @param kind        'BONUS' | 'DEDUCTION'
 * @param statement   { loading, data, error } — the money statement (entries carry ids, months, edits, voids)
 * @param owedNow     what is owed now (for the advance preview and the drawer's before / after line)
 * @param form, setForm, onApply, submitting, error, success — the apply card (form: { amount, reason, date, salary_month? });
 *                    onApply is null to hide the card
 * @param advance     Deductions only: { enabled, form, setForm, payment, setPayment, onStart, error, success, confirmOpen,
 *                    password, setPassword, onConfirm, onCancel, submitting, flagged: { [advance_id]: true } }
 * Drawer handlers: onEditEntry / onVoidEntry, onEditAdvance / onVoidAdvance; each hides its button when null.
 */
export default function EntryKindTab({
  kind, staffName = '', statement = null, onReloadStatement = null, owedNow = 0, loading = false,
  form, setForm, onApply = null, submitting = false, error = '', success = '', onClearMessages = () => {},
  advance = null, companyBankAccounts = [], bankAccounts = [],
  onEditEntry = null, onVoidEntry = null, onEditAdvance = null, onVoidAdvance = null,
}) {
  const C = COPY[kind];
  const data = statement?.data || null;
  const [localError, setLocalError] = useState('');
  const [month, setMonth] = useState('ALL');
  const [showVoided, setShowVoided] = useState(false);
  const [openId, setOpenId] = useState(null);
  const [toast, setToast] = useState('');
  const flash = (m) => { setToast(m); setTimeout(() => setToast(''), 2600); };

  const ofKind = useMemo(() => (data ? data.entries.filter((e) => e.type === kind) : []), [data, kind]);
  const liveOnes = ofKind.filter((e) => !e.voided);
  const formMonth = form.salary_month || salaryMonthOf(form.date);
  const total = r2(liveOnes.reduce((n, e) => n + e.amount, 0));
  const forMonth = r2(liveOnes.filter((e) => e.salary_month === formMonth).reduce((n, e) => n + e.amount, 0));
  const voidedCount = ofKind.length - liveOnes.length;
  const monthKeys = [...new Set(ofKind.map((e) => e.salary_month).filter(Boolean))].sort().reverse();
  const rows = ofKind.filter((e) => (month === 'ALL' || e.salary_month === month) && (showVoided || !e.voided)).sort((a, b) => new Date(b.date) - new Date(a.date));

  const setField = (patch) => { setForm((f) => ({ ...f, ...patch })); setLocalError(''); onClearMessages(); };
  const apply = () => {
    const amt = parseFloat(form.amount);
    if (!(amt > 0)) return setLocalError('Enter an amount above zero.');
    if (!String(form.reason).trim()) return setLocalError('Enter a reason.');
    if (!ISO.test(form.date || '')) return setLocalError('Enter a valid date.');
    if (form.date > todayISO()) return setLocalError('The date cannot be in the future.');
    setLocalError('');
    return onApply();
  };

  // ── Deductions only: give over advance ──
  const adv = kind === 'DEDUCTION' && advance?.enabled ? advance : null;
  const advForm = adv?.form || {};
  const advAmount = parseFloat(advForm.amount) || 0;
  const isOver = advAmount > owedNow;
  const [advLocalError, setAdvLocalError] = useState('');
  const setAdv = (patch) => { adv.setForm((f) => ({ ...f, ...patch })); setAdvLocalError(''); };
  const startAdvance = () => {
    if (!(advAmount > 0)) return setAdvLocalError('Enter an amount above zero.');
    if (!String(advForm.reason || '').trim()) return setAdvLocalError('Enter a reason.');
    if (!ISO.test(advForm.date || '')) return setAdvLocalError('Enter a valid date.');
    if (advForm.date > todayISO()) return setAdvLocalError('The date cannot be in the future.');
    if (advancePaymentError(adv.payment)) return setAdvLocalError(advancePaymentError(adv.payment));
    setAdvLocalError('');
    return adv.onStart();
  };
  const advances = data ? data.entries.filter((e) => e.type === 'ADVANCE').sort((a, b) => new Date(b.date) - new Date(a.date)) : [];
  const open = data && openId ? data.entries.find((e) => e.id === openId) || null : null;

  if (loading || (statement?.loading && !data)) return <div className="flex flex-col gap-4" aria-busy="true"><Skeleton className="h-9 w-64" /><Skeleton className="h-24" /><Skeleton className="h-40" /><Skeleton className="h-56" /></div>;
  if (!data) {
    return (
      <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
        {statement?.error || 'The money statement is not available.'}
        {onReloadStatement && <Btn small className="ml-3" onClick={onReloadStatement}>Try again</Btn>}
      </div>
    );
  }

  const shownError = localError || error;
  return (
    <div className="flex flex-col gap-4 text-slate-900">
      <div><h2 className="text-[22px] font-semibold">{C.title}</h2><div className="mt-0.5 text-[13px] text-slate-500">{[staffName, kind === 'BONUS' ? 'bonuses added to what is owed' : 'deductions and advances taken off what is owed'].filter(Boolean).join(' · ')}</div></div>

      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
        <Card className="px-5 py-4"><Cap>{C.total}</Cap><div className="mt-1 text-[26px] font-bold tabular-nums">{rs(total)}</div></Card>
        <Card className="px-5 py-4"><Cap>For {salaryMonthName(formMonth)} salary</Cap><div className="mt-1 text-[26px] font-bold tabular-nums">{rs(forMonth)}</div></Card>
        <Card className="px-5 py-4"><Cap>Entries</Cap><div className="mt-1 text-[26px] font-bold tabular-nums">{liveOnes.length}</div><div className="text-[13px] text-slate-500">{voidedCount ? `${voidedCount} voided, not counted` : 'None voided'}</div></Card>
      </div>

      {onApply && (
        <Card className="flex flex-col gap-3.5 p-5">
          <div><div className="text-base font-semibold">{C.apply}</div><div className="text-[13px] text-slate-500">{C.applySub}</div></div>
          {shownError && <ErrorNote>{shownError}</ErrorNote>}
          {success && !shownError && <div role="status" className="rounded-lg bg-emerald-50 px-3 py-2.5 text-[13px] font-semibold text-emerald-700">{success}</div>}
          <div className="flex flex-wrap items-end gap-3.5">
            <div className="w-40"><Label htmlFor={`${kind}-amount`}>Amount (LKR)</Label><input id={`${kind}-amount`} type="text" inputMode="decimal" placeholder="0.00" value={form.amount} onChange={(e) => setField({ amount: digitsOnly(e.target.value) })} className={`${FIELD} text-right tabular-nums`} /></div>
            <div className="min-w-[220px] flex-[1_1_240px]"><Label htmlFor={`${kind}-reason`}>Reason</Label><input id={`${kind}-reason`} type="text" placeholder={C.reason} value={form.reason} onChange={(e) => setField({ reason: e.target.value })} className={FIELD} /></div>
            <div className="w-44"><Label htmlFor={`${kind}-date`}>Date</Label><DateInput id={`${kind}-date`} value={form.date} max={todayISO()} onChange={(e) => { const d = e.target.value; setField({ date: d, ...(ISO.test(d) && salaryMonthOptions().includes(d.slice(0, 7)) ? { salary_month: d.slice(0, 7) } : {}) }); }} className={FIELD} required /></div>
            <div><Label htmlFor={`${kind}-month`}>Salary month</Label><SalaryMonthSelect id={`${kind}-month`} value={formMonth} onChange={(v) => setField({ salary_month: v })} className={`${FIELD} !w-auto min-w-[170px]`} /></div>
            <Btn tone="primary" className="!h-10" disabled={submitting} onClick={apply}>{submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}{C.button}</Btn>
          </div>
          <div className="text-[13px] text-slate-500">The date and the salary month are separate. Typing a date picks its month for you, and you can change it.</div>
        </Card>
      )}

      {adv && (
        <Card className="flex flex-col gap-3.5 border-violet-200 p-5">
          <div><div className="text-base font-semibold">Give over advance</div><div className="text-[13px] text-slate-500">Money handed to {staffName || 'the staff member'} before payday, even beyond what is earned. It counts as paid against the salary month, so it is never taken off twice. No message is sent to the staff member.</div></div>
          {(advLocalError || adv.error) && !adv.confirmOpen && <ErrorNote>{advLocalError || adv.error}</ErrorNote>}
          {adv.success && !advLocalError && <div role="status" className="rounded-lg bg-emerald-50 px-3 py-2.5 text-[13px] font-semibold text-emerald-700">{adv.success}</div>}
          <div className="flex flex-wrap items-end gap-3.5">
            <div className="w-40"><Label htmlFor="adv-amount">Amount (LKR)</Label><input id="adv-amount" type="text" inputMode="decimal" placeholder="0.00" value={advForm.amount} onChange={(e) => setAdv({ amount: digitsOnly(e.target.value) })} className={`${FIELD} text-right tabular-nums`} /></div>
            <div className="min-w-[220px] flex-[1_1_240px]"><Label htmlFor="adv-reason">Reason</Label><input id="adv-reason" type="text" placeholder="e.g. Medical, family emergency" value={advForm.reason} onChange={(e) => setAdv({ reason: e.target.value })} className={FIELD} /></div>
            <div className="w-44"><Label htmlFor="adv-date">Date</Label><DateInput id="adv-date" value={advForm.date} max={todayISO()} onChange={(e) => { const d = e.target.value; setAdv({ date: d, ...(ISO.test(d) && salaryMonthOptions().includes(d.slice(0, 7)) ? { salary_month: d.slice(0, 7) } : {}) }); }} className={FIELD} required /></div>
            <div><Label htmlFor="adv-month">Salary month</Label><SalaryMonthSelect id="adv-month" value={advForm.salary_month || salaryMonthOf(advForm.date)} onChange={(v) => setAdv({ salary_month: v })} className={`${FIELD} !w-auto min-w-[170px]`} /></div>
          </div>
          <AdvancePaymentFields value={adv.payment} onChange={(v) => { adv.setPayment(v); setAdvLocalError(''); }} accounts={companyBankAccounts} />
          <div className="flex flex-wrap items-center justify-between gap-3.5">
            <div className={`max-w-[640px] rounded-xl px-3 py-2.5 text-[13px] font-semibold ${isOver && advAmount ? 'bg-amber-50 text-amber-700' : 'bg-blue-50 text-blue-700'}`}>
              {!advAmount ? `Owed now is ${rs(owedNow)}. An advance larger than that is flagged as an over advance.`
                : isOver ? `Owed now is only ${rs(owedNow)}. This advance is ${rs(r2(advAmount - owedNow))} more than has been earned, so it is flagged OVER ADVANCE.`
                  : `Owed now goes from ${rs(owedNow)} to ${rs(r2(owedNow - advAmount))}.`}
            </div>
            <Btn tone="amber" onClick={startAdvance}>{isOver && advAmount ? 'Review over advance' : 'Give advance'}</Btn>
          </div>
        </Card>
      )}

      {adv?.confirmOpen && (
        <Dialog label="Confirm advance" onClose={adv.onCancel}>
          <div className="flex items-center gap-2">{isOver && <Pill tone="warn">OVER ADVANCE</Pill>}<span className="text-[17px] font-semibold">{isOver ? 'Advance is more than earned' : 'Confirm this advance'}</span></div>
          <div className="text-sm leading-relaxed text-slate-700">
            {staffName || 'This staff member'} has {rs(owedNow)} earned and still unpaid. This advance is {rs(advAmount)}{isOver ? `, which is ${rs(r2(advAmount - owedNow))} more` : ''}. It is dated {advForm.date}, counts toward {salaryMonthName(advForm.salary_month || salaryMonthOf(advForm.date))} salary, and is paid by {adv.payment.method === 'CASH' ? 'cash (petty cash)' : `${adv.payment.method === 'CHEQUE' ? 'cheque' : 'bank transfer'}${adv.accountName ? ` from ${adv.accountName}` : ''}`}. It is recorded as an over advance and the balance becomes {rs(r2(owedNow - advAmount))}. Enter your password to continue.
          </div>
          {adv.error && <ErrorNote>{adv.error}</ErrorNote>}
          <div><Label htmlFor="adv-password">Your password</Label><input id="adv-password" data-autofocus type="password" autoComplete="current-password" value={adv.password} disabled={adv.submitting}
            onChange={(e) => adv.setPassword(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); adv.onConfirm(); } }} className={FIELD} /></div>
          <div className="flex justify-end gap-2.5"><Btn disabled={adv.submitting} onClick={adv.onCancel}>Cancel</Btn><Btn tone="amber" disabled={adv.submitting} onClick={adv.onConfirm}>{adv.submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}{adv.submitting ? 'Recording…' : 'Give advance anyway'}</Btn></div>
        </Dialog>
      )}

      {adv && (
        <Card className="overflow-hidden">
          <div className="border-b border-slate-200 px-5 py-4"><div className="text-base font-semibold">Advance history</div><div className="text-[13px] text-slate-500">Advances are corrected with a reason only. No password.</div></div>
          <div className="overflow-x-auto"><div className="min-w-[760px] text-sm">
            {advances.map((e) => <HistoryRow key={e.id} e={e} onOpen={() => setOpenId(e.id)} extra={!e.voided && adv.flagged?.[e.advance_id] ? <Pill small tone="warn">Over advance</Pill> : null} />)}
            {!advances.length && <div className="px-5 py-7 text-center text-slate-500">No advances yet.</div>}
          </div></div>
        </Card>
      )}

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div><div className="text-base font-semibold">{C.history}</div><div className="text-[13px] text-slate-500">Click a row to view, edit or void it.</div></div>
          <div className="flex flex-wrap items-center gap-2">
            <Dropdown label="Month" value={month} onChange={setMonth} options={monthFilterOptions(monthKeys)} />
            <Chip on={showVoided} onClick={() => setShowVoided((v) => !v)}>Show voided</Chip>
          </div>
        </div>
        <div className="overflow-x-auto"><div className="min-w-[760px] text-sm">
          <div className={TH}><div>Date</div><div>Reason</div><div>Salary month</div><div>Status</div><div className="text-right">Amount (LKR)</div></div>
          {rows.map((e) => <HistoryRow key={e.id} e={e} onOpen={() => setOpenId(e.id)} />)}
          {!rows.length && <div className="px-5 py-9 text-center text-slate-500">{ofKind.length ? 'No entries match.' : C.empty}</div>}
        </div></div>
      </Card>

      {open && (
        <PayoutEntryDrawer key={open.id} entry={open} owedNow={owedNow} companyBankAccounts={companyBankAccounts} bankAccounts={bankAccounts} flash={flash} onClose={() => setOpenId(null)}
          onEditEntry={onEditEntry} onVoidEntry={onVoidEntry} onEditAdvance={onEditAdvance} onVoidAdvance={onVoidAdvance} />
      )}
      {toast && <div role="status" className="fixed bottom-6 left-1/2 z-[90] -translate-x-1/2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white">{toast}</div>}
    </div>
  );
}
