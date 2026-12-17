import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import apiClient from '../../../api/api';
import DateInput, { todayISO } from '../../../components/common/DateInput';
import Drawer from './Drawer';
import SalaryMonthSelect, { salaryMonthName } from '../../../components/common/SalaryMonthSelect';
import { btn, cx } from './drawerUi';
import { fmt, fmtDate, num, defaultAmount, monthYearFor, PERIODS, METHOD_LABELS } from './salaryUtils';

const METHODS = [['BANK_TRANSFER', 'Bank transfer'], ['CASH', 'Cash'], ['CHEQUE', 'Cheque']];
const fieldCls = 'w-full h-10 border border-slate-300 rounded-lg px-3 text-sm bg-white outline-none focus:border-[#137A6B] focus:ring-2 focus:ring-emerald-100';
const errMsg = (e) => e?.response?.data?.message || e?.message || 'Server error';

const Row = ({ label, children }) => (
  <div className="px-3.5 py-3 border-b border-slate-100 last:border-b-0">
    <div className="text-xs font-bold uppercase tracking-wide text-slate-500">{label}</div>
    <b className="text-slate-900">{children}</b>
  </div>
);

// Pay drawer. One staff member = single flow, several = bulk flow. Both end in a review step.
export default function PayDrawer({ staffList, period, range, companyAccounts, onClose, onPaid }) {
  const [ids, setIds] = useState(() => staffList.map(s => s.staff_profile_id));
  const byId = useMemo(() => Object.fromEntries(staffList.map(s => [s.staff_profile_id, s])), [staffList]);
  const rows = ids.map(i => byId[i]).filter(Boolean);
  const single = rows.length === 1;
  const s0 = rows[0];

  const [amount, setAmount] = useState(() => String(defaultAmount(staffList[0])));
  const [amts, setAmts] = useState(() => Object.fromEntries(staffList.map(s => [s.staff_profile_id, String(defaultAmount(s))])));
  const [date, setDate] = useState(todayISO());
  const [salaryMonth, setSalaryMonth] = useState('');
  const [method, setMethod] = useState('BANK_TRANSFER');
  const [companyId, setCompanyId] = useState('');
  const [ref, setRef] = useState('');
  const [notes, setNotes] = useState('');
  const [more, setMore] = useState(false);
  const [step, setStep] = useState('form');
  const [err, setErr] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // The single flow pays to a staff bank account, so look it up.
  const [bankAccounts, setBankAccounts] = useState([]);
  const [bankLoading, setBankLoading] = useState(single);
  const soleId = single ? s0.staff_profile_id : null;
  const soleAccountId = single ? s0.staff_bank_account_id : null;
  useEffect(() => {
    if (!soleId) return undefined;
    let cancelled = false;
    apiClient.getStaffBankAccounts(soleId)
      .then(res => { if (!cancelled) setBankAccounts(res.data || []); })
      .catch(() => { if (!cancelled) setBankAccounts([]); })
      .finally(() => { if (!cancelled) setBankLoading(false); });
    return () => { cancelled = true; };
  }, [soleId]);
  const payTo = bankAccounts.find(a => a.staff_bank_account_id === soleAccountId) || bankAccounts[0] || null;

  const short = PERIODS.find(p => p.key === period)?.short || 'this period';
  const company = companyAccounts.find(a => String(a.account_id) === String(companyId));
  const amountN = parseFloat(amount) || 0;
  const bulkTotal = rows.reduce((n, s) => n + (parseFloat(amts[s.staff_profile_id]) || 0), 0);
  const total = single ? amountN : bulkTotal;

  const review = () => {
    if (!salaryMonth) return setErr('Choose which month this salary is for.');
    if (!(total > 0)) return setErr('Enter an amount greater than zero.');
    if (single && amountN > num(s0.current_earnings)) return setErr(`That is more than the total owed (${fmt(num(s0.current_earnings))}).`);
    if (!single) {
      const over = rows.find(s => (parseFloat(amts[s.staff_profile_id]) || 0) > num(s.current_earnings));
      if (over) return setErr(`${over.full_name} is paid more than they are owed.`);
      if (rows.some(s => !(parseFloat(amts[s.staff_profile_id]) > 0))) return setErr('Every amount must be greater than zero. Remove anyone you are not paying.');
    }
    if (!date) return setErr('Please enter the payment date.');
    if (method === 'BANK_TRANSFER') {
      if (single && !payTo) return setErr('No bank account on file. Choose Cash or Cheque.');
      if (!single) {
        const missing = rows.filter(s => !s.staff_bank_account_id);
        if (missing.length) return setErr(`${missing.length} staff have no bank account. Remove them or choose Cash or Cheque.`);
      }
    }
    setErr('');
    return setStep('confirm');
  };

  const confirm = async () => {
    setSubmitting(true);
    setErr('');
    try {
      if (single) {
        await apiClient.createStaffPayout(s0.staff_profile_id, {
          amount: amountN,
          company_bank_account_id: companyId || null,
          staff_bank_account_id: method === 'CASH' ? null : payTo?.staff_bank_account_id || null,
          payment_method: method,
          payment_date: date,
          reference_number: ref || null,
          notes: notes || null,
          month_year: monthYearFor(range),
          salary_month: salaryMonth,
        });
        onPaid({ paidIds: [s0.staff_profile_id], single: true, amount: amountN, name: s0.full_name, failed: [] });
      } else {
        const payouts = rows.map(s => ({
          staff_profile_id: s.staff_profile_id,
          amount: parseFloat(amts[s.staff_profile_id]),
          staff_bank_account_id: method === 'CASH' ? null : s.staff_bank_account_id || null,
        }));
        const res = await apiClient.bulkStaffPayouts(payouts, companyId || null, method, ref || null, notes || null, date, salaryMonth);
        const result = Object.fromEntries((res.results || []).map(r => [r.staff_profile_id, r]));
        const failed = rows.filter(s => result[s.staff_profile_id]?.status !== 'success')
          .map(s => ({ name: s.full_name, message: result[s.staff_profile_id]?.message || 'Failed' }));
        const paid = rows.filter(s => result[s.staff_profile_id]?.status === 'success');
        const paidTotal = paid.reduce((n, s) => n + (parseFloat(amts[s.staff_profile_id]) || 0), 0);
        onPaid({ paidIds: paid.map(s => s.staff_profile_id), single: false, amount: paidTotal, count: paid.length, failed });
      }
    } catch (e) {
      setErr(errMsg(e));
      setStep('form');
      setSubmitting(false);
    }
  };

  const removeRow = (id) => {
    const next = ids.filter(i => i !== id);
    if (next.length === 0) onClose(); else setIds(next);
  };

  const confirming = step === 'confirm';

  return (
    <Drawer
      label="Pay staff"
      title={confirming ? 'Review payment' : single ? `Pay ${s0.full_name}` : `Pay ${rows.length} staff`}
      subtitle={confirming ? 'Check the details before it is recorded' : single ? s0.designation : 'Edit or remove amounts, then pick one method for all'}
      width={520}
      onClose={onClose}
      footer={confirming ? (
        <>
          <button type="button" disabled={submitting} onClick={() => { setStep('form'); setErr(''); }} className={cx(btn.base, btn.outline)}>Back</button>
          <button type="button" disabled={submitting} onClick={confirm} className={cx(btn.base, btn.primary, 'flex-1')}>
            {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
            {submitting ? 'Processing…' : 'Confirm payment'}
          </button>
        </>
      ) : (
        <>
          <button type="button" onClick={onClose} className={cx(btn.base, btn.outline)}>Cancel</button>
          <button type="button" onClick={review} className={cx(btn.base, btn.primary, 'flex-1')}>Review payment</button>
        </>
      )}
    >
      {err && <div role="alert" className="mx-5 mt-3.5 rounded-lg bg-rose-50 text-rose-700 px-3 py-2.5 text-[13px]">{err}</div>}

      {!confirming ? (
        <div className="p-5 flex flex-col gap-[18px] overflow-y-auto">
          <div>
            <label htmlFor="pay-month" className="text-[13px] font-semibold text-slate-600">Which month is this salary for?</label>
            <SalaryMonthSelect id="pay-month" value={salaryMonth} onChange={(v) => { setSalaryMonth(v); setErr(''); }} placeholder="Choose a month" className={cx(fieldCls, 'mt-1.5')} />
          </div>
          {single ? (
            <>
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 flex flex-wrap justify-between gap-3">
                <div>
                  <div className="text-xs font-bold uppercase tracking-wide text-slate-500">To pay for {short}</div>
                  <div className="text-xl font-bold mt-0.5 tabular-nums text-amber-700">{fmt(num(s0.to_pay_in_period))}</div>
                </div>
                <div className="text-right">
                  <div className="text-xs font-bold uppercase tracking-wide text-slate-500">Total owed (all time)</div>
                  <div className="text-xl font-bold mt-0.5 tabular-nums">{fmt(Math.max(num(s0.current_earnings), 0))}</div>
                </div>
              </div>
              <div>
                <label htmlFor="pay-amount" className="text-[13px] font-semibold text-slate-600">Amount to pay (LKR)</label>
                <input
                  id="pay-amount"
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={amount}
                  onChange={e => { setAmount(e.target.value); setErr(''); }}
                  onWheel={e => e.target.blur()}
                  className={cx(fieldCls, 'mt-1.5 text-lg font-semibold')}
                />
                <div className="flex flex-wrap justify-between items-center gap-2 mt-1.5">
                  <span className="text-[13px] text-slate-500">
                    {amountN > 0 ? `Still owed after this payment: ${fmt(Math.max(num(s0.current_earnings) - amountN, 0))}` : `Total owed: ${fmt(Math.max(num(s0.current_earnings), 0))}`}
                  </span>
                  <span className="flex gap-1">
                    <button type="button" className={cx(btn.base, btn.ghost, btn.sm)} onClick={() => { setAmount(String(num(s0.to_pay_in_period))); setErr(''); }}>Period balance</button>
                    <button type="button" className={cx(btn.base, btn.ghost, btn.sm)} onClick={() => { setAmount(String(Math.max(num(s0.current_earnings), 0))); setErr(''); }}>Full outstanding</button>
                  </span>
                </div>
              </div>
            </>
          ) : (
            <div>
              <div className="text-[13px] font-semibold text-slate-600 mb-1.5">Staff and amounts</div>
              <div className="bg-white border border-slate-200 rounded-[10px] overflow-hidden">
                {rows.map(s => (
                  <div key={s.staff_profile_id} className="grid items-center gap-2.5 px-3 py-2.5 border-t border-slate-100 first:border-t-0" style={{ gridTemplateColumns: '1fr 130px 32px' }}>
                    <div className="min-w-0">
                      <div className="font-semibold text-sm text-slate-900 truncate">{s.full_name}</div>
                      <div className="text-[13px] text-slate-500">{s.staff_bank_account_id ? `Owed ${fmt(Math.max(num(s.current_earnings), 0))}` : 'No bank account'}</div>
                    </div>
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      aria-label={`Amount for ${s.full_name}`}
                      value={amts[s.staff_profile_id]}
                      onChange={e => { setAmts(p => ({ ...p, [s.staff_profile_id]: e.target.value })); setErr(''); }}
                      onWheel={e => e.target.blur()}
                      className={cx(fieldCls, '!h-[34px] text-right')}
                    />
                    <button type="button" aria-label={`Remove ${s.full_name}`} onClick={() => removeRow(s.staff_profile_id)} className="w-8 h-8 inline-flex items-center justify-center rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-100">
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
              <div className="text-right mt-2 font-bold tabular-nums">Total {fmt(bulkTotal)}</div>
            </div>
          )}

          <div>
            <label htmlFor="pay-date" className="text-[13px] font-semibold text-slate-600">Payment date</label>
            <DateInput id="pay-date" value={date} max={todayISO()} onChange={e => setDate(e.target.value)} className={cx(fieldCls, 'mt-1.5')} />
          </div>

          <div>
            <div className="text-[13px] font-semibold text-slate-600 mb-1.5">Method</div>
            <div role="group" aria-label="Method" className="flex gap-1.5">
              {METHODS.map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={method === key}
                  onClick={() => { setMethod(key); setErr(''); }}
                  className={cx('flex-1 rounded-lg border px-1.5 py-2 text-[13px] font-semibold', method === key ? 'border-[#137A6B] bg-emerald-50 text-[#0F6559]' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50')}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {method === 'BANK_TRANSFER' && (
            <div>
              <div className="text-[13px] font-semibold text-slate-600 mb-1.5">Paying from (company account) <span className="font-normal text-slate-400">· optional</span></div>
              <div className="flex flex-col gap-2">
                {companyAccounts.length === 0 && <p className="text-[13px] text-slate-500">No company accounts set up.</p>}
                {companyAccounts.map(a => {
                  const on = String(companyId) === String(a.account_id);
                  return (
                    <button
                      key={a.account_id}
                      type="button"
                      aria-pressed={on}
                      onClick={() => setCompanyId(on ? '' : a.account_id)}
                      className={cx('w-full text-left rounded-[10px] border px-3.5 py-2.5', on ? 'border-[#137A6B] bg-emerald-50' : 'border-slate-300 bg-white hover:bg-slate-50')}
                    >
                      <b className="text-sm text-slate-900">{a.account_nickname || a.bank_name}</b>
                      <span className="block text-[13px] text-slate-500">{a.account_number}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {method === 'BANK_TRANSFER' && single && (
            <div>
              <div className="text-[13px] font-semibold text-slate-600 mb-1.5">Paying to</div>
              {bankLoading ? (
                <div className="flex items-center gap-2 text-sm text-slate-400"><Loader2 className="w-4 h-4 animate-spin" /> Loading account…</div>
              ) : payTo ? (
                <div className="rounded-[10px] border border-slate-200 px-3.5 py-2.5">
                  <b className="text-sm text-slate-900">{payTo.bank_name}</b>
                  <span className="block text-[13px] text-slate-500">{payTo.account_number}{payTo.account_holder_name ? ` · ${payTo.account_holder_name}` : ''}</span>
                </div>
              ) : (
                <div className="rounded-lg bg-rose-50 text-rose-700 px-3 py-2.5 text-[13px]">No bank account on file for {s0.full_name}. Choose Cash or Cheque instead.</div>
              )}
            </div>
          )}

          <div>
            <button type="button" aria-expanded={more} onClick={() => setMore(m => !m)} className={cx(btn.base, btn.ghost, '!px-0 !h-7')}>
              {more ? 'Hide reference and notes' : 'Add reference or notes'}
            </button>
            {more && (
              <div className="flex flex-col gap-3.5 mt-2" style={{ animation: 'salFade .18s ease-out' }}>
                <div>
                  <label htmlFor="pay-ref" className="text-[13px] font-semibold text-slate-600">Reference number</label>
                  <input id="pay-ref" className={cx(fieldCls, 'mt-1.5')} placeholder="e.g. TXN-20261204" value={ref} onChange={e => setRef(e.target.value)} />
                </div>
                <div>
                  <label htmlFor="pay-notes" className="text-[13px] font-semibold text-slate-600">Notes</label>
                  <textarea id="pay-notes" rows={2} value={notes} onChange={e => setNotes(e.target.value)} className="mt-1.5 w-full border border-slate-300 rounded-lg px-3 py-2.5 text-sm resize-none outline-none focus:border-[#137A6B] focus:ring-2 focus:ring-emerald-100" />
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="p-5 flex flex-col gap-4 overflow-y-auto" style={{ animation: 'salFade .18s ease-out' }}>
          <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
            <div className="text-xs font-bold uppercase tracking-wide text-slate-500">You are paying</div>
            <div className="text-[28px] font-bold mt-0.5 tabular-nums">{fmt(total)}</div>
            <div className="text-[13px] text-slate-500">{single ? s0.full_name : `${rows.length} staff`} · on {fmtDate(`${date}T00:00:00`)}</div>
          </div>
          <div className="border border-slate-200 rounded-[10px] overflow-hidden">
            <Row label="Salary month">{salaryMonthName(salaryMonth)}</Row>
            <Row label="Method">{METHOD_LABELS[method]}</Row>
            {method === 'BANK_TRANSFER' && <Row label="Paying from">{company ? `${company.account_nickname || company.bank_name} · ${company.account_number}` : 'Not specified'}</Row>}
            {method === 'BANK_TRANSFER' && single && payTo && <Row label="Paying to">{payTo.bank_name} {payTo.account_number}</Row>}
            {ref && <Row label="Reference">{ref}</Row>}
          </div>
          {!single && (
            <div className="bg-white border border-slate-200 rounded-[10px] overflow-hidden">
              {rows.map(s => (
                <div key={s.staff_profile_id} className="flex justify-between px-3.5 py-2 border-t border-slate-100 first:border-t-0 text-sm">
                  <span>{s.full_name}</span>
                  <b className="tabular-nums">{fmt(parseFloat(amts[s.staff_profile_id]) || 0)}</b>
                </div>
              ))}
            </div>
          )}
          <p className="text-[13px] text-slate-500">Salary sheets are created for each payment and will appear under the staff member&apos;s name.</p>
        </div>
      )}
    </Drawer>
  );
}
