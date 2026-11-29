import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Search, Loader2, AlertCircle, ChevronLeft, ChevronRight, ShieldAlert } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import {
  COMPLAINT_CATEGORIES, categoryShort, ADMIN_STATUS, PRIORITY, dueLabel, fmtDate,
} from '../../../constants/complaintCategories';
import LogComplaintModal from './LogComplaintModal';

function Kpi({ label, value, tone = 'slate', active, onClick, hint }) {
  const tones = {
    slate: 'text-slate-900',
    red: 'text-red-600',
    amber: 'text-amber-600',
  };
  return (
    <button
      onClick={onClick}
      disabled={!onClick}
      className={`rounded-xl border bg-white p-4 text-left transition ${active ? 'border-blue-500 ring-2 ring-blue-100' : 'border-slate-200 hover:border-slate-300'} disabled:cursor-default`}
    >
      <p className="text-xs font-medium text-slate-500">{label}</p>
      <p className={`mt-1 text-2xl font-bold ${tones[tone]}`}>{value ?? '—'}</p>
      {hint && <p className="text-[11px] text-slate-400">{hint}</p>}
    </button>
  );
}

const DEFAULT_FILTERS = { status: 'open', category: '', priority: '', assignee: '', overdue: false, q: '' };

export default function AdminComplaintsPage() {
  const navigate = useNavigate();
  const { hasPermission } = useAdminAuth();
  const [params, setParams] = useSearchParams();
  const [filters, setFilters] = useState(() => ({
    ...DEFAULT_FILTERS,
    ...Object.fromEntries([...params.entries()].filter(([k]) => k in DEFAULT_FILTERS)),
    overdue: params.get('overdue') === 'true',
  }));
  const [search, setSearch] = useState(filters.q);
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState([]);
  const [pagination, setPagination] = useState({ pages: 1, total: 0 });
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [logOpen, setLogOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [list, sum] = await Promise.all([
        apiClient.getAdminComplaints({ ...filters, page }),
        apiClient.getComplaintSummary(),
      ]);
      setRows(list.data || []);
      setPagination(list.pagination || { pages: 1, total: 0 });
      setSummary(sum.data);
    } catch (err) {
      setError(err.message || 'Could not load complaints.');
    } finally {
      setLoading(false);
    }
  }, [filters, page]);

  useEffect(() => { load(); }, [load]);

  // Keep filters in the URL so links from the dashboard widget / sidebar land pre-filtered.
  useEffect(() => {
    const next = {};
    Object.entries(filters).forEach(([k, v]) => { if (v && v !== DEFAULT_FILTERS[k]) next[k] = String(v); });
    setParams(next, { replace: true });
  }, [filters, setParams]);

  useEffect(() => {
    const t = setTimeout(() => { setFilters((f) => (f.q === search ? f : { ...f, q: search })); setPage(1); }, 350);
    return () => clearTimeout(t);
  }, [search]);

  const setFilter = (patch) => { setFilters((f) => ({ ...f, ...patch })); setPage(1); };
  const kpiFilter = (patch) => setFilter({ ...DEFAULT_FILTERS, q: filters.q, ...patch });

  const selectCls = 'rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none';

  return (
    <AdminLayout
      title="Complaints"
      subtitle="Client complaints about care staff, billing, bookings, products and service"
      actions={hasPermission('COMPLAINT_CREATE_ON_BEHALF') && (
        <button onClick={() => setLogOpen(true)} className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700">
          <Plus className="w-4 h-4" /> Log complaint for client
        </button>
      )}
    >
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <Kpi label="Open" value={summary?.open} active={filters.status === 'open' && !filters.priority && !filters.overdue && !filters.assignee} onClick={() => kpiFilter({})} />
        <Kpi label="Urgent" value={summary?.urgent} tone={summary?.urgent ? 'red' : 'slate'} active={filters.priority === 'URGENT'} onClick={() => kpiFilter({ priority: 'URGENT' })} />
        <Kpi label="Overdue" value={summary?.overdue} tone={summary?.overdue ? 'amber' : 'slate'} active={filters.overdue} onClick={() => kpiFilter({ overdue: true })} />
        <Kpi label="Unassigned" value={summary?.unassigned} active={filters.assignee === 'none'} onClick={() => kpiFilter({ assignee: 'none' })} />
        <Kpi label="Avg resolution" value={summary?.avg_resolution_days != null ? `${summary.avg_resolution_days} d` : '—'} hint="last 30 days" />
      </div>

      <div className="rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search code, client, staff, booking…" className="w-full rounded-lg border border-slate-300 pl-9 pr-3 py-2 text-sm focus:border-blue-500 focus:outline-none" />
          </div>
          <select className={selectCls} value={filters.status} onChange={(e) => setFilter({ status: e.target.value })}>
            <option value="open">Open (all)</option>
            <option value="OPEN">New</option>
            <option value="IN_REVIEW">In review</option>
            <option value="ESCALATED">Escalated</option>
            <option value="RESOLVED">Resolved</option>
            <option value="REJECTED">Rejected</option>
            <option value="CLOSED">Closed</option>
            <option value="all">All statuses</option>
          </select>
          <select className={selectCls} value={filters.category} onChange={(e) => setFilter({ category: e.target.value })}>
            <option value="">All categories</option>
            {Object.entries(COMPLAINT_CATEGORIES).map(([k, c]) => <option key={k} value={k}>{c.label}</option>)}
          </select>
          <select className={selectCls} value={filters.priority} onChange={(e) => setFilter({ priority: e.target.value })}>
            <option value="">All priorities</option>
            {Object.entries(PRIORITY).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
          </select>
          <select className={selectCls} value={filters.assignee} onChange={(e) => setFilter({ assignee: e.target.value })}>
            <option value="">Any owner</option>
            <option value="me">Assigned to me</option>
            <option value="none">Unassigned</option>
          </select>
          <label className="inline-flex items-center gap-1.5 text-sm text-slate-700 px-1">
            <input type="checkbox" checked={filters.overdue} onChange={(e) => setFilter({ overdue: e.target.checked })} className="accent-blue-600" /> Overdue only
          </label>
        </div>

        {error && <div className="m-3 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"><AlertCircle className="w-4 h-4" /> {error}</div>}

        <div className="overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-semibold uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-3">Code</th>
                <th className="px-4 py-3">Client</th>
                <th className="px-4 py-3">Category / subject</th>
                <th className="px-4 py-3">Linked</th>
                <th className="px-4 py-3">Priority</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Owner</th>
                <th className="px-4 py-3">Reply due</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr><td colSpan={8} className="py-12 text-center"><Loader2 className="inline w-5 h-5 animate-spin text-slate-400" /></td></tr>
              ) : rows.length === 0 ? (
                <tr><td colSpan={8} className="py-12 text-center text-slate-500">No complaints match these filters.</td></tr>
              ) : rows.map((r) => {
                const st = ADMIN_STATUS[r.status] || ADMIN_STATUS.OPEN;
                const pr = PRIORITY[r.priority] || PRIORITY.NORMAL;
                const open = ['OPEN', 'IN_REVIEW', 'ESCALATED'].includes(r.status);
                return (
                  <tr key={r.complaint_id} onClick={() => navigate(`/admin/complaints/${r.complaint_id}`)} className={`cursor-pointer hover:bg-slate-50 ${r.priority === 'URGENT' && open ? 'bg-red-50/40' : ''}`}>
                    <td className="px-4 py-3 font-mono text-xs font-semibold text-slate-700 whitespace-nowrap">
                      {r.category === 'SAFETY' && <ShieldAlert className="inline w-3.5 h-3.5 text-red-600 mr-1 -mt-0.5" />}
                      {r.complaint_code}
                      {r.reopen_count > 0 && <span className="ml-1 rounded bg-purple-100 px-1 text-[10px] text-purple-700">reopened</span>}
                    </td>
                    <td className="px-4 py-3">
                      <span className="font-medium text-slate-900">{r.client_name}</span>
                      <span className="block text-xs text-slate-500">{fmtDate(r.created_at)}{r.source === 'ADMIN_ON_BEHALF' && ' · logged by admin'}</span>
                    </td>
                    <td className="px-4 py-3 max-w-xs">
                      <span className="text-xs text-slate-500">{categoryShort(r.category)}</span>
                      <span className="block truncate text-slate-900">{r.subject}</span>
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                      {r.booking_code && <Link to={`/admin/bookings/${r.booking_id}/detail`} className="block hover:text-blue-600 hover:underline">{r.booking_code}</Link>}
                      {r.staff_name && <Link to={`/admin/staff/${r.staff_profile_id}/detail`} className="block hover:text-blue-600 hover:underline">{r.staff_code || r.staff_name}</Link>}
                      {r.internal_staff_name && <span className="block">{r.internal_staff_name}</span>}
                      {!r.booking_code && !r.staff_name && !r.internal_staff_name && '—'}
                    </td>
                    <td className="px-4 py-3"><span className={`rounded px-2 py-0.5 text-xs font-semibold ${pr.cls}`}>{pr.label}</span></td>
                    <td className="px-4 py-3"><span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${st.cls}`}>{st.label}</span></td>
                    <td className="px-4 py-3 text-slate-700">{r.assignee_name || <span className="text-slate-400">—</span>}</td>
                    <td className={`px-4 py-3 whitespace-nowrap text-xs font-medium ${open ? (r.is_overdue ? 'text-red-600' : 'text-slate-700') : 'text-slate-400'}`}>
                      {open ? dueLabel(r.sla_due_at) : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {pagination.pages > 1 && (
          <div className="flex items-center justify-between border-t border-slate-200 px-4 py-3 text-sm text-slate-600">
            <span>{pagination.total} complaints</span>
            <div className="flex items-center gap-2">
              <button disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="rounded-lg border border-slate-200 p-1.5 disabled:opacity-40"><ChevronLeft className="w-4 h-4" /></button>
              <span>Page {page} of {pagination.pages}</span>
              <button disabled={page >= pagination.pages} onClick={() => setPage((p) => p + 1)} className="rounded-lg border border-slate-200 p-1.5 disabled:opacity-40"><ChevronRight className="w-4 h-4" /></button>
            </div>
          </div>
        )}
      </div>

      {logOpen && (
        <LogComplaintModal
          onClose={() => setLogOpen(false)}
          onCreated={(c) => { setLogOpen(false); navigate(`/admin/complaints/${c.complaint_id}`); }}
        />
      )}
    </AdminLayout>
  );
}
