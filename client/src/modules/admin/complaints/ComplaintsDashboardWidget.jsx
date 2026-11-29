// Admin dashboard card: open / urgent / overdue complaint counts + the 5 most urgent.
// Renders nothing for admins without VIEW_COMPLAINTS, or when there are no open complaints.
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { MessageSquareWarning, ShieldAlert } from 'lucide-react';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { PRIORITY, categoryShort, dueLabel } from '../../../constants/complaintCategories';

export default function ComplaintsDashboardWidget() {
  const { hasPermission, permissionsLoaded } = useAdminAuth();
  const [s, setS] = useState(null);
  const allowed = permissionsLoaded && hasPermission('VIEW_COMPLAINTS');

  useEffect(() => {
    if (!allowed) return;
    apiClient.getComplaintSummary().then((r) => setS(r.data)).catch(() => {});
  }, [allowed]);

  if (!allowed || !s || !s.open) return null;
  const stat = (label, value, to, tone) => (
    <Link to={to} className="rounded-lg border border-slate-200 px-3 py-2 hover:border-slate-300">
      <p className="text-[11px] text-slate-500">{label}</p>
      <p className={`text-lg font-bold ${value ? tone : 'text-slate-900'}`}>{value}</p>
    </Link>
  );

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5">
      <div className="flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900"><MessageSquareWarning className="w-4 h-4 text-blue-600" /> Complaints</h2>
        <Link to="/admin/complaints" className="text-xs text-blue-700 hover:underline">Open inbox</Link>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        {stat('Open', s.open, '/admin/complaints', 'text-slate-900')}
        {stat('Urgent', s.urgent, '/admin/complaints?priority=URGENT', 'text-red-600')}
        {stat('Overdue', s.overdue, '/admin/complaints?overdue=true', 'text-amber-600')}
      </div>
      <ul className="mt-3 divide-y divide-slate-100">
        {(s.top || []).map((c) => {
          const overdue = new Date(c.sla_due_at) < new Date();
          return (
            <li key={c.complaint_id}>
              <Link to={`/admin/complaints/${c.complaint_id}`} className="flex items-center gap-3 py-2 text-sm hover:bg-slate-50">
                {c.category === 'SAFETY' ? <ShieldAlert className="w-4 h-4 text-red-600 shrink-0" /> : <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${PRIORITY[c.priority]?.cls}`}>{PRIORITY[c.priority]?.label}</span>}
                <span className="min-w-0 flex-1 truncate"><span className="font-mono text-xs text-slate-500 mr-1.5">{c.complaint_code}</span>{c.subject}<span className="text-xs text-slate-500"> · {c.client_name} · {categoryShort(c.category)}</span></span>
                <span className={`shrink-0 text-xs ${overdue ? 'font-semibold text-red-600' : 'text-slate-500'}`}>{dueLabel(c.sla_due_at)}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
