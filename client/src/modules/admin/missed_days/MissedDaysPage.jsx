// Missed days: past service days on any booking with no staff pay or client invoice decision, so
// they are caught before salaries are paid. Rules: backend/services/undecidedDays.js.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckCircle2, ChevronDown, ChevronRight, Loader2, Search } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import { ClientLink } from '../components/EntityLinks';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { UndecidedDaysList } from '../bookings/UndecidedDaysPanel';
import { BTN_PLAIN, BTN_PRIMARY, buildDecisions, fmtDay, isClosedStatus, plural } from '../bookings/closedBookingUi';
import { ErrorNote } from '../bookings/ModalShell';

const FILTERS = [['all', 'All'], ['pay', 'Staff pay missing'], ['invoice', 'Invoice missing'], ['closed', 'Closed bookings']];

function BookingRow({ group, open, onToggle, canPay, canInvoice, onSaved }) {
  const [choices, setChoices] = useState({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const picked = Object.keys(choices).length;
  const save = async () => {
    const built = buildDecisions(group.days, choices);
    if (built.error) { setError(built.error); return; }
    setSaving(true); setError('');
    try {
      await apiClient.decideUndecidedDays(group.booking_id, { decisions: built.decisions, note: 'Decided from Missed days' });
      setChoices({});
      await onSaved(`${plural(built.decisions.length, 'decision')} saved for ${group.booking_code}.`);
    } catch (e) { setError(e.message || 'Failed to save'); }
    finally { setSaving(false); }
  };
  const pays = group.days.reduce((n, d) => n + d.pays.length, 0);
  const invoices = group.days.filter((d) => d.invoice_missing).length;
  return (
    <li>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
        <button type="button" onClick={onToggle} aria-expanded={open} className="flex items-center gap-2 text-left text-sm font-semibold text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600">
          {open ? <ChevronDown className="h-4 w-4 text-slate-500" /> : <ChevronRight className="h-4 w-4 text-slate-500" />}
          {plural(group.days.length, 'day')}
        </button>
        <Link to={`/admin/bookings/${group.booking_id}/detail`} className="font-mono text-xs font-semibold text-blue-700 hover:underline">{group.booking_code}</Link>
        <span className="min-w-0 flex-1 truncate text-sm text-slate-700"><ClientLink id={group.client_id}>{group.client_name}</ClientLink></span>
        <span className="text-xs text-slate-500">{[pays && `${pays} not paid`, invoices && `${invoices} not invoiced`].filter(Boolean).join(' · ')}</span>
        <span className="text-xs tabular-nums text-slate-500">oldest {fmtDay(group.days[0].service_date)}</span>
        {isClosedStatus(group.booking_status) && <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-600">Closed</span>}
      </div>
      {open && (
        <div className="space-y-3 bg-slate-50 px-4 pb-4 pt-1">
          <UndecidedDaysList days={group.days} choices={choices} onChange={setChoices} canPay={canPay} canInvoice={canInvoice} />
          <ErrorNote>{error}</ErrorNote>
          <button type="button" onClick={save} disabled={saving || !picked} className={BTN_PRIMARY}>{saving && <Loader2 className="h-4 w-4 animate-spin" />}Save {picked ? plural(picked, 'decision') : 'decisions'}</button>
        </div>
      )}
    </li>
  );
}

export default function MissedDaysPage() {
  const { hasPermission } = useAdminAuth();
  const canPay = hasPermission('ATTENDANCE_CONFIRM_SALARY');
  const canInvoice = hasPermission('BOOKING_CONFIRM_DAILY_INVOICE');
  const [days, setDays] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [filter, setFilter] = useState('all');
  const [params] = useSearchParams();
  const [search, setSearch] = useState(params.get('search') || '');
  const [open, setOpen] = useState(null);

  const load = useCallback(async () => {
    try { setDays((await apiClient.getMissedDays()).data.days || []); setError(''); }
    catch (e) { setError(e.message || 'Failed to load the missed days'); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const map = new Map();
    for (const d of days || []) {
      if (filter === 'pay' && !d.pays.length) continue;
      if (filter === 'invoice' && !d.invoice_missing) continue;
      if (filter === 'closed' && !isClosedStatus(d.booking_status)) continue;
      if (q && !`${d.booking_code} ${d.client_name} ${d.pays.map((p) => `${p.staff_name} ${p.staff_code}`).join(' ')}`.toLowerCase().includes(q)) continue;
      if (!map.has(d.booking_id)) map.set(d.booking_id, { ...d, days: [] });
      map.get(d.booking_id).days.push(d);
    }
    const list = [...map.values()];
    list.forEach((g) => g.days.sort((a, b) => a.service_date.localeCompare(b.service_date)));
    return list.sort((a, b) => a.days[0].service_date.localeCompare(b.days[0].service_date));
  }, [days, filter, search]);
  const shown = groups.reduce((n, g) => n + g.days.length, 0);

  return (
    <AdminLayout title="Missed days" subtitle="Past days that nobody paid, invoiced or skipped yet.">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          {FILTERS.map(([value, label]) => (
            <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)} className={filter === value ? BTN_PRIMARY : BTN_PLAIN}>{label}</button>
          ))}
          <div className="relative ml-auto w-full sm:w-64">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
            <input type="search" aria-label="Search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Booking, client or staff"
              className="h-9 w-full rounded-md border border-slate-300 bg-white pl-8 pr-2.5 text-sm outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100" />
          </div>
        </div>
        {message && <div role="status" className="flex items-center gap-2 text-sm text-emerald-700"><CheckCircle2 className="h-4 w-4" />{message}</div>}
        <ErrorNote>{error}</ErrorNote>
        {days === null && !error && <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />Loading…</div>}
        {days && (
          groups.length ? (
            <>
              <p className="text-sm text-slate-600">{plural(shown, 'day')} on {plural(groups.length, 'booking')}, oldest first</p>
              <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
                {groups.map((g) => (
                  <BookingRow key={g.booking_id} group={g} open={open === g.booking_id} canPay={canPay} canInvoice={canInvoice}
                    onToggle={() => { setMessage(''); setOpen(open === g.booking_id ? null : g.booking_id); }}
                    onSaved={async (text) => { await load(); setMessage(text); }} />
                ))}
              </ul>
            </>
          ) : <div className="rounded-lg border border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500">{days.length ? 'No days match this filter.' : 'Every past day is decided.'}</div>
        )}
      </div>
    </AdminLayout>
  );
}
