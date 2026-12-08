// Live-in staff line for the Allocation history tab: one coloured stretch per staff member,
// with a circle at each swap (handoff). An admin with BOOKING_MOVE_HANDOFF can drag a circle
// to another day, or click it and type a date, then review the pay changes before saving.
// Data comes in through props; the server does all the money work (services/handoffMove.js).
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, GripVertical, Info, Loader2, X } from 'lucide-react';
import { formatRs, localDateISO } from './dayDisplay';

const parseISO = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d); };
const dayIdx = (iso, startISO) => Math.round((parseISO(iso) - parseISO(startISO)) / 86400000);
const addDaysISO = (iso, n) => { const d = parseISO(iso); d.setDate(d.getDate() + n); return localDateISO(d); };
const fmtShort = (iso) => (iso ? parseISO(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '—');
const fmtLong = (iso) => (iso ? parseISO(iso).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const minISO = (...xs) => xs.filter(Boolean).sort()[0];
const maxISO = (...xs) => xs.filter(Boolean).sort().pop();

const BTN = 'inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-3.5 text-[13px] font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50';

// What one staff member's row on one day turns into (see handoffMove.js planSide).
const ACTION_VIEW = {
  KEEP_PAID: (s) => ({ text: `Paid ${formatRs(s.current_amount)} (kept)`, tone: 'text-slate-600' }),
  PAY: (s) => ({ text: `Paid +${formatRs(s.delta)}`, tone: 'text-emerald-700 font-semibold' }),
  CREATE_PAY: (s) => ({ text: `Paid +${formatRs(s.delta)}`, tone: 'text-emerald-700 font-semibold' }),
  REVERSE: (s) => ({ text: `Reversed −${formatRs(-s.delta)}`, tone: 'text-red-700 font-semibold' }),
  SKIP: () => ({ text: 'Not paid', tone: 'text-slate-600' }),
  CREATE_SKIP: () => ({ text: 'Not paid', tone: 'text-slate-600' }),
  KEEP_UNPAID: (s) => ({ text: s.current_status === 'REVOKED' ? 'Revoked (unchanged)' : 'Not paid (unchanged)', tone: 'text-slate-500' }),
  REMOVE: () => ({ text: 'Day removed (no pay)', tone: 'text-slate-500' }),
  NOTHING: () => ({ text: '—', tone: 'text-slate-400' }),
};
const sideView = (s) => (ACTION_VIEW[s.action] || ACTION_VIEW.NOTHING)(s);

/**
 * @param rows       allocation rows (buildAllocationRows output, decorated with color)
 * @param canMove    may the user move swaps (BOOKING_MOVE_HANDOFF and live-in)
 * @param onPreview  (payload) => Promise<preview>   payload: { incoming_assignment_id, new_date, new_time, handoff_pay }
 * @param onMove     (payload) => Promise<{ message }>  payload: preview payload + { expected_old_date, reason }
 */
export default function HandoffTimeline({ rows = [], canMove = false, onPreview, onMove }) {
  const today = localDateISO();

  // The single staff line: no shifts, no makeups, nothing still scheduled.
  const line = useMemo(() => rows
    .filter(r => !r.shiftSlotId && !r.isMakeup && r.startISO && r.statusKey !== 'SCHEDULED')
    .sort((a, b) => a.startISO.localeCompare(b.startISO) || new Date(a.assignedOn || 0) - new Date(b.assignedOn || 0)), [rows]);

  // A handoff = an ended assignment whose last day is the next one's first day.
  const handoffs = useMemo(() => {
    const out = [];
    for (let i = 1; i < line.length; i++) {
      const prev = line[i - 1];
      const next = line[i];
      if (prev.statusKey !== 'COMPLETED' || prev.endISO !== next.startISO) continue;
      const earliest = addDaysISO(prev.startISO, 1);
      const latest = minISO(today, next.endISO ? addDaysISO(next.endISO, -1) : null);
      out.push({ key: next.id, outgoing: prev, incoming: next, date: next.startISO, earliest, latest });
    }
    return out;
  }, [line, today]);

  const range = useMemo(() => {
    if (!line.length) return null;
    const start = line[0].startISO;
    const end = maxISO(today, ...line.map(r => r.endISO || r.startISO));
    return { start, end, total: Math.max(1, dayIdx(end, start) + 1) };
  }, [line, today]);

  // Live drag state: { key, date } while a circle is being dragged.
  const [drag, setDrag] = useState(null);
  const [modal, setModal] = useState(null);
  const trackRef = useRef(null);
  const dragMoved = useRef(false);

  if (!range || line.length < 2) return null;

  const pct = (i) => `${(i / range.total) * 100}%`;
  const dateAt = (clientX) => {
    const rect = trackRef.current.getBoundingClientRect();
    const i = Math.floor(((clientX - rect.left) / rect.width) * range.total);
    return addDaysISO(range.start, Math.max(0, Math.min(range.total - 1, i)));
  };
  const clamp = (h, iso) => minISO(maxISO(iso, h.earliest), h.latest);
  const dateOf = (h) => (drag?.key === h.key ? drag.date : h.date);

  const openModal = (h, date) => setModal({ handoff: h, date });

  const onPointerDown = (e, h) => {
    if (!canMove) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragMoved.current = false;
    setDrag({ key: h.key, date: h.date });
  };
  const onPointerMove = (e, h) => {
    if (!drag || drag.key !== h.key) return;
    const d = clamp(h, dateAt(e.clientX));
    if (d !== drag.date) { dragMoved.current = true; setDrag({ key: h.key, date: d }); }
  };
  const onPointerUp = (h) => {
    if (!drag || drag.key !== h.key) return;
    const d = drag.date;
    setDrag(null);
    openModal(h, dragMoved.current ? d : h.date);
  };
  const onKeyDown = (e, h) => {
    if (!canMove) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const base = drag?.key === h.key ? drag.date : h.date;
      setDrag({ key: h.key, date: clamp(h, addDaysISO(base, e.key === 'ArrowLeft' ? -1 : 1)) });
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const d = drag?.key === h.key ? drag.date : h.date;
      setDrag(null);
      openModal(h, d);
    } else if (e.key === 'Escape') {
      setDrag(null);
    }
  };

  // Coloured stretches, following any circle being dragged.
  const segments = line.map((r, i) => {
    const inbound = handoffs.find(h => h.incoming.id === r.id);
    const outbound = handoffs.find(h => h.outgoing.id === r.id);
    const startI = inbound ? dayIdx(dateOf(inbound), range.start) + 0.5 : dayIdx(r.startISO, range.start);
    let endI;
    if (outbound) endI = dayIdx(dateOf(outbound), range.start) + 0.5;
    else if (r.endISO) endI = dayIdx(r.endISO, range.start) + (line[i + 1]?.startISO === r.endISO ? 0.5 : 1);
    else endI = dayIdx(today, range.start) + 1;
    return { r, startI, endI: Math.max(endI, startI + 0.25) };
  });

  const tickEvery = range.total <= 31 ? 1 : range.total <= 90 ? 7 : 30;
  const todayI = dayIdx(today, range.start);

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-bold uppercase tracking-wide text-slate-500">Staff swaps</div>
          <div className="mt-0.5 text-[13px] text-slate-500">
            {canMove
              ? 'Drag a circle to the day the swap really happened, or click it to type the date.'
              : 'Each circle is a swap between two staff members.'}
          </div>
        </div>
        {handoffs.length === 0 && <span className="text-[13px] text-slate-500">No back-to-back swaps on this booking.</span>}
      </div>

      <div className="px-3 pb-1 pt-7">
        <div ref={trackRef} className="relative h-3 select-none">
          <div className="absolute inset-0 rounded-full bg-slate-100" />
          {tickEvery && Array.from({ length: Math.floor((range.total - 1) / tickEvery) + 1 }, (_, k) => k * tickEvery).map(i => (
            <div key={`t${i}`} className="absolute top-full mt-0.5 h-1.5 w-px bg-slate-300" style={{ left: pct(i + 0.5) }} />
          ))}
          {segments.map(({ r, startI, endI }) => (
            <div key={r.id} title={r.name} className="absolute inset-y-0 rounded-full"
              style={{ left: pct(startI), width: pct(endI - startI), background: r.color?.solid || '#94a3b8' }} />
          ))}
          {todayI >= 0 && todayI < range.total && (
            <div className="absolute -inset-y-2 w-0.5 bg-slate-900/70" style={{ left: pct(todayI + 0.5) }} title="Today" />
          )}
          {handoffs.map(h => {
            const d = dateOf(h);
            const moving = drag?.key === h.key;
            const changed = moving && d !== h.date;
            return (
              <div key={h.key} className="absolute top-1/2" style={{ left: pct(dayIdx(d, range.start) + 0.5) }}>
                {(moving || changed) && (
                  <div className="pointer-events-none absolute bottom-5 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-slate-900 px-2 py-1 text-xs font-semibold text-white shadow">
                    {fmtShort(d)}{changed ? ` (was ${fmtShort(h.date)})` : ''}
                  </div>
                )}
                <button
                  type="button"
                  aria-label={`Swap ${h.outgoing.name} to ${h.incoming.name} on ${fmtLong(d)}${canMove ? '. Arrow keys move it a day, Enter to review.' : ''}`}
                  onPointerDown={(e) => onPointerDown(e, h)}
                  onPointerMove={(e) => onPointerMove(e, h)}
                  onPointerUp={() => onPointerUp(h)}
                  onPointerCancel={() => setDrag(null)}
                  onKeyDown={(e) => onKeyDown(e, h)}
                  onBlur={() => { if (drag?.key === h.key && !dragMoved.current) setDrag(null); }}
                  title={`${h.outgoing.name} → ${h.incoming.name} · ${fmtShort(h.date)}`}
                  className={`relative -ml-[11px] -mt-[11px] block h-[22px] w-[22px] touch-none rounded-full border-[3px] bg-white shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 ${canMove ? (moving ? 'cursor-grabbing scale-125' : 'cursor-grab hover:scale-110') : 'cursor-default'} transition-transform`}
                  style={{ borderColor: h.incoming.color?.solid || '#334155' }}
                >
                  <span className="absolute inset-[3px] rounded-full" style={{ background: h.outgoing.color?.solid || '#94a3b8' }} />
                </button>
              </div>
            );
          })}
        </div>
        <div className="relative mt-4 h-4 text-xs text-slate-500">
          <span className="absolute left-0">{fmtShort(range.start)}</span>
          {todayI >= 0 && todayI < range.total && range.end === today && <span className="absolute right-0">Today · {fmtShort(today)}</span>}
          {range.end !== today && <span className="absolute right-0">{fmtShort(range.end)}</span>}
        </div>
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-[13px] text-slate-600">
        {Array.from(new Map(line.map(r => [r.profileId || r.id, r])).values()).map(r => (
          <span key={r.id} className="inline-flex items-center gap-1.5"><i className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: r.color?.solid || '#94a3b8' }} />{r.name}</span>
        ))}
      </div>

      {handoffs.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {handoffs.map(h => (
            <button key={h.key} type="button" disabled={!canMove} onClick={() => openModal(h, h.date)}
              className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-[13px] text-slate-700 enabled:hover:border-blue-300 enabled:hover:bg-blue-50 disabled:cursor-default focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600">
              <b className="tabular-nums">{fmtShort(h.date)}</b>
              <span>{h.outgoing.name}</span><ArrowRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" /><span>{h.incoming.name}</span>
              {canMove && <GripVertical className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}

      {modal && (
        <MoveHandoffModal
          handoff={modal.handoff}
          initialDate={modal.date}
          onPreview={onPreview}
          onMove={onMove}
          onClose={() => setModal(null)}
        />
      )}
    </div>
  );
}

function MoveHandoffModal({ handoff, initialDate, onPreview, onMove, onClose }) {
  const { outgoing, incoming } = handoff;
  const [date, setDate] = useState(initialDate);
  const [time, setTime] = useState('');
  const [payOut, setPayOut] = useState(true);
  const [payIn, setPayIn] = useState(false);
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState(null);
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const seq = useRef(0);

  const payload = { incoming_assignment_id: incoming.id, new_date: date, ...(time ? { new_time: time } : {}), handoff_pay: { outgoing: payOut, incoming: payIn } };

  // Re-check whenever the inputs change (small debounce so typing a date doesn't spam).
  useEffect(() => {
    if (!date || date === handoff.date) { setPreview(null); return undefined; }
    const my = ++seq.current;
    setChecking(true); setError('');
    const t = setTimeout(async () => {
      try {
        const res = await onPreview(payload);
        if (my !== seq.current) return;
        setPreview(res);
        if (!time && res?.handoff?.new_time) setTime(res.handoff.new_time);
      } catch (err) {
        if (my === seq.current) { setPreview(null); setError(err?.message || 'Could not check this move'); }
      } finally {
        if (my === seq.current) setChecking(false);
      }
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, time, payOut, payIn]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !submitting) onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const submit = async () => {
    setSubmitting(true); setError('');
    try {
      const res = await onMove({ ...payload, new_time: time || preview?.handoff?.new_time, expected_old_date: handoff.date, reason: reason.trim() });
      setDone(res?.message || 'Swap moved.');
    } catch (err) {
      setError(err?.message || 'Failed to move the swap');
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit = preview?.ok && reason.trim().length >= 3 && !checking && !submitting && !done;
  const totals = preview?.staff_totals || [];

  return (
    <>
      <button type="button" aria-label="Close" className="fixed inset-0 z-[60] bg-slate-900/40" onClick={() => !submitting && onClose()} tabIndex={-1} />
      <div className="pointer-events-none fixed inset-0 z-[70] flex items-center justify-center p-4">
        <div role="dialog" aria-modal="true" aria-label="Move swap date" className="pointer-events-auto flex max-h-[90vh] w-full max-w-[640px] flex-col rounded-lg border border-slate-200 bg-white shadow-2xl">
          <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
            <div>
              <div className="text-[17px] font-semibold text-slate-900">Move swap date</div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[13px] text-slate-600">
                <i className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: outgoing.color?.solid || '#94a3b8' }} />{outgoing.name}
                <ArrowRight className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                <i className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: incoming.color?.solid || '#94a3b8' }} />{incoming.name}
                <span className="text-slate-400">· now on {fmtLong(handoff.date)}</span>
              </div>
            </div>
            <button type="button" onClick={onClose} disabled={submitting} className="rounded p-1 text-slate-500 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600" aria-label="Close"><X className="h-5 w-5" /></button>
          </div>

          <div className="flex flex-1 flex-col gap-4 overflow-y-auto px-5 py-4 text-sm">
            {done ? (
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3.5 py-3 text-emerald-800">{done}</div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1">
                    <span className="text-xs font-bold uppercase tracking-wide text-slate-500">New swap date</span>
                    <input type="date" value={date} min={handoff.earliest} max={handoff.latest} onChange={e => setDate(e.target.value)}
                      className="h-9 rounded-md border border-slate-300 px-2.5 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100" />
                    <span className="text-xs text-slate-500">{fmtShort(handoff.earliest)} to {fmtShort(handoff.latest)}</span>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs font-bold uppercase tracking-wide text-slate-500">Swap time</span>
                    <input type="time" value={time} onChange={e => setTime(e.target.value)}
                      className="h-9 rounded-md border border-slate-300 px-2.5 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100" />
                    <span className="text-xs text-slate-500">{outgoing.name.split(' ')[0]} out, {incoming.name.split(' ')[0]} in</span>
                  </label>
                </div>

                {date === handoff.date && <div className="text-[13px] text-slate-500">Pick a different date (or drag the circle) to see what changes.</div>}

                {date !== handoff.date && (
                  <div className="rounded-lg border border-slate-200 p-3">
                    <div className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Pay on the swap day ({fmtShort(date)})</div>
                    <label className="flex items-center gap-2 py-0.5"><input type="checkbox" checked={payOut} onChange={e => setPayOut(e.target.checked)} />Pay {outgoing.name} for {fmtShort(date)}</label>
                    <label className="flex items-center gap-2 py-0.5"><input type="checkbox" checked={payIn} onChange={e => setPayIn(e.target.checked)} />Pay {incoming.name} for {fmtShort(date)}</label>
                  </div>
                )}

                {checking && <div className="flex items-center gap-2 text-[13px] text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />Checking…</div>}

                {preview && !checking && (
                  <>
                    {preview.blocks.length > 0 && (
                      <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-red-800">
                        <div className="mb-1 flex items-center gap-1.5 font-semibold"><AlertTriangle className="h-4 w-4" />Can't move it to this day</div>
                        <ul className="list-disc pl-5">{preview.blocks.map(b => <li key={b}>{b}</li>)}</ul>
                      </div>
                    )}
                    {preview.ok && (
                      <>
                        <div className="overflow-hidden rounded-lg border border-slate-200">
                          <div className="grid grid-cols-[110px_1fr_1fr] gap-x-3 border-b border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold uppercase tracking-wide text-slate-500">
                            <div>Day</div><div>{outgoing.name}</div><div>{incoming.name}</div>
                          </div>
                          {preview.days.map(day => {
                            const o = sideView(day.outgoing);
                            const n = sideView(day.incoming);
                            return (
                              <div key={day.service_date} className={`grid grid-cols-[110px_1fr_1fr] gap-x-3 border-b border-slate-100 px-3 py-2 last:border-b-0 ${day.owner === 'HANDOFF' ? 'bg-blue-50/60' : ''}`}>
                                <div>
                                  <div className="font-semibold tabular-nums">{fmtShort(day.service_date)}</div>
                                  {day.owner === 'HANDOFF' && <div className="text-xs text-blue-700">New swap day</div>}
                                  {day.was_owner === 'HANDOFF' && <div className="text-xs text-slate-500">Old swap day</div>}
                                </div>
                                <div className={o.tone}>{o.text}</div>
                                <div className={n.tone}>{n.text}</div>
                              </div>
                            );
                          })}
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                          {totals.map(t => (
                            <div key={t.role} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                              <div className="text-xs text-slate-500">{t.name}</div>
                              <div className={`text-base font-bold tabular-nums ${t.delta > 0 ? 'text-emerald-700' : t.delta < 0 ? 'text-red-700' : 'text-slate-700'}`}>
                                {t.delta > 0 ? '+' : t.delta < 0 ? '−' : ''}{formatRs(Math.abs(t.delta))}
                              </div>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                    {preview.notices.length > 0 && (
                      <ul className="flex flex-col gap-1 text-[13px] text-amber-800">
                        {preview.notices.map(n => <li key={n} className="flex gap-1.5"><Info className="mt-0.5 h-3.5 w-3.5 flex-none" />{n}</li>)}
                      </ul>
                    )}
                  </>
                )}

                {preview?.ok && (
                  <label className="flex flex-col gap-1">
                    <span className="text-xs font-bold uppercase tracking-wide text-slate-500">Reason</span>
                    <textarea value={reason} onChange={e => setReason(e.target.value)} rows={2} placeholder="e.g. Swap was logged a day late"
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
                {submitting && <Loader2 className="h-4 w-4 animate-spin" />}Move swap to {fmtShort(date)}
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
