import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { MoreHorizontal } from 'lucide-react';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import { money, fmtDate } from '../../../utils/internalSalary';
import { ROLE_OPTIONS, rolesOf, roleName, isSales, isRecruiter, STATUS_TONE } from './roles';
import { card, th, cap, Btn, Pill, Chip, Avatar, Segmented, PeriodBar, Menu } from './ui';
import SearchBox from './SearchBox';

const PAGE = 25;
const STATUSES = ['All', 'Active', 'On Leave', 'Inactive'];

export const salesAmount = (m) => parseFloat(m.period_registrations_amount || 0) + parseFloat(m.period_bookings_amount || 0);

const StaffView = ({ staff, customRoles, period, onPeriod, can, onEdit, onDevices, onToggleActive, onDelete }) => {
  const navigate = useNavigate();
  const [status, setStatus] = useState('All');
  const [role, setRole] = useState('All');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState({ key: 'name', dir: 1 });
  const [limit, setLimit] = useState(PAGE);
  const [resetKey, setResetKey] = useState(0);

  useEffect(() => { setLimit(PAGE); }, [status, role, query]);

  const customUsed = [...new Map(
    staff.flatMap(rolesOf).filter((r) => r.role === 'CUSTOM_ROLE').map((r) => [r.custom_role_id, roleName(r, customRoles)])
  ).entries()];

  const sortValue = {
    name: (m) => m.full_name.toLowerCase(),
    joined: (m) => m.joined_date || '',
    sales: (m) => (isSales(m) ? salesAmount(m) : -1),
    recruits: (m) => (isRecruiter(m) ? 0 : -1) + (m.period_recruits || 0),
  }[sort.key];

  const rows = staff
    .filter((m) => status === 'All' || (m.status || 'Active') === status)
    .filter((m) => role === 'All' || rolesOf(m).some((r) => (r.role === 'CUSTOM_ROLE' ? r.custom_role_id : r.role) === role))
    .filter((m) => !query || [m.full_name, m.email, m.phone, formatMobileNumber(m.phone), ...rolesOf(m).map((r) => roleName(r, customRoles))]
      .some((v) => v?.toLowerCase().includes(query)))
    .sort((a, b) => {
      const x = sortValue(a);
      const y = sortValue(b);
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });

  const sortHead = (key, label, firstDir) => (
    <th className={th} aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className="font-bold uppercase tracking-wide hover:text-slate-900" onClick={() => setSort((s) => ({ key, dir: s.key === key ? -s.dir : firstDir }))}>
        {label}{sort.key === key ? (sort.dir === 1 ? ' ↑' : ' ↓') : ''}
      </button>
    </th>
  );
  const open = (m) => navigate(`/admin/internal-staff/${m.id}`);
  const clear = () => { setStatus('All'); setRole('All'); setQuery(''); setResetKey((k) => k + 1); };

  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <Segmented
          label="Status"
          value={status}
          onChange={setStatus}
          options={STATUSES.map((s) => ({ key: s, label: `${s} · ${s === 'All' ? staff.length : staff.filter((m) => (m.status || 'Active') === s).length}` }))}
        />
        <SearchBox key={resetKey} onSearch={setQuery} placeholder="Search name, role, phone or email" />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className={`${cap} mr-1`}>Role</span>
        {[['All', 'All roles'], ...ROLE_OPTIONS.map((r) => [r.value, r.label]), ...customUsed].map(([value, label]) => (
          <Chip key={value} on={role === value} onClick={() => setRole(value)}>{label}</Chip>
        ))}
      </div>
      <PeriodBar title="Period" period={period} onChange={onPeriod} note="applies to the Sales and Recruits columns" />

      <div className={card}>
        <div className="overflow-x-auto xl:overflow-visible">
          <table className="w-full min-w-[1080px] text-sm">
            <thead className="border-b border-slate-200 bg-slate-50">
              <tr>
                {sortHead('name', 'Name', 1)}
                <th className={th}>Roles</th>
                <th className={th}>Phone</th>
                <th className={th}>Status</th>
                <th className={th}>Access</th>
                {sortHead('sales', 'Sales', -1)}
                {sortHead('recruits', 'Recruits', -1)}
                {sortHead('joined', 'Joined', -1)}
                <th className={th}><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.slice(0, limit).map((m) => (
                <tr key={m.id} className="text-slate-700 hover:bg-slate-50">
                  <td className="px-4 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <Avatar name={m.full_name} />
                      <div className="min-w-0">
                        <button type="button" onClick={() => open(m)} className="text-left font-semibold text-slate-900 hover:text-blue-700">{m.full_name}</button>
                        <div className="max-w-[200px] truncate text-[13px] text-slate-500">{m.email}</div>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex max-w-[200px] flex-wrap gap-1">
                      {rolesOf(m).map((r) => <Pill key={`${r.role}-${r.custom_role_id}`} tone={r.role === 'CUSTOM_ROLE' ? 'info' : 'mute'}>{roleName(r, customRoles)}</Pill>)}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 tabular-nums">{formatMobileNumber(m.phone) || '—'}</td>
                  <td className="px-4 py-2.5"><Pill tone={STATUS_TONE[m.status || 'Active']}>{m.status || 'Active'}</Pill></td>
                  <td className="px-4 py-2.5">
                    <Pill tone={m.user_id ? 'info' : 'mute'}>{m.user_id ? 'Login' : 'No login'}</Pill>
                    {m.user_id && <div className="mt-0.5 text-[13px] text-slate-500">{m.device_count || 0} device{m.device_count === 1 ? '' : 's'}</div>}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5">
                    {isSales(m) ? (
                      <>
                        <b className="tabular-nums text-slate-900">{m.period_registrations || 0} reg · {m.period_bookings || 0} bookings</b>
                        <div className="text-[13px] tabular-nums text-slate-500">{money(salesAmount(m))}</div>
                      </>
                    ) : <span className="text-slate-400">—</span>}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5">
                    {isRecruiter(m) || m.period_recruits
                      ? <b className="tabular-nums text-slate-900">{m.period_recruits || 0}</b>
                      : <span className="text-slate-400">—</span>}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-[13px] text-slate-500">{fmtDate(m.joined_date)}</td>
                  <td className="px-4 py-2.5 text-right">
                    <Menu
                      trigger={({ open: isOpen, toggle }) => (
                        <button type="button" onClick={toggle} aria-expanded={isOpen} aria-label={`Actions for ${m.full_name}`} className="rounded-lg p-2 text-blue-700 hover:bg-blue-50">
                          <MoreHorizontal className="h-4 w-4" />
                        </button>
                      )}
                      items={[
                        { label: 'Open profile', onClick: () => open(m) },
                        can('INTERNAL_STAFF_EDIT') && { label: 'Edit details', onClick: () => onEdit(m) },
                        m.user_id && { label: 'Manage devices', onClick: () => onDevices(m) },
                        can('INTERNAL_STAFF_EDIT') && { label: m.status === 'Inactive' ? 'Reactivate' : 'Deactivate', onClick: () => onToggleActive(m) },
                        can('INTERNAL_STAFF_REMOVE') && { label: 'Delete…', danger: true, onClick: () => onDelete(m) },
                      ]}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length === 0 && (
          <div className="p-10 text-center text-sm text-slate-500">No staff match your filters. <Btn className="ml-2" onClick={clear}>Clear filters</Btn></div>
        )}
        {rows.length > limit && (
          <div className="border-t border-slate-100 p-3.5 text-center"><Btn onClick={() => setLimit((l) => l + PAGE)}>Show {Math.min(PAGE, rows.length - limit)} more</Btn></div>
        )}
        <div className="rounded-b-xl border-t border-slate-100 bg-slate-50 px-5 py-3 text-[13px] text-slate-500">
          Showing {Math.min(limit, rows.length)} of {staff.length} team members
        </div>
      </div>
    </div>
  );
};

export default StaffView;
