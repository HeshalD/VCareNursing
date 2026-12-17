// One drawer for every kind of entry on the money statement: payout, bonus, deduction, advance.
// View it, edit it in place (reason required, password for all but advances) or void it.
import React, { useEffect, useState } from 'react';
import { AccountCards, Btn, Cap, Drawer, ErrorNote, MethodChips, Pill } from './payoutUi';
import { Loader2, Pencil, Send } from 'lucide-react';
import DateInput, { todayISO } from '../../../components/common/DateInput';
import SalaryMonthSelect, { salaryMonthName, salaryMonthOf } from '../../../components/common/SalaryMonthSelect';
import AdvancePaymentFields, { advancePaymentBody, advancePaymentError } from '../components/AdvancePaymentFields';
import {
  ENTRY_TYPE, FIELD, companyLabel, digitsOnly, fmtDate, fmtNum, fmtShort, fmtTime, isoDay, methodLabel, num, r2, rs, staffLabel } from './payoutFormat';

const LINE_TEXT = { BONUS: 'Bonus', DEDUCTION: 'Deduction', ROUNDING: 'Rounding', CARRY: 'Balance', ADVANCE: 'Less: advance' };
const Field = ({ label, children }) => <div><div className="mb-1 text-xs font-semibold text-slate-600">{label}</div>{children}</div>;

/**
 * @param entry    a money-statement entry { id, type, date, amount, note, by, salary_month, ... }
 * @param payout   for a payout: its row from the payouts list (accounts, reference, days, edit and void details)
 * @param owedNow  what is owed now, for the before / after line
 * Every handler is optional: its button is hidden when it is null.
 */
export default function PayoutEntryDrawer({
  entry, payout = null, owedNow = 0, companyBankAccounts = [], bankAccounts = [], onClose, flash = () => {},
  onEditPayout = null, onVoidPayout = null, onEditEntry = null, onVoidEntry = null, onEditAdvance = null, onVoidAdvance = null,
  onSendPayoutSheet = null, onLoadPayoutBreakdown = null,
}) {
  const type = entry.type;
  const pay = type === 'PAYOUT';
  const adv = type === 'ADVANCE';
  const T = ENTRY_TYPE[type];
  const p = pay ? payout : null;

  // ── what to show, whichever kind it is ──
  const voided = pay && p ? String(p.status).toUpperCase() === 'VOIDED' : !!entry.voided;
  const amount = pay && p ? num(p.amount_paid) : entry.amount;
  const date = isoDay(pay && p ? p.paid_at : entry.date);
  const salaryMonth = (pay && p ? p.salary_month : entry.salary_month) || salaryMonthOf(date);
  const method = pay && p ? p.payment_method : entry.method;
  const recordedBy = pay && p ? (p.paid_by_name || p.paid_by_email) : entry.by;
  const edited = pay && p ? p : entry; // both carry edited_at, original_amount, edit_reason
  const editedBy = pay && p ? p.edited_by_name : entry.edited_by;
  const dayCount = pay && p ? num(p.day_count) : 0;
  const companyId = pay && p ? p.company_bank_account_id : entry.bank_account_id;
  const staffAcc = pay && p ? bankAccounts.find((a) => String(a.staff_bank_account_id) === String(p.staff_bank_account_id)) : null;
  const companyAcc = companyBankAccounts.find((a) => String(a.account_id) === String(companyId));
  const fromLine = (pay && p?.company_account_name) || (companyAcc && [companyLabel(companyAcc).main, companyLabel(companyAcc).line].filter(Boolean).join(' · ')) || (adv ? entry.account_name : '') || '';
  const toLine = staffAcc ? [staffLabel(staffAcc).main, staffLabel(staffAcc).line].filter(Boolean).join(' · ') : '';
  const showAccounts = (pay || adv) && method && method !== 'CASH';

  const canEdit = pay ? onEditPayout : adv ? (entry.advance_id && onEditAdvance) : onEditEntry;
  const canVoid = pay ? onVoidPayout : adv ? (entry.advance_id && onVoidAdvance) : onVoidEntry;
  const canSheet = pay && !voided && !!onSendPayoutSheet;
  const needsPassword = !adv;

  // ── state ──
  const [mode, setMode] = useState('view'); // view | edit | void
  const initial = {
    amount: String(amount), date, note: entry.note || '', month: salaryMonth,
    method: method || (pay ? 'BANK_TRANSFER' : ''), company: method === 'CASH' ? '' : (companyId || ''), staff: pay && p ? (p.staff_bank_account_id || '') : '',
    reference: pay && p ? (p.reference_number || '') : '', notes: pay && p ? (p.notes || '') : '',
  };
  const [form, setForm] = useState(initial);
  const [reason, setReason] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [sheetBusy, setSheetBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setError(''); };

  const amountLocked = pay && dayCount > 0; // the days define a payout's amount
  const newAmount = parseFloat(form.amount);
  const effect = T.sign * r2((newAmount || 0) - amount); // what the change does to "owed now"
  const owedAfter = r2(owedNow + effect);

  // The days a day-based payout covered.
  const [bd, setBd] = useState({ loading: false, data: null });
  useEffect(() => {
    if (!pay || !p || !dayCount || !onLoadPayoutBreakdown) return undefined;
    let alive = true;
    setBd({ loading: true, data: null });
    onLoadPayoutBreakdown(p.staff_payment_id)
      .then((d) => { if (alive) setBd({ loading: false, data: d }); })
      .catch(() => { if (alive) setBd({ loading: false, data: null }); });
    return () => { alive = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.id]);

  const startEdit = () => { setForm(initial); setReason(''); setPassword(''); setError(''); setMode('edit'); };
  const startVoid = () => { setReason(''); setPassword(''); setError(''); setMode('void'); };
  const back = () => { setMode('view'); setError(''); };

  const advPayment = { method: form.method, accountId: form.company };
  const advPaymentChanged = adv && !!form.method && (form.method !== (entry.method || '') || (form.method !== 'CASH' && form.company !== (entry.bank_account_id || '')));

  // The fields that differ from what is saved (and what to send for them).
  const changes = () => {
    const out = {};
    if (pay) {
      if (!amountLocked && newAmount !== amount) out.amount = newAmount;
      if (form.date !== initial.date) out.payment_date = form.date;
      if (form.month !== initial.month) out.salary_month = form.month;
      if (form.method !== initial.method) out.payment_method = form.method;
      if (form.method !== 'CASH' && (form.company !== initial.company || out.payment_method)) out.company_bank_account_id = form.company;
      if (form.method !== 'CASH' && form.staff !== initial.staff) out.staff_bank_account_id = form.staff;
      if (form.reference !== initial.reference) out.reference_number = form.reference;
      if (form.notes !== initial.notes) out.notes = form.notes;
    } else {
      if (newAmount !== amount) out.amount = newAmount;
      if (form.date !== initial.date) out.date = form.date;
      if (form.month !== initial.month) out.salary_month = form.month;
      if (!adv && form.note.trim() !== initial.note) out.note = form.note.trim();
      if (advPaymentChanged) Object.assign(out, advancePaymentBody(advPayment));
    }
    return out;
  };

  const checkEdit = () => {
    if (!(amountLocked) && !(newAmount > 0)) return 'Enter an amount greater than zero. To cancel it, void it instead.';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.date) || form.date > todayISO()) return 'Enter a date that is not in the future.';
    if (pay && form.method === 'BANK_TRANSFER' && !form.company) return 'Choose the company account the transfer was paid from.';
    if (adv && advPaymentChanged && advancePaymentError(advPayment)) return advancePaymentError(advPayment);
    if (!Object.keys(changes()).length) return 'Nothing has been changed.';
    if (pay && !amountLocked && effect < 0 && -effect > owedNow) return `The increase is more than what is owed now (${rs(owedNow)}).`;
    if (!reason.trim()) return 'Enter a reason for the change.';
    if (needsPassword && !password) return 'Enter your password to confirm.';
    return '';
  };

  const save = async () => {
    const msg = checkEdit();
    if (msg) { setError(msg); return; }
    const body = { ...changes(), reason: reason.trim(), ...(needsPassword ? { password } : {}) };
    setBusy(true); setError('');
    try {
      const res = pay ? await onEditPayout(p.staff_payment_id, body) : adv ? await onEditAdvance(entry.advance_id, body) : await onEditEntry(entry.id, body);
      setMode('view'); setPassword(''); setReason('');
      flash(pay ? (res?.data?.sheet_regenerated === false ? 'Payout updated — salary sheet could not be regenerated' : 'Payout updated · salary sheet regenerated') : `${T.label} updated`);
    } catch (e) {
      setPassword(''); setError(e?.message || 'Could not save the change.');
    } finally { setBusy(false); }
  };

  const confirmVoid = async () => {
    if (!reason.trim()) { setError(pay ? 'Enter a reason for voiding this payout.' : 'Enter a reason.'); return; }
    if (needsPassword && !password) { setError('Enter your password to confirm.'); return; }
    setBusy(true); setError('');
    try {
      if (pay) await onVoidPayout(p.staff_payment_id, { reason: reason.trim(), password });
      else if (adv) await onVoidAdvance(entry.advance_id, reason.trim());
      else await onVoidEntry(entry.id, { reason: reason.trim(), password });
      flash(`${rs(amount)} ${T.label.toLowerCase()} voided`);
      onClose();
    } catch (e) {
      setPassword(''); setError(e?.message || 'Could not void it.'); setBusy(false);
    }
  };

  const sendSheet = async () => {
    setSheetBusy(true);
    try { await onSendPayoutSheet(p.staff_payment_id); flash('Salary sheet sent'); }
    catch (e) { flash(e?.message || 'Could not send the salary sheet'); }
    finally { setSheetBusy(false); }
  };

  // ── footer ──
  let footer = null;
  if (mode === 'edit') {
    footer = (<><Btn disabled={busy} onClick={back}>Cancel</Btn><Btn tone="primary" className="flex-1" disabled={busy} onClick={save}>{busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}Save changes</Btn></>);
  } else if (mode === 'void') {
    footer = (<><Btn disabled={busy} onClick={back}>Cancel</Btn><Btn tone="danger" className="flex-1" disabled={busy} onClick={confirmVoid}>{busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}Confirm void</Btn></>);
  } else if (!voided && (canSheet || canEdit || canVoid)) {
    footer = (
      <>
        {canSheet && <Btn disabled={sheetBusy} onClick={sendSheet}>{sheetBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Send className="h-4 w-4" aria-hidden="true" />}Send salary sheet</Btn>}
        {canEdit && <Btn className="flex-1" onClick={startEdit}><Pencil className="h-4 w-4" aria-hidden="true" />Edit</Btn>}
        {canVoid && <Btn tone="dangerOutline" className="flex-1" onClick={startVoid}>Void</Btn>}
      </>
    );
  }

  const status = voided ? { label: 'Voided', tone: 'mute' } : edited.edited_at ? { label: 'Edited', tone: 'warn' } : { label: 'Applied', tone: 'ok' };
  const rows = [
    ['Salary month', salaryMonthName(salaryMonth)],
    [pay ? 'Paid on' : 'Date', `${fmtDate(date)}${pay && p?.paid_at && fmtTime(p.paid_at) ? `, ${fmtTime(p.paid_at)}` : ''}`],
    ...(pay || adv ? [['Method', method ? methodLabel(method) : 'Not recorded']] : []),
    ['Recorded by', recordedBy || '—'],
    ...(pay ? [['Reference', p?.reference_number || '—']] : []),
    ...(pay && p?.period_from ? [['For work days', `${fmtDate(p.period_from)}${p.period_to && p.period_to !== p.period_from ? ` – ${fmtDate(p.period_to)}` : ''}`]] : []),
  ];
  const noteText = pay ? p?.notes : entry.note;
  const hasBankFields = form.method && form.method !== 'CASH';
  const dueNote = adv && !entry.method ? 'No payment method was recorded for this advance, so no company account was deducted.' : '';

  return (
    <Drawer open onClose={onClose} busy={busy} label={`${T.label} details`} title={`${T.label} · ${rs(amount)}`} subtitle={fmtDate(date)} footer={footer}>
      {mode === 'view' && (
        <>
          <div>
            <Cap>Amount</Cap>
            <div className={`mt-0.5 text-[30px] font-bold tabular-nums text-slate-900 ${voided ? 'line-through decoration-1' : ''}`}>{rs(amount)}</div>
            <div className="mt-1.5 flex flex-wrap gap-1.5"><Pill tone={T.tone}>{T.label}</Pill><Pill tone={status.tone}>{status.label}</Pill></div>
          </div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-3.5">
            {rows.map(([k, v]) => <div key={k}><Cap>{k}</Cap><div className="mt-0.5 font-semibold text-slate-900">{v}</div></div>)}
          </div>
          {showAccounts && (fromLine || toLine) && (
            <div className="overflow-hidden rounded-xl border border-slate-200">
              {fromLine && <div className="px-3.5 py-2.5"><Cap>From (company)</Cap><div className="mt-0.5 font-semibold text-slate-900">{fromLine}</div></div>}
              {pay && toLine && <div className="border-t border-slate-100 px-3.5 py-2.5"><Cap>To (staff)</Cap><div className="mt-0.5 font-semibold text-slate-900">{toLine}</div></div>}
            </div>
          )}
          {dueNote && <div className="text-[13px] text-slate-500">{dueNote}</div>}
          {noteText && <div><Cap>{pay ? 'Notes' : 'Reason'}</Cap><div className="mt-0.5 leading-relaxed">{noteText}</div></div>}
          {entry.from_payout && <div className="text-[13px] text-slate-500">{entry.from_payout.kind === 'ROUNDING' ? 'Rounding adjustment' : 'Entered'} on the payout of {fmtDate(entry.from_payout.paid_at)}. That payout’s amount stays as it is; only the balance changes.</div>}
          {pay && dayCount > 0 && (
            <div>
              <Cap className="mb-1.5">Days in this payout ({dayCount})</Cap>
              {bd.loading && <div className="text-[13px] text-slate-500">Loading…</div>}
              {bd.data && (
                <div className="overflow-hidden rounded-xl border border-slate-200">
                  <div className="max-h-56 divide-y divide-slate-100 overflow-y-auto">
                    {bd.data.days.map((d) => (
                      <div key={d.attendance_id} className="flex items-center justify-between gap-3 px-3.5 py-2 text-[13px]">
                        <span className="min-w-0 truncate"><b className="text-slate-900">{fmtShort(d.date)}</b> · {d.booking_code}{d.client_name ? ` · ${d.client_name}` : ''}</span>
                        <span className="whitespace-nowrap tabular-nums">{d.original_amount !== null && d.original_amount !== undefined && d.original_amount !== d.amount && <span className="mr-1.5 text-slate-400 line-through">{fmtNum(d.original_amount)}</span>}{fmtNum(d.amount)}</span>
                      </div>
                    ))}
                  </div>
                  {bd.data.lines.length > 0 && (
                    <div className="divide-y divide-slate-100 border-t border-slate-200 bg-slate-50">
                      {bd.data.lines.map((l, i) => (
                        <div key={i} className="flex items-center justify-between gap-3 px-3.5 py-2 text-[13px]">
                          <span>{LINE_TEXT[l.kind] || l.kind}{l.reason ? ` — ${l.reason}` : ''}</span>
                          <span className={`whitespace-nowrap tabular-nums ${l.amount < 0 ? 'text-red-700' : 'text-emerald-700'}`}>{l.amount < 0 ? '−' : '+'} {fmtNum(Math.abs(l.amount))}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          {edited.edited_at && !voided && (
            <div className="rounded-xl bg-amber-50 px-3 py-2.5 text-[13px] text-amber-800">
              Edited by {editedBy || 'unknown'} on {fmtDate(edited.edited_at)}: {edited.edit_reason || 'no reason recorded'}{edited.original_amount !== null && edited.original_amount !== undefined ? ` (was ${rs(edited.original_amount)})` : ''}
            </div>
          )}
          {voided && (
            <div className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5">
              <Cap>Voided</Cap>
              <div className="mt-0.5">By {(pay && p ? p.voided_by_name : entry.voided_by) || 'unknown'} on {fmtDate(pay && p ? p.voided_at : entry.voided_at)}</div>
              <div className="mt-0.5 text-[13px] text-slate-500">{(pay && p ? p.void_reason : entry.void_reason) || '—'}</div>
            </div>
          )}
        </>
      )}

      {mode === 'edit' && (
        <>
          {error && <ErrorNote>{error}</ErrorNote>}
          {amountLocked ? (
            <div className="rounded-xl bg-slate-100 px-3 py-2.5 text-[13px] text-slate-600">This payout covers {dayCount} day{dayCount === 1 ? '' : 's'}, so its amount can’t be changed. To change the days, void it and record a new one. Owed now stays at {rs(owedNow)}.</div>
          ) : (
            <Field label="Amount (LKR)"><input data-autofocus type="text" inputMode="decimal" aria-label="Amount" value={form.amount} onChange={(e) => set({ amount: digitsOnly(e.target.value) })} className={`${FIELD} text-right text-lg font-semibold tabular-nums`} /></Field>
          )}
          <Field label="Salary month"><SalaryMonthSelect value={form.month} onChange={(v) => set({ month: v })} className={FIELD} /></Field>
          <Field label={pay ? 'Payment date' : 'Date'}><div className="w-52"><DateInput value={form.date} max={todayISO()} onChange={(e) => set({ date: e.target.value })} className={FIELD} required /></div></Field>
          {pay && (
            <>
              <Field label="Method"><MethodChips value={form.method} onChange={(m) => set({ method: m })} label="Method" /></Field>
              {hasBankFields && (
                <Field label="Paid from (company account)">
                  {companyBankAccounts.filter((a) => !a.is_petty_cash).length === 0
                    ? <div className="text-[13px] text-slate-500">No company bank accounts.</div>
                    : <AccountCards items={companyBankAccounts.filter((a) => !a.is_petty_cash)} selected={form.company} idKey="account_id" labelFn={companyLabel} onSelect={(id) => set({ company: id })} />}
                </Field>
              )}
              {hasBankFields && (
                <Field label="Paid to (staff account)">
                  {bankAccounts.length === 0
                    ? <div className="text-[13px] text-slate-500">This staff member has no bank account.</div>
                    : <AccountCards items={bankAccounts} selected={form.staff} idKey="staff_bank_account_id" labelFn={staffLabel} onSelect={(id) => set({ staff: id })} />}
                </Field>
              )}
              <div className="grid grid-cols-2 gap-3.5">
                <Field label="Reference"><input type="text" aria-label="Reference" value={form.reference} onChange={(e) => set({ reference: e.target.value })} placeholder="TRF / receipt no." className={FIELD} /></Field>
                <Field label="Notes"><input type="text" aria-label="Notes" value={form.notes} onChange={(e) => set({ notes: e.target.value })} className={FIELD} /></Field>
              </div>
            </>
          )}
          {adv && <AdvancePaymentFields value={advPayment} onChange={(v) => set({ method: v.method, company: v.accountId })} accounts={companyBankAccounts} />}
          {!pay && !adv && <Field label="Note"><input type="text" aria-label="Note" value={form.note} onChange={(e) => set({ note: e.target.value })} className={FIELD} /></Field>}
          {!amountLocked && newAmount > 0 && newAmount !== amount && (
            <div className="rounded-xl bg-blue-50 px-3 py-2.5 text-[13px] font-semibold text-blue-700">Owed now goes from {rs(owedNow)} to {rs(owedAfter)}.</div>
          )}
          <div className="flex flex-col gap-3 rounded-xl border border-amber-200 bg-amber-50/60 p-3.5">
            <div className="text-[13px] text-amber-800">The record is changed in place and marked “Edited”. Company account balances follow automatically.{pay ? ' The salary sheet is regenerated but not resent.' : ''}</div>
            <Field label="Reason for the change"><input type="text" aria-label="Reason for the change" value={reason} disabled={busy} onChange={(e) => { setReason(e.target.value); setError(''); }} placeholder="e.g. Typed 45,000 instead of 54,000" className={FIELD} /></Field>
            {needsPassword && <Field label="Your password"><input type="password" aria-label="Your password" autoComplete="current-password" value={password} disabled={busy} onChange={(e) => { setPassword(e.target.value); setError(''); }} onKeyDown={(e) => { if (e.key === 'Enter') save(); }} className={FIELD} /></Field>}
          </div>
        </>
      )}

      {mode === 'void' && (
        <>
          {error && <ErrorNote>{error}</ErrorNote>}
          <div className="flex flex-col gap-3 rounded-xl border border-red-200 bg-red-50 p-3.5">
            <div className="text-[13px] leading-relaxed text-red-800">
              {pay
                ? `${rs(amount)} goes back into what is owed and is removed from the company account’s ledger. The salary sheet already sent on WhatsApp is not recalled. Only void a payout that was recorded wrongly or never sent.`
                : `${rs(amount)} ${T.sign > 0 ? 'comes off the balance' : 'goes back to the balance'}. It stays on record as voided and is not counted.`}
            </div>
            <Field label="Reason"><input data-autofocus type="text" aria-label="Reason" value={reason} disabled={busy} onChange={(e) => { setReason(e.target.value); setError(''); }} placeholder="e.g. Entered twice / wrong staff member" className={FIELD} /></Field>
            {needsPassword && <Field label="Your password"><input type="password" aria-label="Your password" autoComplete="current-password" value={password} disabled={busy} onChange={(e) => { setPassword(e.target.value); setError(''); }} onKeyDown={(e) => { if (e.key === 'Enter') confirmVoid(); }} className={FIELD} /></Field>}
          </div>
        </>
      )}
    </Drawer>
  );
}
