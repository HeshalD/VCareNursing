// "Add days": puts care given on days a closed booking doesn't cover on that booking. Three steps:
// pick the days, staff and money, check and save. The booking stays closed.
// All rules and money work: backend/services/closedBookingDays.js.
import React, { useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { formatRs } from './dayDisplay';
import { BTN_PLAIN, BTN_PRIMARY, LABEL, fmtDay, plural, shiftName } from './closedBookingUi';
import ModalShell, { Blocks, ErrorNote, Notices, ReasonField } from './ModalShell';
import AddDaysCalendar from './AddDaysCalendar';
import AddDaysDetails from './AddDaysDetails';
import { buildRows, toRequest } from './addDaysModel';

const STEPS = ['Pick the days', 'Staff and money', 'Check and save'];
const Busy = ({ children }) => <div className="flex items-center gap-2 text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />{children}</div>;
const shortDay = (iso) => new Date(`${iso}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const hhmm = (time) => time.slice(11, 16);
const timesText = (t) => (!t ? '—' : t.in_time && t.out_time ? `${hhmm(t.in_time)} – ${hhmm(t.out_time)}` : t.in_time ? `From ${hhmm(t.in_time)}` : `Until ${hhmm(t.out_time)}`);

function Summary({ preview }) {
  const { totals, dates, gaps, days, booking } = preview;
  const isShift = booking.service_model === 'SHIFT_BASED';
  const moved = dates.to.first_day !== dates.from.first_day || dates.to.last_day !== dates.from.last_day;
  const cards = [
    ['Client invoiced', totals.invoiced], ['Staff pay', totals.staff_pay], ['Left for VCare', totals.kept],
    ['Paid from wallet', totals.wallet_covers], ['Client still owes', totals.left_owing],
  ];
  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        {cards.map(([label, value]) => (
          <div key={label} className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
            <div className="text-xs text-slate-600">{label}</div>
            <div className={`text-base font-bold tabular-nums ${value < 0 ? 'text-red-700' : 'text-slate-900'}`}>{value < 0 ? `-${formatRs(-value)}` : formatRs(value)}</div>
          </div>
        ))}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[620px] border-collapse text-left">
          <thead><tr className={LABEL}><th className="py-2 pr-3">Day</th>{isShift && <th className="py-2 pr-3">Shift</th>}<th className="py-2 pr-3">Staff</th><th className="py-2 pr-3">In – out</th><th className="py-2 pr-3 text-right">Pay</th><th className="py-2 text-right">Invoice</th></tr></thead>
          <tbody>
            {days.flatMap((d) => d.staff.map((s, i) => (
              <tr key={`${d.service_date}${d.shift_slot_id}${s.staff_profile_id}`} className={i === 0 ? 'border-t border-slate-200' : ''}>
                <td className="whitespace-nowrap py-2 pr-3">{i === 0 ? fmtDay(d.service_date) : ''}</td>
                {isShift && <td className="py-2 pr-3">{shiftName(d.slot)}</td>}
                <td className="py-2 pr-3">{s.full_name}</td>
                <td className="whitespace-nowrap py-2 pr-3 tabular-nums">{timesText(s.times)}</td>
                <td className="whitespace-nowrap py-2 pr-3 text-right tabular-nums">{s.pay ? formatRs(s.amount) : 'Not paid'}</td>
                <td className="whitespace-nowrap py-2 text-right tabular-nums">{i > 0 ? '' : d.invoice ? formatRs(d.invoice_amount) : 'Not invoiced'}</td>
              </tr>
            )))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-col gap-1 text-slate-700">
        <p>{moved ? <>The booking&rsquo;s dates change from {fmtDay(dates.from.first_day)} – {fmtDay(dates.from.last_day)} to <strong>{fmtDay(dates.to.first_day)} – {fmtDay(dates.to.last_day)}</strong>. </> : 'The booking’s dates stay the same. '}It stays closed.</p>
        {gaps.length > 0 && <p>Nothing is recorded for the days without care: {gaps.map((g) => (g.days === 1 ? shortDay(g.from) : `${shortDay(g.from)} to ${shortDay(g.to)}`)).join(', ')}.</p>}
      </div>
    </>
  );
}

export default function AddClosedDaysModal({ bookingId, allStaff = [], onClose, onDone }) {
  const { hasPermission } = useAdminAuth();
  const canPay = hasPermission('ATTENDANCE_CONFIRM_SALARY');
  const canInvoice = hasPermission('BOOKING_CONFIRM_DAILY_INVOICE');
  const [options, setOptions] = useState(null);
  const [step, setStep] = useState(1);
  const [selected, setSelected] = useState(() => new Set());
  const [rows, setRows] = useState([]);
  const [checked, setChecked] = useState(null); // { request, data } — the server's answer to that request
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    apiClient.getAddDaysOptions(bookingId)
      .then((r) => { if (alive) setOptions(r.data); })
      .catch((e) => { if (alive) setError(e.message || 'Failed to load the booking'); });
    return () => { alive = false; };
  }, [bookingId]);

  const people = useMemo(() => new Map([...allStaff, ...(options?.booking_staff || [])].map((s) => [s.staff_profile_id, s])), [allStaff, options]);
  const picked = useMemo(() => [...selected].sort(), [selected]);
  const request = useMemo(() => JSON.stringify(toRequest(rows)), [rows]);
  const fresh = checked?.request === request;
  const preview = checked?.data;
  const nothingOn = request === '[]';

  // Step 2 is checked as it is filled in, so problems show on the row they belong to.
  useEffect(() => {
    if (step !== 2 || fresh || nothingOn) return undefined;
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const res = await apiClient.previewAddDays(bookingId, { days: JSON.parse(request) });
        if (alive) { setChecked({ request, data: res.data }); setError(''); }
      } catch (e) { if (alive) setError(e.message || 'Failed to check these days'); }
    }, 350);
    return () => { alive = false; clearTimeout(timer); };
  }, [step, fresh, nothingOn, request, bookingId]);

  const toStep2 = () => { setRows(buildRows(options, selected, rows, { canPay, canInvoice })); setError(''); setStep(2); };
  const save = async () => {
    setSaving(true); setError('');
    try {
      const res = await apiClient.addClosedBookingDays(bookingId, {
        days: JSON.parse(request), reason: reason.trim(),
        expected: { ...preview.dates.from, staff_pay: preview.totals.staff_pay, invoiced: preview.totals.invoiced },
      });
      onDone(res.message);
    } catch (e) { setError(e.message || 'Failed to add the days'); setSaving(false); }
  };

  const noDates = options && (!options.first_day || !options.last_day);
  const tooMany = options && picked.length > options.max_days;
  const dayCount = new Set((preview?.days || []).map((d) => d.service_date)).size;
  const footer = (
    <>
      <button type="button" disabled={saving} onClick={step === 1 ? onClose : () => { setError(''); setStep(step - 1); }} className={BTN_PLAIN}>{step === 1 ? 'Cancel' : 'Back'}</button>
      {step === 1 && <button type="button" onClick={toStep2} disabled={!picked.length || tooMany} className={BTN_PRIMARY}>Next</button>}
      {step === 2 && <button type="button" onClick={() => { setError(''); setStep(3); }} disabled={!fresh || !preview?.ok} className={BTN_PRIMARY}>{!fresh && !error && !nothingOn && <Loader2 className="h-4 w-4 animate-spin" />}Next</button>}
      {step === 3 && <button type="button" onClick={save} disabled={saving || !reason.trim()} className={BTN_PRIMARY}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}Add {plural(dayCount, 'day')}</button>}
    </>
  );

  return (
    <ModalShell title="Add days to a closed booking" width="max-w-[920px]" onClose={onClose} busy={saving} footer={footer}
      subtitle={options ? `${options.booking_code} · ran ${fmtDay(options.first_day)} to ${fmtDay(options.last_day)} · stays closed` : undefined}>
      <div className="text-xs font-semibold text-slate-600">Step {step} of 3 · {STEPS[step - 1]}</div>
      {!options && !error && <Busy>Loading…</Busy>}
      {noDates && <ErrorNote>This booking has no start or end date to add days to.</ErrorNote>}

      {options && !noDates && step === 1 && (
        <>
          <p className="text-slate-700">Click the days that were worked, or drag over several.</p>
          <AddDaysCalendar options={options} selected={selected} onChange={setSelected} />
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3">
            <span aria-live="polite">{picked.length ? <><strong>{plural(picked.length, 'day')} selected:</strong> {picked.map(shortDay).join(', ')}</> : 'No days selected yet'}</span>
            {picked.length > 0 && <button type="button" onClick={() => setSelected(new Set())} className="text-[13px] font-semibold text-blue-700 hover:underline">Clear</button>}
          </div>
          {tooMany && <ErrorNote>At most {options.max_days} days can be added at once.</ErrorNote>}
        </>
      )}

      {options && step === 2 && (
        <>
          <AddDaysDetails options={options} rows={rows} onChange={setRows} people={people} allStaff={allStaff} issues={nothingOn ? [] : preview?.issues || []} canPay={canPay} canInvoice={canInvoice} />
          {nothingOn ? <ErrorNote>Tick at least one shift that was worked.</ErrorNote> : <><Blocks items={preview?.blocks} title="These days can't be added" /><Notices items={preview?.notices} /></>}
          {fresh && preview.totals && !nothingOn && <p aria-live="polite" className="text-slate-700">Staff pay <strong>{formatRs(preview.totals.staff_pay)}</strong> · Client invoiced <strong>{formatRs(preview.totals.invoiced)}</strong></p>}
        </>
      )}

      {step === 3 && preview && (
        <>
          <Summary preview={preview} />
          <Notices items={preview.notices} />
          <ReasonField value={reason} onChange={setReason} placeholder="e.g. Client kept the nurse 2 more days, told us later" />
        </>
      )}
      <ErrorNote>{error}</ErrorNote>
    </ModalShell>
  );
}
