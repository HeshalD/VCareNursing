// "Add days": puts care given before a closed booking's start, or after its end, on that booking.
// Three steps: who and when, pay and invoice per day, check and save. The booking stays closed.
// All rules and money work: backend/services/closedBookingDays.js.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import apiClient from '../../../api/api';
import DateInput from '../../../components/common/DateInput';
import { formatRs } from './dayDisplay';
import { BTN_PLAIN, BTN_PRIMARY, INPUT, LABEL, addDaysISO, daysBetween, fmtDay, plural, shiftName } from './closedBookingUi';
import ModalShell, { Blocks, ErrorNote, Notices, ReasonField } from './ModalShell';
import ResumePastDaysCalendar from './ResumePastDaysCalendar';

const STEPS = ['Who and when', 'Pay and invoice', 'Check and save'];

export default function AddClosedDaysModal({ bookingId, allStaff = [], onClose, onDone }) {
  const [options, setOptions] = useState(null);
  const [step, setStep] = useState(1);
  const [side, setSide] = useState('AFTER');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [slotId, setSlotId] = useState('');
  const [staffId, setStaffId] = useState('');
  const [rate, setRate] = useState('');
  const [search, setSearch] = useState('');
  const [preview, setPreview] = useState(null);
  const [decisions, setDecisions] = useState({});
  const [offDays, setOffDays] = useState(new Set()); // not on the booking's weekly schedule
  const [reason, setReason] = useState('');
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef(0);

  const isShift = options?.service_model === 'SHIFT_BASED';
  const shifts = useMemo(() => (options ? (side === 'BEFORE' ? options.shifts_before : options.shifts_after) : []), [options, side]);

  // Starting point: the day right next to the booking, with the staff member who was on it.
  const startFrom = (opts, nextSide) => {
    const neighbour = nextSide === 'BEFORE' ? opts.first_staff : opts.last_staff;
    const day = nextSide === 'BEFORE' ? addDaysISO(opts.first_day, -1) : addDaysISO(opts.last_day, 1);
    const usable = day <= opts.today ? day : '';
    const list = nextSide === 'BEFORE' ? opts.shifts_before : opts.shifts_after;
    setSide(nextSide); setFrom(usable); setTo(usable);
    setStaffId(neighbour?.staff_profile_id || ''); setRate('');
    setSlotId((list.find((s) => s.shift_slot_id === neighbour?.shift_slot_id) || list[0])?.shift_slot_id || '');
  };

  useEffect(() => {
    let alive = true;
    apiClient.getAddDaysOptions(bookingId)
      .then((r) => { if (alive) { setOptions(r.data); if (r.data.first_day && r.data.last_day) startFrom(r.data, 'AFTER'); } })
      .catch((e) => { if (alive) setError(e.message || 'Failed to load the booking'); });
    return () => { alive = false; };
  }, [bookingId]);

  const known = options?.booking_staff.find((s) => s.staff_profile_id === staffId);
  const staff = known || allStaff.find((s) => s.staff_profile_id === staffId);
  const staffRate = Number(rate) > 0 ? Number(rate) : Number(known?.daily_rate || 0);
  const others = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (q.length < 2) return [];
    return allStaff.filter((s) => `${s.full_name || ''} ${s.staff_code || ''}`.toLowerCase().includes(q)).slice(0, 8);
  }, [search, allStaff]);

  const base = { staff_profile_id: staffId, from, to, shift_slot_id: isShift ? slotId : null, staff_rate: Number(rate) > 0 ? Number(rate) : null };
  // An off day left switched off is not sent, so nothing at all is recorded for it.
  const chosen = () => Object.entries(decisions).filter(([d, v]) => v.pay || v.invoice || !offDays.has(d)).map(([service_date, d]) => ({
    service_date, pay: Boolean(d.pay), amount: d.amount === '' ? null : Number(d.amount), invoice: Boolean(d.invoice), invoice_amount: d.invoiceAmount === '' ? null : Number(d.invoiceAmount),
  }));

  // Step 1 is checked as it is filled in; the date order is checked here so a half-typed range stays quiet.
  const complete = Boolean(staffId && from && to && from <= to && (!isShift || slotId) && staffRate > 0);
  useEffect(() => {
    if (step !== 1) return undefined;
    const id = ++latest.current;
    setPreview(null); setChecking(false);
    if (!complete) return undefined;
    setChecking(true);
    const timer = setTimeout(async () => {
      try {
        const res = await apiClient.previewAddDays(bookingId, base);
        if (id === latest.current) { setPreview(res.data); setError(''); }
      } catch (e) { if (id === latest.current) setError(e.message || 'Failed to check these days'); }
      finally { if (id === latest.current) setChecking(false); }
    }, 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, staffId, from, to, slotId, rate, complete]);

  const toStep2 = () => {
    // Off days of a weekly schedule start switched off; the server already left them out.
    const on = new Set(preview.days.map((d) => d.service_date));
    setOffDays(new Set(daysBetween(from, to).filter((d) => !on.has(d))));
    setDecisions((prev) => Object.fromEntries(daysBetween(from, to).map((d) => [d, prev[d] || { pay: on.has(d), amount: '', invoice: on.has(d), invoiceAmount: '' }])));
    setError(''); setStep(2);
  };
  const toStep3 = async () => {
    setChecking(true); setError('');
    try {
      const res = await apiClient.previewAddDays(bookingId, { ...base, days: chosen() });
      setPreview(res.data); setStep(3);
    } catch (e) { setError(e.message || 'Failed to check these days'); }
    finally { setChecking(false); }
  };
  const save = async () => {
    setSaving(true); setError('');
    try {
      const res = await apiClient.addClosedBookingDays(bookingId, {
        ...base, days: chosen(), reason: reason.trim(),
        expected: { ...preview.dates.from, staff_pay: preview.totals.staff_pay, invoiced: preview.totals.invoiced },
      });
      onDone(res.message);
    } catch (e) { setError(e.message || 'Failed to add the days'); setSaving(false); }
  };

  const busy = checking || saving;
  const footer = (
    <>
      <button type="button" disabled={saving} onClick={step === 1 ? onClose : () => { setError(''); setStep(step - 1); }} className={BTN_PLAIN}>{step === 1 ? 'Cancel' : 'Back'}</button>
      {step === 1 && <button type="button" onClick={toStep2} disabled={busy || !preview?.ok} className={BTN_PRIMARY}>Next</button>}
      {step === 2 && <button type="button" onClick={toStep3} disabled={busy} className={BTN_PRIMARY}>{checking && <Loader2 className="h-4 w-4 animate-spin" />}Next</button>}
      {step === 3 && <button type="button" onClick={save} disabled={busy || !preview?.ok || !reason.trim()} className={BTN_PRIMARY}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}Add {plural(preview?.days.length || 0, 'day')}</button>}
    </>
  );

  return (
    <ModalShell title="Add days to a closed booking" width="max-w-[720px]" onClose={onClose} busy={saving} footer={footer}
      subtitle={options ? `${options.booking_code} · ran ${fmtDay(options.first_day)} to ${fmtDay(options.last_day)} · stays closed` : undefined}>
      <div className="text-xs font-semibold text-slate-500">Step {step} of 3 · {STEPS[step - 1]}</div>
      {!options && !error && <div className="flex items-center gap-2 text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />Loading…</div>}

      {options && step === 1 && (
        <>
          <div className="inline-flex self-start overflow-hidden rounded-md border border-slate-300">
            {[['BEFORE', 'Before it started'], ['AFTER', 'After it ended']].map(([value, label]) => (
              <button key={value} type="button" aria-pressed={side === value} onClick={() => startFrom(options, value)}
                className={`h-9 px-3.5 text-[13px] font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-600 ${side === value ? 'bg-blue-600 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'}`}>{label}</button>
            ))}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1"><span className={LABEL}>First day</span>
              <DateInput aria-label="First day" value={from} max={options.today} onChange={(e) => { setFrom(e.target.value); if (!to || e.target.value > to) setTo(e.target.value); }} className={INPUT} /></div>
            <div className="flex flex-col gap-1"><span className={LABEL}>Last day</span>
              <DateInput aria-label="Last day" value={to} min={from || undefined} max={options.today} onChange={(e) => setTo(e.target.value)} className={INPUT} /></div>
          </div>
          {from && to && from > to && <ErrorNote>The last day is before the first day.</ErrorNote>}
          {isShift && (
            <label className="flex flex-col gap-1"><span className={LABEL}>Shift worked</span>
              <select value={slotId} onChange={(e) => setSlotId(e.target.value)} className={INPUT}>
                {!shifts.length && <option value="">No shifts set up</option>}
                {shifts.map((s) => <option key={s.shift_slot_id} value={s.shift_slot_id}>{shiftName(s)}{s.start_time ? ` (starts ${String(s.start_time).slice(0, 5)})` : ''}</option>)}
              </select>
              <span className="text-xs text-slate-500">One shift at a time. Add the other shifts afterwards.</span>
            </label>
          )}
          <div className="grid gap-3 sm:grid-cols-[1fr_160px]">
            <label className="flex flex-col gap-1"><span className={LABEL}>Staff member</span>
              <select value={staffId} onChange={(e) => { setStaffId(e.target.value); setRate(''); }} className={INPUT}>
                <option value="">Choose…</option>
                {options.booking_staff.map((s) => <option key={s.staff_profile_id} value={s.staff_profile_id}>{s.full_name}{s.staff_code ? ` (${s.staff_code})` : ''}</option>)}
                {staff && !known && <option value={staffId}>{staff.full_name}{staff.staff_code ? ` (${staff.staff_code})` : ''}</option>}
              </select>
            </label>
            <label className="flex flex-col gap-1"><span className={LABEL}>Pay per {isShift ? 'shift' : 'day'}</span>
              <input type="number" min="0" step="any" value={rate} placeholder={known?.daily_rate ? String(known.daily_rate) : 'Amount'} onChange={(e) => setRate(e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={INPUT} />
            </label>
          </div>
          <div>
            <input type="search" aria-label="Find another staff member" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Someone else? Search by name or code" className={INPUT} />
            {others.length > 0 && (
              <ul className="mt-1 divide-y divide-slate-100 rounded-md border border-slate-200">
                {others.map((s) => (
                  <li key={s.staff_profile_id}><button type="button" onClick={() => { setStaffId(s.staff_profile_id); setRate(''); setSearch(''); }} className="w-full px-3 py-2 text-left hover:bg-slate-50">
                    {s.full_name} <span className="font-mono text-xs text-slate-500">{s.staff_code}</span></button></li>
                ))}
              </ul>
            )}
          </div>
          {checking && <div className="flex items-center gap-2 text-[13px] text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />Checking…</div>}
          <Blocks items={preview?.blocks} title="These days can't be added" />
          {preview?.gap && <p className="text-[13px] text-slate-600">{plural(preview.gap.days, 'day')} without care in between ({fmtDay(preview.gap.from)} to {fmtDay(preview.gap.to)}). Nothing is recorded for {preview.gap.days === 1 ? 'it' : 'them'}.</p>}
          <Notices items={preview?.notices} />
        </>
      )}

      {step === 2 && (
        <ResumePastDaysCalendar days={daysBetween(from, to)} decisions={decisions} onChange={setDecisions} staffName={staff?.full_name || 'Staff'}
          staffRate={staffRate} clientRate={options.client_rate} footerNote="The booking stays closed." />
      )}

      {step === 3 && preview && (
        <>
          <Blocks items={preview.blocks} />
          {preview.totals && (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {[['Staff pay', preview.totals.staff_pay], ['Client invoiced', preview.totals.invoiced], ['Paid from wallet', preview.totals.wallet_covers], ['Client will owe', preview.totals.left_owing]].map(([label, value]) => (
                <div key={label} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                  <div className="text-xs text-slate-500">{label}</div>
                  <div className="text-base font-bold tabular-nums text-slate-800">{formatRs(value)}</div>
                </div>
              ))}
            </div>
          )}
          {preview.dates && (
            <p className="text-slate-700">{staff?.full_name} is added for {fmtDay(from)}{to !== from ? ` to ${fmtDay(to)}` : ''}. The booking will read {fmtDay(preview.dates.to.first_day)} to {fmtDay(preview.dates.to.last_day)}.</p>
          )}
          <Notices items={preview.notices} />
          <ReasonField value={reason} onChange={setReason} placeholder="e.g. Client kept the nurse 2 more days, told us later" />
        </>
      )}
      <ErrorNote>{error}</ErrorNote>
    </ModalShell>
  );
}
