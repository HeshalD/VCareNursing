// Small modals used by the complaint workspace: resolve, reject, escalate, goodwill credit,
// and the staff warning modal (also used on the staff and internal-staff detail pages).
import React, { useState } from 'react';
import { X, Loader2, AlertCircle, AlertTriangle } from 'lucide-react';
import apiClient from '../../../api/api';

function Shell({ title, onClose, children, footer, tone = 'default' }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4">
      <div className="w-full max-w-lg rounded-2xl bg-white shadow-xl">
        <div className={`flex items-center justify-between border-b px-6 py-4 ${tone === 'danger' ? 'border-red-100' : 'border-slate-200'}`}>
          <h3 className={`text-base font-semibold ${tone === 'danger' ? 'text-red-800' : 'text-slate-900'}`}>{title}</h3>
          <button onClick={onClose} aria-label="Close"><X className="w-5 h-5 text-slate-400 hover:text-slate-600" /></button>
        </div>
        <div className="px-6 py-5 space-y-4">{children}</div>
        <div className="flex justify-end gap-3 border-t border-slate-100 px-6 py-4">{footer}</div>
      </div>
    </div>
  );
}

const ErrorBox = ({ error }) => (error ? (
  <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"><AlertCircle className="w-4 h-4 shrink-0" /> {error}</div>
) : null);

const Btn = ({ busy, children, tone = 'blue', ...rest }) => {
  const tones = { blue: 'bg-blue-600 hover:bg-blue-700', red: 'bg-red-600 hover:bg-red-700', emerald: 'bg-emerald-600 hover:bg-emerald-700', purple: 'bg-purple-600 hover:bg-purple-700' };
  return (
    <button {...rest} className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${tones[tone]}`}>
      {busy && <Loader2 className="w-4 h-4 animate-spin" />} {children}
    </button>
  );
};
const Cancel = ({ onClick }) => <button onClick={onClick} className="rounded-lg border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50">Cancel</button>;
const labelCls = 'block text-sm font-medium text-slate-700 mb-1.5';
const areaCls = 'w-full min-h-[110px] rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none';

function useSubmit(onDone) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (fn) => {
    setBusy(true); setError('');
    try { await fn(); onDone(); } catch (err) { setError(err.message || 'Something went wrong.'); } finally { setBusy(false); }
  };
  return { busy, error, run };
}

function NotifyChecks({ value, onChange }) {
  return (
    <div className="flex items-center gap-4 text-sm text-slate-700">
      <span className="text-slate-500">Notify client by</span>
      <label className="inline-flex items-center gap-1.5"><input type="checkbox" className="accent-blue-600" checked={value.whatsapp} onChange={(e) => onChange({ ...value, whatsapp: e.target.checked })} /> WhatsApp</label>
      <label className="inline-flex items-center gap-1.5"><input type="checkbox" className="accent-blue-600" checked={value.email} onChange={(e) => onChange({ ...value, email: e.target.checked })} /> Email</label>
    </div>
  );
}

export function ResolveModal({ complaint, onClose, onDone }) {
  const [outcome, setOutcome] = useState('UPHELD');
  const [summary, setSummary] = useState('');
  const [notify, setNotify] = useState({ whatsapp: true, email: true });
  const { busy, error, run } = useSubmit(onDone);
  const actions = complaint.actions || [];
  return (
    <Shell
      title={`Resolve ${complaint.complaint_code}`}
      onClose={onClose}
      footer={<><Cancel onClick={onClose} /><Btn tone="emerald" busy={busy} disabled={busy || !summary.trim()} onClick={() => run(() => apiClient.resolveComplaint(complaint.complaint_id, { outcome, summary: summary.trim(), notify_email: notify.email, notify_whatsapp: notify.whatsapp }))}>Resolve</Btn></>}
    >
      <div>
        <p className={labelCls}>Outcome <span className="text-red-500">*</span></p>
        <div className="flex flex-wrap gap-4 text-sm">
          {[['UPHELD', 'Upheld'], ['PARTIALLY_UPHELD', 'Partially upheld'], ['NOT_UPHELD', 'Not upheld']].map(([v, l]) => (
            <label key={v} className="inline-flex items-center gap-1.5"><input type="radio" name="outcome" className="accent-blue-600" checked={outcome === v} onChange={() => setOutcome(v)} /> {l}</label>
          ))}
        </div>
        <p className="mt-1 text-xs text-slate-500">Upheld and partially upheld complaints count against the linked staff member.</p>
      </div>
      <div>
        <label className={labelCls}>Message to client <span className="text-red-500">*</span> <span className="font-normal text-slate-500">(they will see this, signed “VCare Support”)</span></label>
        <textarea className={areaCls} value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="What we found and what we did about it…" />
      </div>
      <div>
        <p className={labelCls}>Actions taken</p>
        {actions.length ? (
          <ul className="space-y-1 text-sm text-slate-700">{actions.map((a) => <li key={a.action_id}>✓ {a.summary}</li>)}</ul>
        ) : outcome !== 'NOT_UPHELD' ? (
          <p className="flex items-center gap-1.5 text-sm text-amber-700"><AlertTriangle className="w-4 h-4" /> No actions linked to this complaint. Are you sure?</p>
        ) : <p className="text-sm text-slate-500">None</p>}
      </div>
      <NotifyChecks value={notify} onChange={setNotify} />
      <ErrorBox error={error} />
    </Shell>
  );
}

export function RejectModal({ complaint, onClose, onDone }) {
  const [reason, setReason] = useState('');
  const [notify, setNotify] = useState({ whatsapp: true, email: true });
  const { busy, error, run } = useSubmit(onDone);
  return (
    <Shell
      title={`Reject ${complaint.complaint_code}`}
      onClose={onClose}
      footer={<><Cancel onClick={onClose} /><Btn tone="red" busy={busy} disabled={busy || !reason.trim()} onClick={() => run(() => apiClient.rejectComplaint(complaint.complaint_id, { reason: reason.trim(), notify_email: notify.email, notify_whatsapp: notify.whatsapp }))}>Reject</Btn></>}
    >
      <div>
        <label className={labelCls}>Reason <span className="text-red-500">*</span> <span className="font-normal text-slate-500">(the client will see this)</span></label>
        <textarea className={areaCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why the complaint was not upheld…" />
      </div>
      <p className="text-xs text-slate-500">The client can reopen it within the reopen window if they disagree.</p>
      <NotifyChecks value={notify} onChange={setNotify} />
      <ErrorBox error={error} />
    </Shell>
  );
}

export function EscalateModal({ complaint, onClose, onDone }) {
  const superAdmins = (complaint.admins || []).filter((a) => a.is_super_admin);
  const [to, setTo] = useState(superAdmins[0]?.user_id || '');
  const [reason, setReason] = useState('');
  const { busy, error, run } = useSubmit(onDone);
  return (
    <Shell
      title={`Escalate ${complaint.complaint_code}`}
      onClose={onClose}
      footer={<><Cancel onClick={onClose} /><Btn tone="purple" busy={busy} disabled={busy || !to || !reason.trim()} onClick={() => run(() => apiClient.escalateComplaint(complaint.complaint_id, to, reason.trim()))}>Escalate</Btn></>}
    >
      <div>
        <label className={labelCls}>Escalate to <span className="text-red-500">*</span></label>
        <select value={to} onChange={(e) => setTo(e.target.value)} className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
          {superAdmins.length === 0 && <option value="">No super-admins found</option>}
          {superAdmins.map((a) => <option key={a.user_id} value={a.user_id}>{a.full_name}</option>)}
        </select>
      </div>
      <div>
        <label className={labelCls}>Reason <span className="text-red-500">*</span> <span className="font-normal text-slate-500">(internal)</span></label>
        <textarea className={areaCls} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      <ErrorBox error={error} />
    </Shell>
  );
}

export function GoodwillModal({ complaint, onClose, onDone }) {
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const { busy, error, run } = useSubmit(onDone);
  const valid = Number(amount) > 0 && note.trim();
  return (
    <Shell
      title={`Goodwill credit · ${complaint.client?.full_name || ''}`}
      onClose={onClose}
      footer={<><Cancel onClick={onClose} /><Btn tone="emerald" busy={busy} disabled={busy || !valid} onClick={() => run(() => apiClient.giveGoodwillCredit(complaint.complaint_id, Number(amount), note.trim()))}>Credit wallet</Btn></>}
    >
      <div>
        <label className={labelCls}>Amount (Rs.) <span className="text-red-500">*</span></label>
        <input type="number" min="1" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
      </div>
      <div>
        <label className={labelCls}>Note <span className="text-red-500">*</span></label>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Apology for late arrivals" className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
      </div>
      <p className="text-xs text-slate-500">Goes to the client&apos;s wallet and shows on their statement as an adjustment: “Goodwill credit — complaint {complaint.complaint_code}”.</p>
      <ErrorBox error={error} />
    </Shell>
  );
}

const LEVELS = [['NOTE', 'Note (no warning)'], ['VERBAL', 'Verbal warning'], ['WRITTEN', 'Written warning'], ['FINAL', 'Final warning']];

// kind: 'care' | 'internal'
export function IssueWarningModal({ kind = 'care', staffId, staffName, complaintId = null, complaintCode = null, finalCount = 0, onClose, onDone }) {
  const [level, setLevel] = useState('VERBAL');
  const [reason, setReason] = useState('');
  const { busy, error, run } = useSubmit(onDone);
  return (
    <Shell
      title={`Warning · ${staffName || 'staff member'}`}
      onClose={onClose}
      footer={<><Cancel onClick={onClose} /><Btn tone={level === 'FINAL' ? 'red' : 'blue'} busy={busy} disabled={busy || !reason.trim()} onClick={() => run(() => apiClient.issueStaffWarning(kind, staffId, { level, reason: reason.trim(), complaint_id: complaintId }))}>Save</Btn></>}
    >
      <div>
        <label className={labelCls}>Level</label>
        <div className="grid grid-cols-2 gap-2 text-sm">
          {LEVELS.map(([v, l]) => (
            <label key={v} className={`flex items-center gap-2 rounded-lg border px-3 py-2 cursor-pointer ${level === v ? 'border-blue-500 bg-blue-50' : 'border-slate-200'}`}>
              <input type="radio" name="level" className="accent-blue-600" checked={level === v} onChange={() => setLevel(v)} /> {l}
            </label>
          ))}
        </div>
      </div>
      {level === 'FINAL' && finalCount >= 1 && (
        <p className="flex items-center gap-1.5 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700"><AlertTriangle className="w-4 h-4" /> This staff member already has a final warning. Consider deactivating the account.</p>
      )}
      <div>
        <label className={labelCls}>Reason <span className="text-red-500">*</span></label>
        <textarea className={areaCls} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
      {complaintCode && <p className="text-xs text-slate-500">Linked to complaint {complaintCode}.</p>}
      <p className="text-xs text-slate-500">Staff members never see this record.</p>
      <ErrorBox error={error} />
    </Shell>
  );
}
