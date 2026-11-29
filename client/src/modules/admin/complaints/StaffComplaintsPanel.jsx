// Complaint history + disciplinary records for one staff member.
// Used on the care-staff detail page (kind="care") and the internal-staff page (kind="internal").
// Also exports StaffComplaintChip for the page header and ClientComplaintsPanel for the client page.
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2, MessageSquareWarning, Plus } from 'lucide-react';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { ADMIN_STATUS, OUTCOME_LABEL, categoryShort, fmtDate } from '../../../constants/complaintCategories';
import { IssueWarningModal } from './ComplaintModals';
import LogComplaintModal from './LogComplaintModal';

const LEVEL_CLS = {
  NOTE: 'bg-slate-100 text-slate-700',
  VERBAL: 'bg-amber-50 text-amber-800',
  WRITTEN: 'bg-orange-100 text-orange-800',
  FINAL: 'bg-red-100 text-red-800',
};

function ComplaintRows({ rows, showClient = true }) {
  if (!rows.length) return <p className="px-4 py-6 text-sm text-slate-500">No complaints.</p>;
  return (
    <table className="min-w-full text-sm">
      <thead className="bg-slate-50 text-left text-xs font-semibold uppercase text-slate-500">
        <tr>
          <th className="px-4 py-2">Code</th>
          {showClient && <th className="px-4 py-2">Client</th>}
          <th className="px-4 py-2">Subject</th>
          <th className="px-4 py-2">Status</th>
          <th className="px-4 py-2">Outcome</th>
          <th className="px-4 py-2">Date</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {rows.map((r) => (
          <tr key={r.complaint_id} className="hover:bg-slate-50">
            <td className="px-4 py-2 font-mono text-xs"><Link to={`/admin/complaints/${r.complaint_id}`} className="text-blue-700 hover:underline">{r.complaint_code}</Link></td>
            {showClient && <td className="px-4 py-2">{r.client_name}</td>}
            <td className="px-4 py-2"><span className="text-xs text-slate-500 block">{categoryShort(r.category)}{r.booking_code && ` · ${r.booking_code}`}</span>{r.subject}</td>
            <td className="px-4 py-2"><span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${ADMIN_STATUS[r.status]?.cls}`}>{ADMIN_STATUS[r.status]?.label}</span></td>
            <td className="px-4 py-2 text-xs">{r.resolution_outcome ? OUTCOME_LABEL[r.resolution_outcome] : '—'}</td>
            <td className="px-4 py-2 text-xs text-slate-500">{fmtDate(r.created_at)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function StaffComplaintsPanel({ kind = 'care', staffId, staffName }) {
  const { hasPermission } = useAdminAuth();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [warnOpen, setWarnOpen] = useState(false);

  const load = useCallback(() => {
    apiClient.getStaffComplaints(kind, staffId).then((r) => setData(r.data)).catch((e) => setError(e.message));
  }, [kind, staffId]);
  useEffect(() => { load(); }, [load]);

  if (!hasPermission('VIEW_COMPLAINTS')) return <p className="text-sm text-slate-500">You do not have access to complaints.</p>;
  if (error) return <p className="text-sm text-red-600">{error}</p>;
  if (!data) return <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div>;
  const { stats, complaints, disciplinary } = data;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[['Complaints', stats.total], ['Upheld', stats.upheld], ['Open', stats.open], ['Warnings', stats.warnings]].map(([l, v]) => (
          <div key={l} className="rounded-xl border border-slate-200 bg-white p-3">
            <p className="text-xs text-slate-500">{l}</p>
            <p className={`text-xl font-bold ${l === 'Warnings' && v > 0 ? 'text-red-600' : 'text-slate-900'}`}>{v}</p>
          </div>
        ))}
      </div>

      <div className="rounded-xl border border-slate-200 bg-white overflow-x-auto">
        <div className="border-b border-slate-100 px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500">Complaints</div>
        <ComplaintRows rows={complaints} />
      </div>

      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">Disciplinary records</span>
          {hasPermission('STAFF_ISSUE_WARNING') && (
            <button onClick={() => setWarnOpen(true)} className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-700">
              <Plus className="w-3.5 h-3.5" /> Issue warning
            </button>
          )}
        </div>
        {disciplinary.length === 0 ? (
          <p className="px-4 py-6 text-sm text-slate-500">No warnings or notes.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {disciplinary.map((d) => (
              <li key={d.record_id} className="px-4 py-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`rounded px-2 py-0.5 text-xs font-semibold ${LEVEL_CLS[d.level]}`}>{d.level === 'NOTE' ? 'Note' : `${d.level.charAt(0)}${d.level.slice(1).toLowerCase()} warning`}</span>
                  <span className="text-xs text-slate-500">{d.issued_by_name} · {fmtDate(d.created_at)}</span>
                  {d.complaint_code && <Link to={`/admin/complaints/${d.complaint_id}`} className="font-mono text-xs text-blue-700 hover:underline">{d.complaint_code}</Link>}
                </div>
                <p className="mt-1 whitespace-pre-wrap text-slate-800">{d.reason}</p>
              </li>
            ))}
          </ul>
        )}
      </div>

      {warnOpen && (
        <IssueWarningModal
          kind={kind}
          staffId={staffId}
          staffName={staffName}
          finalCount={disciplinary.filter((d) => d.level === 'FINAL').length}
          onClose={() => setWarnOpen(false)}
          onDone={() => { setWarnOpen(false); load(); }}
        />
      )}
    </div>
  );
}

// Header chip: "3 complaints · 2 upheld · 1 warning". Renders nothing without access or complaints.
export function StaffComplaintChip({ kind = 'care', staffId, onClick }) {
  const { hasPermission, permissionsLoaded } = useAdminAuth();
  const [stats, setStats] = useState(null);
  const allowed = permissionsLoaded && hasPermission('VIEW_COMPLAINTS');
  useEffect(() => {
    if (!allowed || !staffId) return;
    apiClient.getStaffComplaints(kind, staffId).then((r) => setStats(r.data.stats)).catch(() => {});
  }, [allowed, kind, staffId]);
  if (!stats || (!stats.total && !stats.warnings)) return null;
  const hot = stats.upheld > 0 || stats.warnings > 0;
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold ring-1 ring-inset ${hot ? 'bg-red-50 text-red-700 ring-red-200' : 'bg-slate-50 text-slate-600 ring-slate-200'}`}
      title="Complaints about this staff member"
    >
      <MessageSquareWarning className="h-3 w-3" />
      {stats.total} complaint{stats.total === 1 ? '' : 's'} · {stats.upheld} upheld
      {stats.warnings > 0 && ` · ${stats.warnings} warning${stats.warnings > 1 ? 's' : ''}`}
    </button>
  );
}

// Client detail page tab: this client's complaints + "Log complaint".
export function ClientComplaintsPanel({ client }) {
  const { hasPermission } = useAdminAuth();
  const [rows, setRows] = useState(null);
  const [logOpen, setLogOpen] = useState(false);
  const load = useCallback(() => {
    apiClient.getAdminComplaints({ client_id: client.client_profile_id, status: 'all', limit: 100, sort: 'newest' })
      .then((r) => setRows(r.data || [])).catch(() => setRows([]));
  }, [client.client_profile_id]);
  useEffect(() => { load(); }, [load]);

  if (!hasPermission('VIEW_COMPLAINTS')) return null;
  return (
    <div className="rounded-xl border border-slate-200 bg-white overflow-x-auto">
      <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
        <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">Complaints</span>
        {hasPermission('COMPLAINT_CREATE_ON_BEHALF') && (
          <button onClick={() => setLogOpen(true)} className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700">
            <Plus className="w-3.5 h-3.5" /> Log complaint
          </button>
        )}
      </div>
      {rows === null ? <div className="flex justify-center py-8"><Loader2 className="w-5 h-5 animate-spin text-slate-400" /></div> : <ComplaintRows rows={rows} showClient={false} />}
      {logOpen && (
        <LogComplaintModal
          client={client}
          onClose={() => setLogOpen(false)}
          onCreated={() => { setLogOpen(false); load(); }}
        />
      )}
    </div>
  );
}

// Booking header badge: "1 open complaint" linking to the complaints list for this booking.
export function BookingComplaintBadge({ bookingId }) {
  const { hasPermission, permissionsLoaded } = useAdminAuth();
  const [open, setOpen] = useState(0);
  const [first, setFirst] = useState(null);
  const allowed = permissionsLoaded && hasPermission('VIEW_COMPLAINTS');
  useEffect(() => {
    if (!allowed || !bookingId) return;
    apiClient.getAdminComplaints({ booking_id: bookingId, status: 'open', limit: 5 })
      .then((r) => { setOpen(r.pagination?.total || 0); setFirst(r.data?.[0] || null); })
      .catch(() => {});
  }, [allowed, bookingId]);
  if (!open) return null;
  return (
    <Link
      to={open === 1 && first ? `/admin/complaints/${first.complaint_id}` : `/admin/complaints?status=open&q=${encodeURIComponent(first?.booking_code || '')}`}
      className="inline-flex items-center gap-1 rounded-full bg-red-50 px-2.5 py-1 text-xs font-semibold text-red-700 ring-1 ring-inset ring-red-200 hover:bg-red-100"
    >
      <MessageSquareWarning className="h-3.5 w-3.5" /> {open} open complaint{open > 1 ? 's' : ''}
    </Link>
  );
}
