// Settings → Complaints: reply deadlines per priority + reopen / auto-close windows.
// Anyone with VIEW_COMPLAINTS can see the values; only SUPER_ADMIN can save (enforced server-side).
import React, { useEffect, useState } from 'react';
import { MessageSquareWarning, Loader2, Save } from 'lucide-react';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';

const FIELDS = [
  ['complaint_sla_hours_urgent', 'Urgent — reply within', 'hours'],
  ['complaint_sla_hours_high', 'High — reply within', 'hours'],
  ['complaint_sla_hours_normal', 'Normal — reply within', 'hours'],
  ['complaint_sla_hours_low', 'Low — reply within', 'hours'],
  ['complaint_reopen_window_days', 'Client can reopen for', 'days'],
  ['complaint_auto_close_days', 'Auto-close resolved complaints after', 'days'],
];

export default function ComplaintSettingsCard() {
  const { hasPermission, isSuperAdmin, permissionsLoaded } = useAdminAuth();
  const [values, setValues] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const allowed = permissionsLoaded && hasPermission('VIEW_COMPLAINTS');

  useEffect(() => {
    if (!allowed) return;
    apiClient.getComplaintSettings().then((r) => setValues(r.data)).catch(() => {});
  }, [allowed]);

  if (!allowed || !values) return null;

  const save = async () => {
    setBusy(true); setMsg('');
    try {
      const payload = Object.fromEntries(FIELDS.map(([k]) => [k, Number(values[k])]));
      const r = await apiClient.updateComplaintSettings(payload);
      setValues(r.data);
      setMsg('Saved.');
    } catch (err) { setMsg(err.message || 'Could not save.'); } finally { setBusy(false); }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="p-6 border-b border-slate-200 flex items-center gap-3">
        <MessageSquareWarning className="w-5 h-5 text-blue-600" />
        <div>
          <h3 className="font-bold text-lg text-slate-900">Complaints</h3>
          <p className="text-slate-500 text-sm">Reply deadlines and how long resolved complaints stay open. New deadlines apply to complaints created or re-prioritised after saving.</p>
        </div>
      </div>
      <div className="p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
        {FIELDS.map(([k, label, unit]) => (
          <label key={k} className="block text-sm font-medium text-slate-700">
            {label}
            <div className="mt-1 flex items-center gap-2">
              <input
                type="number" min="1" max="2000" disabled={!isSuperAdmin}
                value={values[k]} onChange={(e) => setValues((v) => ({ ...v, [k]: e.target.value }))}
                className="w-28 rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50"
              />
              <span className="text-slate-500 text-sm">{unit}</span>
            </div>
          </label>
        ))}
      </div>
      {isSuperAdmin && (
        <div className="px-6 pb-6 flex items-center justify-end gap-3">
          {msg && <span className="text-sm text-slate-600">{msg}</span>}
          <button onClick={save} disabled={busy} className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Save
          </button>
        </div>
      )}
    </div>
  );
}
