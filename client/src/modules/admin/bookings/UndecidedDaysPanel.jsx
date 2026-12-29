// Past days of a booking with no staff pay or client invoice decision yet.
// UndecidedDaysList is the bare list (also used by the Missed days page). UndecidedDaysPanel loads
// and saves for one booking, and sits inside the windows that close a booking: it renders nothing
// when every day is decided.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { BTN_PRIMARY, buildDecisions, dayItems, fmtDay, invoiceKey, payKey, plural } from './closedBookingUi';
import { ErrorNote } from './ModalShell';

function Decision({ label, yes, no, choice, fallback, onChange, disabled }) {
  const pill = (active, tone) => `h-7 px-2.5 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-not-allowed ${active ? tone : 'bg-white text-slate-600 hover:bg-slate-50'}`;
  const pick = (on) => onChange(choice?.on === on ? null : { on, amount: choice?.amount ?? '' });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1 truncate text-[13px] text-slate-700" title={label}>{label}</span>
      {choice?.on && (
        <input type="number" min="0" step="any" aria-label={`${label} amount`} value={choice.amount} placeholder={fallback ? String(fallback) : 'Amount'}
          onChange={(e) => onChange({ on: true, amount: e.target.value })} onWheel={(e) => e.currentTarget.blur()}
          className="h-7 w-24 rounded-md border border-slate-300 px-2 text-xs tabular-nums outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100" />
      )}
      <div className={`inline-flex overflow-hidden rounded-md border border-slate-300 ${disabled ? 'opacity-50' : ''}`} title={disabled ? "You don't have permission to decide this" : undefined}>
        <button type="button" disabled={disabled} aria-pressed={choice?.on === true} onClick={() => pick(true)} className={pill(choice?.on === true, 'bg-emerald-600 text-white')}>{yes}</button>
        <button type="button" disabled={disabled} aria-pressed={choice?.on === false} onClick={() => pick(false)} className={`border-l border-slate-300 ${pill(choice?.on === false, 'bg-slate-700 text-white')}`}>{no}</button>
      </div>
    </div>
  );
}

export function UndecidedDaysList({ days, choices, onChange, canPay, canInvoice }) {
  const set = (key, value) => {
    const next = { ...choices };
    if (value) next[key] = value; else delete next[key];
    onChange(next);
  };
  const setAll = (on) => onChange(Object.fromEntries(days.flatMap((d) => dayItems(d, { canPay, canInvoice })).map((i) => [i.key, { on, amount: '' }])));
  const quick = 'rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200';
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => setAll(true)} className={quick}>Pay &amp; invoice all</button>
        <button type="button" onClick={() => setAll(false)} className={quick}>Skip all</button>
        <button type="button" onClick={() => onChange({})} className={quick}>Clear</button>
      </div>
      <ul className="max-h-72 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200 bg-white">
        {days.map((d) => (
          <li key={d.key} className="grid gap-x-4 gap-y-1.5 px-3 py-2.5 sm:grid-cols-[150px_1fr]">
            <div className="text-[13px] font-semibold tabular-nums text-slate-900">
              {fmtDay(d.service_date)}
              {(d.shift_label || d.shift_number) && <div className="text-xs font-normal text-slate-500">{d.shift_label || `Shift ${d.shift_number}`}</div>}
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              {d.pays.map((p) => (
                <Decision key={p.assignment_id} label={`${p.staff_name}'s pay`} yes="Pay" no="Don't pay" fallback={p.amount} disabled={!canPay}
                  choice={choices[payKey(d, p)]} onChange={(v) => set(payKey(d, p), v)} />
              ))}
              {d.invoice_missing && (
                <Decision label="Client invoice" yes="Invoice" no="No charge" fallback={d.invoice_amount} disabled={!canInvoice}
                  choice={choices[invoiceKey(d)]} onChange={(v) => set(invoiceKey(d), v)} />
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * onState({ loading, count, confirmed }) keeps the parent window informed; it must let the booking be
 * closed only when count is 0 or confirmed is true, and then send confirm_undecided_days: confirmed.
 */
export default function UndecidedDaysPanel({ bookingId, through, onState, onSaved }) {
  const { hasPermission } = useAdminAuth();
  const canPay = hasPermission('ATTENDANCE_CONFIRM_SALARY');
  const canInvoice = hasPermission('BOOKING_CONFIRM_DAILY_INVOICE');
  const [days, setDays] = useState(null);
  const [choices, setChoices] = useState({});
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    setDays(null); setChoices({}); setConfirmed(false); setError('');
    try {
      const res = await apiClient.getUndecidedDays(bookingId, through);
      if (id === request.current) setDays([...(res.data?.days || [])].sort((a, b) => a.service_date.localeCompare(b.service_date)));
    } catch (err) {
      // The server checks again when the booking is closed, so a failed check here doesn't block.
      if (id === request.current) { setDays([]); setError(err.message || "Couldn't check for undecided days."); }
    }
  }, [bookingId, through]);
  useEffect(() => { if (bookingId && through) load(); }, [bookingId, through, load]);
  useEffect(() => { onState?.({ loading: days === null, count: days?.length || 0, confirmed }); }, [days, confirmed]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    const built = buildDecisions(days, choices);
    if (built.error) { setError(built.error); return; }
    setSaving(true); setError('');
    try {
      await apiClient.decideUndecidedDays(bookingId, { decisions: built.decisions, note: 'Decided when closing the booking' });
      setSaved(true);
      await load();
      await onSaved?.();
    } catch (err) { setError(err.message || 'Failed to save'); }
    finally { setSaving(false); }
  };

  if (days === null) return <div className="flex items-center gap-2 text-[13px] text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />Checking for undecided days…</div>;
  if (!days.length) {
    if (error) return <ErrorNote>{error}</ErrorNote>;
    return saved ? <div className="flex items-center gap-2 text-[13px] text-emerald-700"><CheckCircle2 className="h-4 w-4" />Every day is decided.</div> : null;
  }
  const picked = Object.keys(choices).length;
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 p-4">
      <div className="mb-1 flex items-center gap-1.5 text-sm font-bold text-amber-900"><AlertTriangle className="h-4 w-4" />{plural(days.length, 'day')} not decided yet</div>
      <p className="mb-3 text-xs text-amber-800">Nothing was paid or invoiced for these days. Decide them now, before the booking closes.</p>
      <UndecidedDaysList days={days} choices={choices} onChange={setChoices} canPay={canPay} canInvoice={canInvoice} />
      {error && <div className="mt-3"><ErrorNote>{error}</ErrorNote></div>}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-xs text-amber-900">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          Close anyway and leave them undecided
        </label>
        <button type="button" onClick={save} disabled={saving || !picked} className={BTN_PRIMARY}>
          {saving && <Loader2 className="h-4 w-4 animate-spin" />}Save {picked ? plural(picked, 'decision') : 'decisions'}
        </button>
      </div>
    </div>
  );
}
