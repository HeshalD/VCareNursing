import { useEffect, useState } from 'react';
import apiClient from '../../../api/api';
import RepeatDaysPicker from '../components/RepeatDaysPicker';

const inputCls = 'w-full rounded border border-slate-200 px-2 py-1.5 text-sm outline-none focus:border-blue-500';

const emptyShift = () => ({ start_time: '', end_time: '', staff_profile_id: '', daily_rate: '', repeat_days: null });

// Hours from start to end; an end at or before the start means the shift runs overnight.
const durationHours = (start, end) => {
  if (!start || !end) return 0;
  const mins = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
  return (((mins(end) - mins(start)) + 1440) % 1440 || 1440) / 60;
};

/**
 * Shown when a staffed booking is changed to Shift-based: shifts must be created and
 * staffed in the same save.
 * @param data     { booking, current_staff } from GET /service-requests/:id/shift-setup
 * @param onSubmit receives the shift_setup payload; throws to keep the popup open
 */
const ShiftConversionModal = ({ data, onSubmit, onClose }) => {
  const { booking, current_staff: currentStaff } = data;
  const [keep, setKeep] = useState(null); // null until the admin answers
  const [shiftRate, setShiftRate] = useState(String(Number(booking.shift_rate || booking.daily_rate) || ''));
  const [shifts, setShifts] = useState([emptyShift()]);
  const [staffList, setStaffList] = useState([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    apiClient.getBookingAssignmentFormData(booking.booking_id)
      .then((res) => setStaffList(res.data.available_staff || []))
      .catch((err) => setError(err.message || 'Failed to load staff list'));
  }, [booking.booking_id]);

  const mustAsk = currentStaff.length > 0;
  const current = currentStaff[0];

  const answerKeep = (yes) => {
    setKeep(yes);
    setShifts((prev) => prev.map((s, i) => {
      if (i !== 0) return s;
      return yes
        ? { ...s, staff_profile_id: current.staff_profile_id, daily_rate: String(Number(current.daily_rate) || '') }
        : { ...s, staff_profile_id: '', daily_rate: '' };
    }));
  };

  const update = (idx, key, value) => setShifts((prev) => prev.map((s, i) => (i === idx ? { ...s, [key]: value } : s)));

  // Current staff are not in the "available" list (they are assigned here), so add them back.
  const options = [
    ...(keep ? currentStaff.map((s) => ({ id: s.staff_profile_id, name: `${s.full_name} (current)` })) : []),
    ...staffList
      .filter((s) => !currentStaff.some((c) => c.staff_profile_id === s.staff_profile_id))
      .map((s) => ({ id: s.staff_profile_id, name: `${s.staff_name}${s.staff_code ? ` · ${s.staff_code}` : ''}` })),
  ];

  const save = async () => {
    if (mustAsk && keep === null) { setError('Choose whether to keep the current staff member.'); return; }
    if (!(Number(shiftRate) > 0)) { setError('Enter the client shift rate.'); return; }
    if (shifts.some((s) => !s.start_time || !s.end_time || !s.staff_profile_id || !(Number(s.daily_rate) > 0))) {
      setError('Every shift needs a start time, end time, staff member and staff pay.');
      return;
    }
    if (keep && !shifts.some((s) => s.staff_profile_id === current.staff_profile_id)) {
      setError(`Put ${current.full_name} on at least one shift, or choose not to keep them.`);
      return;
    }
    setSaving(true); setError('');
    try {
      await onSubmit({
        shift_rate: Number(shiftRate),
        slots: shifts.map((s) => ({
          start_time: `${s.start_time}:00`,
          duration_hours: durationHours(s.start_time, s.end_time),
          repeat_days: s.repeat_days,
          staff_profile_id: s.staff_profile_id,
          daily_rate: Number(s.daily_rate),
        })),
      });
    } catch (err) {
      setError(err.message || 'Failed to convert the booking');
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-xl bg-white shadow-xl">
        <div className="border-b border-slate-200 px-5 py-4">
          <h3 className="text-base font-semibold text-slate-900">This conversion requires shifts</h3>
          <p className="mt-1 text-sm text-slate-500">Enter the shifts and assign staff to change {booking.booking_code} to Shift-based.</p>
        </div>

        <div className="space-y-4 overflow-y-auto px-5 py-4">
          {mustAsk && (
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-sm text-slate-700">
                Currently assigned: <strong>{currentStaff.map((s) => s.full_name).join(', ')}</strong>. Keep {current.full_name} on this booking?
              </p>
              <div className="mt-2 flex gap-2">
                {[[true, 'Yes, keep'], [false, 'No, change staff']].map(([value, label]) => (
                  <button key={label} type="button" onClick={() => answerKeep(value)}
                    className={`rounded px-3 py-1.5 text-xs font-semibold ${keep === value ? 'bg-slate-800 text-white' : 'border border-slate-200 bg-white text-slate-700'}`}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <label className="block text-xs font-semibold text-slate-600">
            Client shift rate (Rs.)
            <input type="number" min="0" step="0.01" value={shiftRate} onChange={(e) => setShiftRate(e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={`mt-1 ${inputCls}`} />
          </label>

          {shifts.map((s, idx) => (
            <div key={idx} className="space-y-2 rounded-lg border border-slate-200 p-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-slate-800">Shift {idx + 1}</span>
                {shifts.length > 1 && (
                  <button type="button" onClick={() => setShifts((prev) => prev.filter((_, i) => i !== idx))} className="text-xs text-red-600">Remove</button>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="text-xs text-slate-500">Start time
                  <input type="time" value={s.start_time} onChange={(e) => update(idx, 'start_time', e.target.value)} className={inputCls} />
                </label>
                <label className="text-xs text-slate-500">End time
                  <input type="time" value={s.end_time} onChange={(e) => update(idx, 'end_time', e.target.value)} className={inputCls} />
                </label>
                <label className="text-xs text-slate-500">Staff member
                  <select value={s.staff_profile_id} onChange={(e) => update(idx, 'staff_profile_id', e.target.value)} className={inputCls}>
                    <option value="">Select staff</option>
                    {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                  </select>
                </label>
                <label className="text-xs text-slate-500">Staff pay per shift (Rs.)
                  <input type="number" min="0" step="0.01" value={s.daily_rate} onChange={(e) => update(idx, 'daily_rate', e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputCls} />
                </label>
              </div>
              <RepeatDaysPicker value={s.repeat_days} onChange={(days) => update(idx, 'repeat_days', days)} />
            </div>
          ))}

          <button type="button" onClick={() => setShifts((prev) => [...prev, emptyShift()])} className="text-xs font-semibold text-blue-700">+ Add shift</button>
        </div>

        <div className="border-t border-slate-200 px-5 py-3">
          {error && <p className="mb-2 text-sm text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} disabled={saving} className="rounded border border-slate-200 px-3 py-1.5 text-sm text-slate-700">Cancel</button>
            <button type="button" onClick={save} disabled={saving} className="rounded bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50">
              {saving ? 'Saving…' : 'Create shifts & convert'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ShiftConversionModal;
