// Step 1 of "Add days": click days on or off, or drag the mouse over several. Days that already have
// staff on the booking are locked.
import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { fmtDay, plural } from './closedBookingUi';
import { freeSlotIds, isShiftBased, monthCells, shiftMonth } from './addDaysModel';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const LOCKED = {
  BOOKED: { label: 'Already on the booking', cell: 'border-slate-200 bg-slate-200 text-slate-600' },
  MISSED: { label: 'On the booking, not paid or invoiced', cell: 'border-amber-300 bg-amber-100 text-amber-900' },
  DECIDED: { label: 'Has an old record', cell: 'border-slate-300 bg-slate-100 text-slate-500 line-through' },
};
const monthName = (m) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const NAV = 'rounded-md border border-slate-300 bg-white p-1.5 text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 disabled:cursor-not-allowed disabled:opacity-40';

export default function AddDaysCalendar({ options, selected, onChange }) {
  const { today, locked } = options;
  const thisMonth = today.slice(0, 7);
  // Opens on the month the booking ended in, with the next one beside it.
  const [left, setLeft] = useState(() => {
    const end = options.last_day.slice(0, 7);
    return end < thisMonth ? end : shiftMonth(thisMonth, -1);
  });
  const [asked, setAsked] = useState(null); // the locked day that was clicked
  const drag = useRef(null); // true = adding days, false = removing them
  const byMouse = useRef(false); // the mouse acts on press, so the click that follows is ignored

  useEffect(() => {
    const stop = () => { drag.current = null; setTimeout(() => { byMouse.current = false; }, 0); };
    window.addEventListener('pointerup', stop);
    return () => window.removeEventListener('pointerup', stop);
  }, []);

  const set = (iso, on) => onChange((prev) => {
    if (prev.has(iso) === on) return prev;
    const next = new Set(prev);
    if (on) next.add(iso); else next.delete(iso);
    return next;
  });
  const offDays = new Set(options.off_days);
  const used = Object.keys(LOCKED).filter((k) => Object.values(locked).includes(k));

  const cell = (iso, i) => {
    if (!iso) return <div key={`blank-${i}`} />;
    const day = Number(iso.slice(8));
    if (iso > today) return <div key={iso} className="flex h-10 items-center justify-center text-[13px] text-slate-300">{day}</div>;
    const lock = LOCKED[locked[iso]];
    if (lock) {
      return <button key={iso} type="button" aria-label={`${fmtDay(iso)}: ${lock.label}`} title={lock.label} onClick={() => setAsked(iso)}
        className={`h-10 rounded-md border text-[13px] focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${lock.cell}`}>{day}</button>;
    }
    const on = selected.has(iso);
    const inside = isShiftBased(options) && iso >= options.first_day && iso <= options.last_day;
    const off = offDays.has(iso);
    return (
      <button key={iso} type="button" aria-label={`${fmtDay(iso)}${off ? ': normally a day off' : ''}`} title={off ? 'Normally a day off' : undefined} aria-pressed={on}
        onPointerDown={(e) => { if (e.pointerType !== 'mouse' || e.button !== 0) return; drag.current = !on; byMouse.current = true; setAsked(null); set(iso, !on); }}
        onPointerEnter={(e) => { if (e.pointerType === 'mouse' && drag.current !== null) set(iso, drag.current); }}
        // Touch and the keyboard.
        onClick={() => { if (byMouse.current) return; setAsked(null); set(iso, !on); }}
        className={`flex h-10 select-none flex-col items-center justify-center rounded-md border text-[13px] font-semibold leading-tight focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-1 ${on ? 'border-blue-600 bg-blue-600 text-white' : `${off ? 'border-dashed border-slate-400' : 'border-slate-300'} bg-white text-slate-800 hover:border-blue-500 hover:bg-blue-50`}`}>
        {day}
        {inside && !off && <span className={`text-[10px] font-medium ${on ? 'text-blue-100' : 'text-slate-500'}`}>{plural(freeSlotIds(options, iso).length, 'free shift')}</span>}
      </button>
    );
  };

  const month = (m, side) => (
    <div key={m} className="min-w-0">
      <div className="mb-2 flex h-8 items-center justify-between">
        {side === 'left' ? <button type="button" aria-label="Earlier month" onClick={() => setLeft(shiftMonth(left, -1))} className={NAV}><ChevronLeft className="h-4 w-4" /></button> : <span className="w-7" />}
        <span className="font-semibold">{monthName(m)}</span>
        {side === 'right' ? <button type="button" aria-label="Later month" disabled={m >= thisMonth} onClick={() => setLeft(shiftMonth(left, 1))} className={NAV}><ChevronRight className="h-4 w-4" /></button> : <span className="w-7" />}
      </div>
      <div className="grid grid-cols-7 gap-1">
        {WEEKDAYS.map((w) => <div key={w} className="pb-1 text-center text-xs text-slate-500">{w}</div>)}
        {monthCells(m).map(cell)}
      </div>
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2">{month(left, 'left')}{month(shiftMonth(left, 1), 'right')}</div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
        <span className="flex items-center gap-1.5"><span className="h-3 w-3 rounded-sm bg-blue-600" />Days to add</span>
        {used.map((k) => <span key={k} className="flex items-center gap-1.5"><span className={`h-3 w-3 rounded-sm border ${LOCKED[k].cell}`} />{LOCKED[k].label}</span>)}
        {offDays.size > 0 && <span className="flex items-center gap-1.5"><span className="h-3 w-3 rounded-sm border border-dashed border-slate-400 bg-white" />Normally a day off, can be added</span>}
      </div>
      {asked && (
        <p role="status" className="rounded-md bg-slate-100 px-3 py-2 text-[13px] text-slate-700">
          {fmtDay(asked)}{': '}
          {locked[asked] === 'MISSED' && <>this day is already on the booking, but its pay or invoice was never decided. <Link to={`/admin/missed-days?search=${encodeURIComponent(options.booking_code)}`} target="_blank" className="font-semibold text-blue-700 underline">Decide it in Missed days</Link></>}
          {locked[asked] === 'BOOKED' && 'this day is already on the booking.'}
          {locked[asked] === 'DECIDED' && 'this day already has a pay or invoice record. If it was revoked, use Undo revoke on the booking instead.'}
        </p>
      )}
    </div>
  );
}
