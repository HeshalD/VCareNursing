import { useState } from 'react';
import RepeatDaysPicker from '../components/RepeatDaysPicker';

const inputCls = 'mt-1 w-full rounded border border-slate-200 px-2 py-1.5 text-sm outline-none focus:border-blue-500';

/**
 * Shown when a staffed Shift-based booking is changed to Live-in.
 * @param data     { booking, current_staff } from GET /service-requests/:id/shift-setup
 * @param onSubmit receives the live_in_setup payload; throws to keep the popup open
 */
const LiveInConversionModal = ({ data, onSubmit, onClose }) => {
  const { booking, current_staff: staff } = data;
  // One person may hold several shifts — list them once.
  const people = staff.filter((s, i) => staff.findIndex((o) => o.staff_profile_id === s.staff_profile_id) === i);

  const [staffId, setStaffId] = useState(people.length === 1 ? people[0].staff_profile_id : '');
  const [clientRate, setClientRate] = useState(String(Number(booking.shift_rate || booking.daily_rate) || ''));
  const [staffRate, setStaffRate] = useState(people.length === 1 ? String(Number(people[0].daily_rate) || '') : '');
  const [startTime, setStartTime] = useState('08:00');
  const [repeatDays, setRepeatDays] = useState(null);
  const [mode, setMode] = useState('AUTO');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const chooseStaff = (id) => {
    setStaffId(id);
    setStaffRate(String(Number(people.find((s) => s.staff_profile_id === id)?.daily_rate) || ''));
  };

  const save = async () => {
    if (!staffId) { setError('Choose the staff member who continues.'); return; }
    if (!(Number(clientRate) > 0) || !(Number(staffRate) > 0) || !startTime) {
      setError('Enter the client rate, staff pay and in time.');
      return;
    }
    setSaving(true); setError('');
    try {
      await onSubmit({
        staff_profile_id: staffId,
        daily_rate: Number(clientRate),
        staff_daily_rate: Number(staffRate),
        start_time: `${startTime}:00`,
        repeat_days: repeatDays,
        invoicing_mode: mode,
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
          <h3 className="text-base font-semibold text-slate-900">Convert to Live-in</h3>
          <p className="mt-1 text-sm text-slate-500">
            Live-in has one staff member. Choose who continues on {booking.booking_code}; any others end today. Past invoices and pay do not change.
          </p>
        </div>

        <div className="space-y-3 overflow-y-auto px-5 py-4">
          <label className="block text-xs font-semibold text-slate-600">
            Staff member who continues
            <select value={staffId} onChange={(e) => chooseStaff(e.target.value)} className={inputCls}>
              <option value="">Select staff</option>
              {people.map((s) => <option key={s.staff_profile_id} value={s.staff_profile_id}>{s.full_name}</option>)}
            </select>
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs font-semibold text-slate-600">Client daily rate (Rs.)
              <input type="number" min="0" step="0.01" value={clientRate} onChange={(e) => setClientRate(e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputCls} />
            </label>
            <label className="text-xs font-semibold text-slate-600">Staff daily pay (Rs.)
              <input type="number" min="0" step="0.01" value={staffRate} onChange={(e) => setStaffRate(e.target.value)} onWheel={(e) => e.currentTarget.blur()} className={inputCls} />
            </label>
            <label className="text-xs font-semibold text-slate-600">Staff in time
              <input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} className={inputCls} />
            </label>
            <label className="text-xs font-semibold text-slate-600">Client invoicing
              <select value={mode} onChange={(e) => setMode(e.target.value)} className={inputCls}>
                <option value="AUTO">Automatic (daily)</option>
                <option value="MANUAL">Manual</option>
              </select>
            </label>
          </div>
          <RepeatDaysPicker value={repeatDays} onChange={setRepeatDays} />
        </div>

        <div className="border-t border-slate-200 px-5 py-3">
          {error && <p className="mb-2 text-sm text-red-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={onClose} disabled={saving} className="rounded border border-slate-200 px-3 py-1.5 text-sm text-slate-700">Cancel</button>
            <button type="button" onClick={save} disabled={saving} className="rounded bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50">
              {saving ? 'Saving…' : 'Convert to Live-in'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default LiveInConversionModal;
