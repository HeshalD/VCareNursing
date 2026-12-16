// "Money statement" card on the Payouts tab: how the balance is made up, then every bonus,
// deduction, advance and payout with who recorded it. Loads its own data.
import React, { useEffect, useState } from 'react';
import DateInput, { todayISO } from '../../../components/common/DateInput';
import { Btn, Drawer, FIELD } from './StaffPayoutsTab';
import SalaryMonthSelect, { salaryMonthName, salaryMonthOf } from '../../../components/common/SalaryMonthSelect';

const num = (v) => Number(v || 0);
const rs = (n) => `Rs. ${Math.abs(num(n)).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const signed = (n) => `${num(n) < 0 ? '−' : '+'} ${rs(n)}`;
const fmtDate = (v) => (v ? new Date(v).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const fmtDay = (v) => (v ? new Date(`${v}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '');
const monthName = (k) => new Date(`${k}-01T00:00:00`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
const method = (m) => String(m || '').replace(/_/g, ' ').toLowerCase();

const TYPE = {
  PAYOUT: { label: 'Payout', cls: 'bg-blue-50 text-blue-700', sign: -1 },
  DEDUCTION: { label: 'Deduction', cls: 'bg-red-50 text-red-700', sign: -1 },
  ADVANCE: { label: 'Advance', cls: 'bg-violet-50 text-violet-700', sign: -1 },
  BONUS: { label: 'Bonus', cls: 'bg-emerald-50 text-emerald-700', sign: 1 },
};
const FILTERS = [['ALL', 'All'], ['PAYOUT', 'Payouts'], ['DEDUCTION', 'Deductions'], ['ADVANCE', 'Advances'], ['BONUS', 'Bonuses']];

// What a payout's extra line means, in plain words.
const lineText = (l) => {
  if (l.kind === 'ROUNDING') return `Rounding ${l.amount < 0 ? 'down' : 'up'}: ${signed(l.amount)}`;
  if (l.kind === 'CARRY') return l.amount < 0 ? `Already paid earlier toward these days: ${signed(l.amount)}` : `Unpaid balance from before added: ${signed(l.amount)}`;
  if (l.kind === 'ADVANCE') return `${l.reason} recovered: ${signed(l.amount)}`;
  return `${l.kind === 'BONUS' ? 'Bonus' : 'Deduction'} (${l.reason}): ${signed(l.amount)}`;
};

function Line({ label, value, sign, strong }) {
  return (
    <div className={`flex items-baseline justify-between gap-4 py-1.5 ${strong ? 'border-t-2 border-slate-300 pt-2.5 text-base font-bold' : ''}`}>
      <span className={strong ? '' : 'text-slate-600'}>{label}</span>
      <span className="tabular-nums">{sign ? `${sign} ` : ''}{num(value) < 0 ? '−' : ''}{rs(value)}</span>
    </div>
  );
}

const isoDay = (v) => new Date(v).toLocaleDateString('en-CA', { timeZone: 'Asia/Colombo' });
const Field = ({ label, children }) => <label className="flex flex-col gap-1"><span className="text-xs font-bold uppercase tracking-wide text-slate-500">{label}</span>{children}</label>;

// Edit / void one bonus, deduction or advance. Advances use their own rules: amount and date only,
// no password.
function EntryDrawer({ entry, onClose, onEditEntry, onVoidEntry, onEditAdvance, onVoidAdvance }) {
  const advance = entry.type === 'ADVANCE';
  const onEdit = advance ? (entry.advance_id && onEditAdvance) : onEditEntry;
  const onVoid = advance ? (entry.advance_id && onVoidAdvance) : onVoidEntry;
  const [mode, setMode] = useState('view');
  const [form, setForm] = useState({ amount: String(entry.amount), date: isoDay(entry.date), note: entry.note || '', month: entry.salary_month || salaryMonthOf(isoDay(entry.date)), reason: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = (k) => (e) => { setForm((f) => ({ ...f, [k]: e.target.value })); setError(''); };

  const submit = async () => {
    const reason = form.reason.trim();
    if (!reason) return setError('Enter a reason.');
    if (!advance && !form.password) return setError('Enter your password.');
    setBusy(true);
    try {
      if (mode === 'void') {
        await (advance ? onVoid(entry.advance_id, reason) : onVoid(entry.id, { reason, password: form.password }));
      } else {
        const changes = { reason };
        if (Number(form.amount) !== entry.amount) changes.amount = Number(form.amount);
        if (form.date !== isoDay(entry.date)) changes.date = form.date;
        if (!advance && form.note.trim() !== (entry.note || '')) changes.note = form.note.trim();
        if (form.month !== entry.salary_month) changes.salary_month = form.month;
        if (!advance) changes.password = form.password;
        await (advance ? onEdit(entry.advance_id, changes) : onEdit(entry.id, changes));
      }
      onClose();
    } catch (e) {
      setError(e?.message || 'Could not save');
      setBusy(false);
    }
    return undefined;
  };

  const label = TYPE[entry.type].label;
  const footer = entry.voided ? null : mode === 'view' ? (onEdit || onVoid ? (
    <>
      {onEdit && <Btn className="flex-1" onClick={() => setMode('edit')}>Edit {label.toLowerCase()}</Btn>}
      {onVoid && <Btn tone="dangerOutline" className="flex-1" onClick={() => setMode('void')}>Void {label.toLowerCase()}</Btn>}
    </>
  ) : null) : (
    <>
      <Btn className="flex-1" disabled={busy} onClick={() => { setMode('view'); setError(''); }}>Cancel</Btn>
      <Btn tone={mode === 'void' ? 'danger' : 'primary'} className="flex-1" disabled={busy} onClick={submit}>
        {busy ? 'Saving…' : mode === 'void' ? 'Confirm void' : 'Save changes'}
      </Btn>
    </>
  );

  return (
    <Drawer open onClose={onClose} label={`${label} details`} title={`${label} · ${rs(entry.amount)}`} subtitle={fmtDate(entry.date)} footer={footer}>
      <div>
        <div>{entry.note || 'No note'}</div>
        {entry.salary_month && <div className="text-[13px] font-semibold">{salaryMonthName(entry.salary_month)} salary</div>}
        <div className="text-[13px] text-slate-500">Added by {entry.by || 'not recorded'}</div>
        {entry.edited_at && <div className="text-[13px] text-amber-700">Edited by {entry.edited_by || 'unknown'} on {fmtDate(entry.edited_at)}: {entry.edit_reason}{entry.original_amount !== null && ` (was ${rs(entry.original_amount)})`}</div>}
        {entry.from_payout && <div className="text-[13px] text-slate-500">Entered on the payout of {fmtDate(entry.from_payout.paid_at)}. That payout’s amount stays as it is; only the balance changes.</div>}
        {entry.voided && <div className="mt-2 text-[13px]">Voided by {entry.voided_by || 'unknown'} on {fmtDate(entry.voided_at)}: {entry.void_reason}</div>}
      </div>
      {mode === 'edit' && (
        <>
          <Field label="Amount (LKR)"><input type="number" min="0.01" step="0.01" data-autofocus onWheel={(e) => e.target.blur()} value={form.amount} onChange={set('amount')} className={FIELD} /></Field>
          <Field label="Salary month"><SalaryMonthSelect value={form.month} onChange={(v) => { setForm((f) => ({ ...f, month: v })); setError(''); }} className={FIELD} /></Field>
          <Field label="Date"><DateInput value={form.date} max={todayISO()} onChange={set('date')} className={FIELD} /></Field>
          {!advance && <Field label="Note"><input type="text" value={form.note} onChange={set('note')} className={FIELD} /></Field>}
        </>
      )}
      {mode === 'void' && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-red-700">{entry.type === 'BONUS' ? `${rs(entry.amount)} comes off the balance.` : `${rs(entry.amount)} goes back to the balance.`} It stays on the statement as voided.</div>}
      {mode !== 'view' && (
        <>
          <Field label="Reason for this change"><input type="text" value={form.reason} onChange={set('reason')} className={FIELD} /></Field>
          {!advance && <Field label="Your password"><input type="password" autoComplete="current-password" value={form.password} onChange={set('password')} className={FIELD} /></Field>}
        </>
      )}
      {error && <div role="alert" className="text-red-700">{error}</div>}
    </Drawer>
  );
}

export default function StaffMoneyStatement({ load, refreshKey, onOpenPayout, onEditEntry, onVoidEntry, onEditAdvance, onVoidAdvance }) {
  const [openId, setOpenId] = useState(null);
  const [state, setState] = useState({ loading: true, data: null, error: '' });
  const [filter, setFilter] = useState('ALL');

  useEffect(() => {
    let alive = true;
    load()
      .then((data) => alive && setState({ loading: false, data, error: '' }))
      .catch((e) => alive && setState({ loading: false, data: null, error: e?.message || 'Failed to load the statement' }));
    return () => { alive = false; };
    // `load` is a new function on every render; refreshKey says when the money changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  const { loading, data, error } = state;
  if (loading) return <div className="h-40 animate-pulse rounded-lg border border-slate-200 bg-slate-50" />;
  if (error || !data) return <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error || 'No statement'}</div>;

  const t = data.totals;
  const open = data.entries.find((e) => e.id === openId) || null;
  const shown = data.entries.filter((e) => filter === 'ALL' || e.type === filter);
  const count = (k) => (k === 'ALL' ? data.entries.length : data.entries.filter((e) => e.type === k).length);

  return (
    <div className="overflow-hidden rounded-lg border border-slate-200 bg-white text-sm text-slate-800">
      <div className="border-b border-slate-200 px-6 py-4">
        <div className="text-base font-semibold text-slate-900">Money statement</div>
        <div className="text-[13px] text-slate-500">Everything that makes up this balance. Click a row to view, edit or void it.</div>
        <div className="mt-3 max-w-md">
          <Line label="Salary earned" value={t.earned} />
          <Line label="Bonuses" value={t.bonuses} sign="+" />
          <Line label="Deductions" value={t.deductions} sign="−" />
          <Line label="Advances" value={t.advances} sign="−" />
          <Line label="Paid out" value={t.paid} sign="−" />
          {t.unexplained !== 0 && <div className="text-amber-700"><Line label="Not explained by any record" value={t.unexplained} sign={t.unexplained > 0 ? '+' : ''} /></div>}
          <Line label={t.balance < 0 ? 'Staff owes the company' : 'Still owed to staff'} value={t.balance} strong />
        </div>
        {data.paid_by_month?.length > 0 && (
          <details className="mt-3 max-w-md" open>
            <summary className="cursor-pointer text-[13px] font-semibold text-blue-600">Paid out by salary month</summary>
            {data.paid_by_month.map((m) => <Line key={m.month} label={`${salaryMonthName(m.month)} salary`} value={m.amount} />)}
          </details>
        )}
        {data.months.length > 0 && (
          <details className="mt-3 max-w-md">
            <summary className="cursor-pointer text-[13px] font-semibold text-blue-600">Salary earned by month</summary>
            {data.months.map((m) => <Line key={m.month} label={`${monthName(m.month)} · ${m.days} day${m.days === 1 ? '' : 's'}`} value={m.amount} />)}
          </details>
        )}
      </div>

      <div className="flex flex-wrap gap-2 border-b border-slate-200 px-6 py-3">
        {FILTERS.map(([k, label]) => (
          <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}
            className={`rounded-full border px-3 py-1 text-[13px] font-semibold ${filter === k ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'}`}>
            {label} · {count(k)}
          </button>
        ))}
      </div>

      {!shown.length && <div className="px-6 py-8 text-center text-slate-500">Nothing recorded.</div>}
      <ul>
        {shown.map((e) => {
          const type = TYPE[e.type];
          return (
            <li key={e.id} role="button" tabIndex={0}
              onClick={() => (e.type === 'PAYOUT' ? onOpenPayout(e.id) : setOpenId(e.id))}
              onKeyDown={(k) => { if (k.key === 'Enter') k.currentTarget.click(); }}
              className={`flex cursor-pointer items-start gap-4 border-b border-slate-100 px-6 py-3 last:border-b-0 hover:bg-blue-50/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600 ${e.voided ? 'bg-slate-50 text-slate-400' : ''}`}>
              <div className="w-24 shrink-0 tabular-nums">{fmtDate(e.date)}</div>
              <div className="min-w-0 flex-1">
                <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${e.voided ? 'bg-slate-200 text-slate-600' : type.cls}`}>{e.voided ? 'Voided payout' : type.label}</span>
                {e.salary_month && <span className="ml-2 rounded-full border border-slate-300 px-2 py-0.5 text-xs font-semibold text-slate-600">{salaryMonthName(e.salary_month, 'short')} salary</span>}
                {e.note && <span className="ml-2 break-words">{e.note}</span>}
                {e.edited_at && <span className="ml-2 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10.5px] font-semibold text-amber-700">Edited</span>}
                <div className="mt-1 text-[13px] text-slate-500">
                  {e.type === 'PAYOUT' ? 'Paid' : 'Added'} by <b className="font-semibold">{e.by || 'not recorded'}</b>
                  {e.method ? ` · ${method(e.method)}` : ''}
                  {e.period_from ? ` · for work ${fmtDay(e.period_from)} – ${fmtDay(e.period_to)}` : ''}
                </div>
                {e.from_payout && <div className="text-[13px] text-slate-500">{e.from_payout.kind === 'ROUNDING' ? 'Rounding adjustment' : 'Entered'} on the payout of {fmtDate(e.from_payout.paid_at)}</div>}
                {e.voided && <div className="text-[13px]">Voided by {e.voided_by || 'unknown'} on {fmtDate(e.voided_at)}{e.void_reason ? `: ${e.void_reason}` : ''}. Not counted.</div>}
                {e.lines?.map((l, i) => <div key={i} className="text-[13px] text-slate-500">↳ {lineText(l)}</div>)}
                {e.type === 'PAYOUT' && !e.lines?.some((l) => l.kind === 'ROUNDING') && <div className="text-[13px] text-slate-400">No rounding adjustment</div>}
              </div>
              <div className={`shrink-0 text-right font-semibold tabular-nums ${e.voided ? 'line-through' : type.sign > 0 ? 'text-emerald-700' : 'text-slate-900'}`}>
                {type.sign > 0 ? '+' : '−'} {rs(e.amount)}
              </div>
            </li>
          );
        })}
      </ul>
      {open && <EntryDrawer key={open.id} entry={open} onClose={() => setOpenId(null)}
        onEditEntry={onEditEntry} onVoidEntry={onVoidEntry} onEditAdvance={onEditAdvance} onVoidAdvance={onVoidAdvance} />}
    </div>
  );
}
