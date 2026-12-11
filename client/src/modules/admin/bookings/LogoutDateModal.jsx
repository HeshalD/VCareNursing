// "Correct log-out date" popup for a live-in staff member who was logged out at a swap but
// stayed on alongside the new one. Shows, day by day, who gets paid and whether the client is
// charged a second time. The server does all the money work (services/logoutDateCorrection.js).
import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Info, Loader2, X } from 'lucide-react';
import { formatRs, localDateISO } from './dayDisplay';

const parseISO = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d); };
const fmtShort = (iso) => (iso ? parseISO(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '—');
const fmtLong = (iso) => (iso ? parseISO(iso).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${formatRs(Math.abs(n))}`;

const BTN = 'inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-3.5 text-[13px] font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50';
const INPUT = 'h-9 rounded-md border border-slate-300 px-2.5 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100';
const LABEL = 'text-xs font-bold uppercase tracking-wide text-slate-500';
const ROW = 'grid grid-cols-[88px_1fr_1fr_1fr] gap-x-3 px-3 py-2';

// A tickable money cell: checkbox plus the amount, editable while ticked.
function PickAmount({ label, checked, amount, onCheck, onAmount, lockedAmount = false }) {
  return (
    <div className="flex items-center gap-2">
      <input type="checkbox" aria-label={label} checked={checked} onChange={e => onCheck(e.target.checked)} />
      <input type="number" min="0" step="any" aria-label={`${label} amount`} value={amount} disabled={!checked || lockedAmount}
        onChange={e => onAmount(e.target.value)} onWheel={e => e.currentTarget.blur()}
        className="h-8 w-24 rounded-md border border-slate-300 px-2 tabular-nums outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100 disabled:bg-slate-50 disabled:text-slate-400" />
    </div>
  );
}

function PayCell({ side, day, choice, setChoice, prefix }) {
  const label = `Pay ${side.name} for ${fmtShort(day)}`;
  if (side.editable) {
    return (
      <PickAmount label={label} checked={side.pay} amount={choice[`${prefix}_amount`] ?? side.amount}
        onCheck={(v) => setChoice(day, { [`${prefix}_pay`]: v })}
        onAmount={(v) => setChoice(day, { [`${prefix}_amount`]: v })} />
    );
  }
  const view = {
    KEEP_PAID: [`Already paid ${formatRs(side.amount)}`, 'text-slate-600'],
    REVERSE: [`Reversed −${formatRs(side.amount)}`, 'text-red-700 font-semibold'],
    REMOVE: ['Day removed (no pay)', 'text-slate-500'],
    KEEP_UNPAID: ['Not paid (unchanged)', 'text-slate-500'],
  }[side.action] || ['—', 'text-slate-400'];
  return <div className={view[1]}>{view[0]}</div>;
}

function ChargeCell({ charge, day, choice, setChoice }) {
  if (charge.unavailable) return <div className="text-xs text-slate-500">{charge.unavailable}</div>;
  // The box holds the extra charge only, so spell out what the client pays for the day.
  const extra = choice.charge_amount ?? charge.amount;
  const total = charge.base_amount != null && (
    <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
      {charge.charge
        ? `Day total ${formatRs(charge.base_amount + Number(extra || 0))} (${formatRs(charge.base_amount)} already billed)`
        : `Day total ${formatRs(charge.base_amount)}`}
    </div>
  );
  if (charge.editable) {
    // An existing second charge can be kept or cancelled; its amount is changed by doing both.
    const existing = charge.action === 'KEEP' || charge.action === 'CANCEL';
    return (
      <div>
        <PickAmount label={`Charge the client again for ${fmtShort(day)}`} checked={charge.charge}
          amount={existing ? charge.amount : (choice.charge_amount ?? charge.amount)} lockedAmount={existing}
          onCheck={(v) => setChoice(day, { charge: v })}
          onAmount={(v) => setChoice(day, { charge_amount: v })} />
        {charge.action === 'CANCEL' && <div className="mt-0.5 text-xs text-red-700">Extra charge will be cancelled</div>}
        {total}
      </div>
    );
  }
  if (charge.action === 'CANCEL') return <div className="font-semibold text-red-700">Cancelled −{formatRs(charge.amount)}</div>;
  return <div className="text-slate-400">—</div>;
}

/**
 * @param row        allocation row of the staff member whose log-out is being corrected
 * @param onPreview  (payload) => Promise<preview>
 * @param onApply    (payload) => Promise<{ message }>   preview payload + expected values + reason
 */
export default function LogoutDateModal({ row, onPreview, onApply, onClose }) {
  const [initialDate] = useState(row.endISO);
  const [date, setDate] = useState(row.endISO);
  const [time, setTime] = useState('');
  const [choices, setChoices] = useState({});
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState(null);
  const [previewKey, setPreviewKey] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState('');
  const seq = useRef(0);

  const payload = { assignment_id: row.id, new_date: date, ...(time ? { new_time: time } : {}), choices };
  const key = JSON.stringify(payload);
  const checking = !!date && previewKey !== key;

  const setChoice = (day, patch) => setChoices(c => ({ ...c, [day]: { ...(c[day] || {}), ...patch } }));

  // Re-check whenever the inputs change (small debounce so typing doesn't spam).
  useEffect(() => {
    if (!date || done) return undefined;
    const my = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const res = await onPreview(payload);
        if (my !== seq.current) return;
        setPreview(res); setError('');
      } catch (err) {
        if (my !== seq.current) return;
        setPreview(null); setError(err?.message || 'Could not check this change');
      }
      setPreviewKey(key);
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !submitting) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const canSubmit = preview?.ok && preview.has_changes && reason.trim().length >= 3 && !checking && !submitting && !done;

  const submit = async () => {
    setSubmitting(true); setError('');
    try {
      const res = await onApply({
        ...payload, expected_current_date: preview.current_date, expected_totals: preview.totals, reason: reason.trim(),
      });
      setDone(res?.message || 'Log-out date corrected.');
    } catch (err) {
      setError(err?.message || 'Failed to correct the log-out date');
    } finally {
      setSubmitting(false);
    }
  };

  const outName = preview?.outgoing?.name || row.name;
  const inName = preview?.incoming?.name;
  const bounds = preview?.bounds;
  const showDays = preview && preview.days.length > 0;

  return (
    <>
      <button type="button" aria-label="Close" className="fixed inset-0 z-[60] bg-slate-900/40" onClick={() => !submitting && onClose()} tabIndex={-1} />
      <div className="pointer-events-none fixed inset-0 z-[70] flex items-center justify-center p-4">
        <div role="dialog" aria-modal="true" aria-label="Correct log-out date" className="pointer-events-auto flex max-h-[90vh] w-full max-w-[760px] flex-col rounded-lg border border-slate-200 bg-white text-slate-900 shadow-2xl">
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div>
              <div className="text-[17px] font-semibold">Correct log-out date</div>
              <div className="mt-1 text-[13px] text-slate-600">
                {outName} · logged out on {fmtLong(preview?.current_date || initialDate || localDateISO())}
                {inName ? ` · kept alongside ${inName}` : ''}
              </div>
            </div>
            <button type="button" onClick={onClose} disabled={submitting} className="rounded p-1 text-slate-500 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600" aria-label="Close"><X className="h-5 w-5" /></button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4 text-sm [&>*]:flex-none">
            {done ? (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-emerald-800">{done}</div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1">
                    <span className={LABEL}>Actual log-out date</span>
                    <input type="date" value={date} min={bounds?.earliest} max={bounds?.latest} onChange={e => setDate(e.target.value)} className={INPUT} />
                    {bounds && <span className="text-xs text-slate-500">{fmtShort(bounds.earliest)} to {fmtShort(bounds.latest)}</span>}
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className={LABEL}>Log-out time</span>
                    <input type="time" value={time || preview?.new_time || ''} onChange={e => setTime(e.target.value)} className={INPUT} />
                  </label>
                </div>

                {checking && <div className="flex items-center gap-2 text-[13px] text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />Checking…</div>}

                {preview?.blocks.length > 0 && (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-red-800">
                    <div className="mb-1 flex items-center gap-1.5 font-semibold"><AlertTriangle className="h-4 w-4" />Can't save this</div>
                    <ul className="list-disc pl-5">{preview.blocks.map(b => <li key={b}>{b}</li>)}</ul>
                  </div>
                )}

                {showDays && (
                  <>
                    <div className="overflow-hidden rounded-lg border border-slate-200">
                      <div className={`${ROW} border-b border-slate-200 bg-slate-50 ${LABEL}`}>
                        <div>Day</div>
                        <div>Pay {outName}</div>
                        <div>Pay {inName}</div>
                        <div>Extra client charge</div>
                      </div>
                      {preview.days.map(day => {
                        const d = day.service_date;
                        const choice = choices[d] || {};
                        return (
                          <div key={d} className={`${ROW} items-center border-b border-slate-100 last:border-b-0 ${day.is_new ? 'bg-blue-50/60' : ''}`}>
                            <div>
                              <div className="font-semibold tabular-nums">{fmtShort(d)}</div>
                              {day.is_new && <div className="text-xs text-blue-700">Log-out</div>}
                            </div>
                            <PayCell side={day.outgoing} day={d} choice={choice} setChoice={setChoice} prefix="outgoing" />
                            <PayCell side={day.incoming} day={d} choice={choice} setChoice={setChoice} prefix="incoming" />
                            <ChargeCell charge={day.charge} day={d} choice={choice} setChoice={setChoice} />
                          </div>
                        );
                      })}
                    </div>

                    <div className="grid grid-cols-3 gap-3">
                      {[[outName, preview.totals.outgoing], [inName, preview.totals.incoming], ['Extra client charges', preview.totals.client]].map(([label, value], i) => (
                        <div key={i} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                          <div className="text-xs text-slate-500">{label}</div>
                          <div className={`text-base font-bold tabular-nums ${value > 0 ? 'text-emerald-700' : value < 0 ? 'text-red-700' : 'text-slate-700'}`}>{signed(value)}</div>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {preview?.notices.length > 0 && (
                  <ul className="flex flex-col gap-1 text-[13px] text-amber-800">
                    {preview.notices.map(n => <li key={n} className="flex gap-1.5"><Info className="mt-0.5 h-3.5 w-3.5 flex-none" />{n}</li>)}
                  </ul>
                )}

                {showDays && (
                  <label className="flex flex-col gap-1">
                    <span className={LABEL}>Reason</span>
                    <textarea value={reason} onChange={e => setReason(e.target.value)} rows={2} placeholder="e.g. Client kept both staff until the 12th"
                      className="rounded-md border border-slate-300 px-2.5 py-2 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100" />
                  </label>
                )}
                {error && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-red-800">{error}</div>}
              </>
            )}
          </div>

          <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-3.5">
            <button type="button" onClick={onClose} disabled={submitting} className={`${BTN} border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>{done ? 'Close' : 'Cancel'}</button>
            {!done && (
              <button type="button" onClick={submit} disabled={!canSubmit} className={`${BTN} border-blue-600 bg-blue-600 text-white hover:bg-blue-700`}>
                {submitting && <Loader2 className="h-4 w-4 animate-spin" />}Save correction
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
