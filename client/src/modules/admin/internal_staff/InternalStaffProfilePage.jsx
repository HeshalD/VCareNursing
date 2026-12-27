import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ChevronDown, Plus } from 'lucide-react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Legend } from 'recharts';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { ClientLink, PatientLink } from '../components/EntityLinks';
import StaffComplaintsPanel from '../complaints/StaffComplaintsPanel';
import PayslipPreviewModal from '../internal_staff_salary/PayslipPreviewModal';
import { patientDisplayName } from '../../../utils/clientName';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import {
  money, fmtDate, monthLabel, currentMonth, calcSheetRow, SHEET_STATUS, defaultPeriod, periodRange, periodLabel,
} from '../../../utils/internalSalary';
import { rolesOf, roleName, isSales, isRecruiter, STATUS_TONE } from './roles';
import { card, th, cap, Btn, Pill, Chip, Avatar, Segmented, PeriodBar, Stat, Menu, Confirm, Spinner, useToast } from './ui';
import StaffDrawer from './StaffDrawer';
import DevicesDrawer from './DevicesDrawer';
import { GOAL_LABEL, GoalDrawer, AdvanceDrawer, GenerateSheetDialog } from './ProfileForms';

const WORK_PAGE = 10;
const net = (s) => calcSheetRow(s).net;
const Empty = ({ children }) => <div className="px-5 py-8 text-center text-[13px] text-slate-500">{children}</div>;
const text = (v) => (v || '').replace(/_/g, ' ');

const InternalStaffProfilePage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const { hasPermission } = useAdminAuth();
  const canSalary = hasPermission('VIEW_INTERNAL_STAFF_SALARY');
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') || (canSalary ? 'overview' : 'complaints');
  const setTab = (t) => setParams({ tab: t }, { replace: true });

  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [customRoles, setCustomRoles] = useState([]);
  const [period, setPeriod] = useState(defaultPeriod);
  const [attribution, setAttribution] = useState({ registrations: [], bookings: [], recruits: [] });
  const [workKind, setWorkKind] = useState('registrations');
  const [workLimit, setWorkLimit] = useState(WORK_PAGE);
  const [panel, setPanel] = useState(null); // { kind, ... } for drawers and dialogs
  const [calcNote, setCalcNote] = useState('');
  const [toastNode, toast] = useToast();

  const load = useCallback(async () => {
    try {
      const staffRes = await apiClient.getInternalStaff(id);
      const next = { staff: staffRes.staff, sheets: [], goals: [], advances: [], work: {}, history: [], monthRegs: 0, monthRecruits: 0 };
      if (canSalary) {
        const [profile, goals, advances, work, history, month] = await Promise.all([
          apiClient.getInternalStaffSalaryProfile(id),
          apiClient.listStaffGoals(id),
          apiClient.listStaffAdvances(id),
          apiClient.getCoordinatorWork(id),
          apiClient.getStaffPerformanceHistory(id),
          apiClient.getSalesAttribution(id, currentMonth()),
        ]);
        Object.assign(next, {
          staff: { ...staffRes.staff, ...profile.staff, roles: staffRes.staff.roles },
          sheets: profile.sheets || [], goals: goals.goals || [], advances: advances.advances || [],
          work, history: history.history || [], monthRegs: month.registrations.length,
          monthRecruits: month.recruits.filter((r) => r.pay_eligible).length,
          monthCommissions: month.registrations.reduce((s, r) => s + r.commission_amount, 0),
        });
      }
      setData(next);
      setError(null);
    } catch (e) {
      setError(e.message || 'Failed to load staff profile');
    }
  }, [id, canSalary]);

  const { from, to } = periodRange(period);
  useEffect(() => { setData(null); load(); }, [load]);
  useEffect(() => {
    if (!canSalary) return;
    apiClient.getSalesAttributionRange(id, { ...(from ? { from } : {}), ...(to ? { to } : {}) })
      .then(setAttribution)
      .catch((e) => toast(e.message || 'Failed to load sales credits', 'error'));
  }, [id, from, to, canSalary, toast]);
  useEffect(() => { apiClient.listCustomRoles().then((r) => setCustomRoles(r.roles || [])).catch(() => {}); }, []);

  if (error) return <AdminLayout title="Internal Staff Profile"><div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div></AdminLayout>;
  if (!data) return <AdminLayout title="Internal Staff Profile" subtitle="Loading…"><Spinner /></AdminLayout>;

  const { staff, sheets, goals, advances, work, history, monthRegs, monthRecruits } = data;
  const sales = isSales(staff);
  // Older recruits have no dates, so they only count under All time.
  const recruitTotal = attribution.recruits.length + (period.key === 'all' ? staff.legacy_recruited_count || 0 : 0);
  const recruiter = isRecruiter(staff) || recruitTotal > 0;
  const status = staff.status || 'Active';
  const pending = advances.filter((a) => a.status !== 'SETTLED');
  const outstanding = pending.reduce((s, a) => s + parseFloat(a.amount), 0);
  const latest = sheets.find((s) => s.status !== 'DRAFT');
  const activeGoals = goals.filter((g) => g.status === 'ACTIVE');
  const canEdit = hasPermission('INTERNAL_STAFF_EDIT');
  const canGoal = hasPermission('INTERNAL_STAFF_GOAL_MANAGE');
  const canAdvance = hasPermission('INTERNAL_STAFF_ADVANCE_GIVE');
  const canBuild = hasPermission('INTERNAL_STAFF_SALARY_BUILD');
  const openBuilder = (sheetId) => navigate(`/admin/internal-staff-salary/build/${sheetId}?from=profile`);

  const toggleFlag = async (key, label) => {
    try {
      await apiClient.updateInternalStaff(id, { [key]: !staff[key] });
      toast(`${label} turned ${staff[key] ? 'off' : 'on'} · applies from the next sheet`);
      await load();
    } catch (e) {
      toast(e.message || 'Failed to update', 'error');
    }
  };

  const setActive = async (active) => {
    try {
      await apiClient.updateInternalStaff(id, { status: active ? 'Active' : 'Inactive' });
      toast(`${staff.full_name} ${active ? 'reactivated' : 'deactivated'}`);
      await load();
    } catch (e) {
      toast(e.message || 'Failed to update', 'error');
    }
    setPanel(null);
  };

  const closeGoal = async (goalId) => {
    try {
      await apiClient.updateStaffGoal(goalId, { status: 'CLOSED' });
      toast('Goal closed');
      await load();
    } catch (e) {
      toast(e.message || 'Failed to close goal', 'error');
    }
  };

  const cancelAdvance = async (advanceId) => {
    try {
      await apiClient.cancelStaffAdvance(advanceId);
      toast('Advance cancelled');
      await load();
    } catch (e) {
      toast(e.message || 'Failed to cancel advance', 'error');
    }
    setPanel(null);
  };

  const calculate = async () => {
    try {
      const res = await apiClient.getPerformanceSummary(id, currentMonth());
      setCalcNote(`${res.registration_count} registrations this month · Goal reward ${money(res.goal_amount)} · Per-registration commissions ${money(res.per_registration_amount)}`);
      setTab('overview');
    } catch (e) {
      toast(e.message || 'Failed to calculate', 'error');
    }
  };

  const workLists = {
    registrations: { label: 'Registrations', rows: attribution.registrations.map((r) => ({ key: r.id, a: <ClientLink id={r.client_id}>{r.client_name}</ClientLink>, b: 'Registration fee paid', c: money(r.credited_amount), d: fmtDate(r.reg_fee_date) })) },
    bookings: { label: 'Bookings', rows: attribution.bookings.map((b) => ({ key: b.id, a: b.booking_code, b: <ClientLink id={b.client_id}>{b.client_name}</ClientLink>, c: money(b.credited_amount), d: `${fmtDate(b.assigned_at)} · ${text(b.status)}` })) },
    recruits: { label: 'Recruitments', rows: attribution.recruits.map((r) => ({ key: r.id, a: <Link className="hover:text-blue-700" to={`/admin/staff/${r.staff_profile_id}/detail`}>{r.staff_name}</Link>, b: r.staff_code || '—', c: r.has_worked ? 'Has worked' : 'Not worked yet', d: fmtDate(r.recruited_on) })) },
    requests: { label: 'Service requests', rows: (work.service_requests || []).map((r) => ({ key: r.request_id, a: r.payer_name, b: `${r.patient_name} · ${text(r.service_type)}`, c: text(r.status), d: fmtDate(r.created_at) })) },
    coordinated: { label: 'Coordinated bookings', rows: (work.bookings || []).map((b) => ({ key: b.booking_id, a: <ClientLink id={b.client_id}>{b.client_name || '—'}</ClientLink>, b: `${b.booking_code} · ${text(b.service_type)}`, c: text(b.status), d: fmtDate(b.start_date) })) },
    clients: { label: 'Clients', rows: (work.clients || []).map((c) => ({ key: c.client_profile_id, a: <ClientLink id={c.client_profile_id}>{c.full_name}</ClientLink>, b: c.client_code, c: '', d: '' })) },
    care: { label: 'Care profiles', rows: (work.care_profiles || []).map((p) => ({ key: p.patient_id, a: <PatientLink id={p.patient_id}>{patientDisplayName(p)}</PatientLink>, b: p.client_name, c: '', d: '' })) },
  };
  const workRows = workLists[workKind].rows;

  const tabs = [
    ...(canSalary ? [
      { key: 'overview', label: 'Overview' }, { key: 'work', label: 'Work' },
      { key: 'sheets', label: `Salary sheets · ${sheets.length}` }, { key: 'advances', label: `Advances · ${pending.length}` },
    ] : []),
    { key: 'complaints', label: 'Complaints & warnings' },
  ];
  const netChart = sheets.slice(0, 6).reverse().map((s) => ({ label: monthLabel(s.month), net: net(s) }));
  const workChart = history.map((h) => ({ ...h, label: monthLabel(h.month) }));

  return (
    <AdminLayout title="Internal Staff" subtitle={staff.full_name}>
      {toastNode}
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <Btn sm variant="ghost" onClick={() => navigate('/admin/internal-staff')}><ArrowLeft className="h-4 w-4" />Internal Staff</Btn>
          <div className="flex items-center gap-2">
            {canEdit && <Btn onClick={() => setPanel({ kind: 'edit' })}>Edit details</Btn>}
            <Menu
              trigger={({ open, toggle }) => <Btn variant="primary" aria-expanded={open} onClick={toggle}>Actions<ChevronDown className="h-4 w-4" /></Btn>}
              items={[
                canBuild && { label: 'Generate salary sheet…', onClick: () => setPanel({ kind: 'sheet' }) },
                canSalary && canAdvance && { label: 'Give advance', onClick: () => setPanel({ kind: 'advance' }) },
                canSalary && canGoal && { label: 'Add goal', onClick: () => setPanel({ kind: 'goal' }) },
                canSalary && { label: 'Calculate performance allowance', onClick: calculate },
                staff.user_id && { label: 'Manage devices', onClick: () => setPanel({ kind: 'devices' }) },
                canEdit && { label: status === 'Inactive' ? 'Reactivate' : 'Deactivate', onClick: () => setPanel({ kind: 'toggle' }) },
              ]}
            />
          </div>
        </div>

        <div className={`${card} flex flex-wrap items-center gap-4 px-5 py-4`}>
          <Avatar lg name={staff.full_name} />
          <div className="min-w-0 flex-1 basis-80">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold text-slate-900">{staff.full_name}</h1>
              <Pill tone={STATUS_TONE[status]}>{status}</Pill>
              <Pill tone={staff.user_id ? 'info' : 'mute'}>{staff.user_id ? 'Login account' : 'No login'}</Pill>
            </div>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {rolesOf(staff).map((r) => <Pill key={`${r.role}-${r.custom_role_id}`} tone={r.role === 'CUSTOM_ROLE' ? 'info' : 'mute'}>{roleName(r, customRoles)}</Pill>)}
            </div>
            <p className="mt-1.5 text-[13px] text-slate-500">{staff.email} · {formatMobileNumber(staff.phone) || '—'} · Joined {fmtDate(staff.joined_date)}</p>
          </div>
          {canSalary && (
            <div>
              <div className={`${cap} mb-1`}>Statutory deductions</div>
              <div className="flex gap-1.5">
                <Chip on={staff.epf_applicable} disabled={!canEdit} onClick={() => toggleFlag('epf_applicable', 'EPF')}>EPF {staff.epf_applicable ? 'On' : 'Off'}</Chip>
                <Chip on={staff.etf_applicable} disabled={!canEdit} onClick={() => toggleFlag('etf_applicable', 'ETF')}>ETF {staff.etf_applicable ? 'On' : 'Off'}</Chip>
              </div>
              <p className="mt-1 text-xs text-slate-500">Applies from the next salary sheet</p>
            </div>
          )}
        </div>

        {canSalary && (
          <div className={`${card} flex flex-wrap items-end gap-x-12 gap-y-3.5 px-6 py-4`}>
            <Stat label="Base salary" value={money(staff.base_salary)} />
            <Stat label="Latest net payable" value={latest ? money(net(latest)) : '—'} note={latest && monthLabel(latest.month)} />
            <Stat label="Pending advances" value={money(outstanding)} color={outstanding ? 'text-amber-700' : 'text-slate-900'} />
            {sales && <Stat label="Registrations" value={attribution.registrations.length} note={periodLabel(period)} color="text-blue-700" />}
            {sales && <Stat label="Bookings" value={attribution.bookings.length} note={periodLabel(period)} color="text-blue-700" />}
            {recruiter && <Stat label="Recruitments" value={recruitTotal} note={periodLabel(period)} color="text-blue-700" />}
            {recruiter && hasPermission('VIEW_RECRUITERS') && <Btn sm variant="ghost" className="ml-auto" onClick={() => navigate(`/admin/recruitments/${id}`)}>View on Recruitments page →</Btn>}
            {sales && hasPermission('VIEW_SALESPERSONS') && <Btn sm variant="ghost" className="ml-auto" onClick={() => navigate(`/admin/salespersons/${id}`)}>View on Salespersons page →</Btn>}
          </div>
        )}

        <Segmented label="Profile section" options={tabs} value={tab} onChange={setTab} />

        {tab === 'overview' && canSalary && (
          <>
            {calcNote && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900">
                <span>{calcNote}</span><Btn sm variant="ghost" onClick={() => setCalcNote('')}>Dismiss</Btn>
              </div>
            )}
            <div className={card}>
              <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
                <b className="text-sm">Goals &amp; progress</b>
                {canGoal && <Btn sm onClick={() => setPanel({ kind: 'goal' })}><Plus className="h-3.5 w-3.5" />Add goal</Btn>}
              </div>
              {!activeGoals.length ? <Empty>No active goal. Goals reward registrations or recruitments brought in during a month.</Empty> : (
                <div className="grid gap-3 px-5 py-4 md:grid-cols-2">
                  {activeGoals.map((g) => {
                    const trackable = !g.month || g.month === currentMonth();
                    const count = !trackable ? 0 : g.goal_type === 'RECRUITMENT_COUNT' ? monthRecruits : monthRegs;
                    const achieved = trackable && count >= g.target_count;
                    return (
                      <div key={g.id} className={`rounded-[10px] border p-3.5 ${achieved ? 'border-emerald-200 bg-emerald-50' : 'border-slate-200 bg-slate-50'}`}>
                        <div className="flex justify-between gap-2">
                          <div>
                            <b className="text-sm">{g.target_count} {GOAL_LABEL[g.goal_type]?.toLowerCase()} · {g.month ? monthLabel(g.month) : 'Recurring'}</b>
                            <div className="text-[13px] text-slate-500">Reward {money(g.reward_amount)}</div>
                          </div>
                          <Pill tone={achieved ? 'ok' : 'mute'}>{achieved ? 'Achieved' : trackable ? `${g.target_count - count} to go` : 'Not this month'}</Pill>
                        </div>
                        <div className="mb-1 mt-2.5 flex justify-between text-[13px] text-slate-500"><span>Progress</span><b className="tabular-nums text-slate-900">{count} / {g.target_count}</b></div>
                        <div className="h-2 overflow-hidden rounded bg-slate-200"><div className={`h-full ${achieved ? 'bg-emerald-600' : 'bg-blue-600'}`} style={{ width: `${Math.min(100, (count / g.target_count) * 100)}%` }} /></div>
                        {canGoal && (
                          <div className="mt-2.5 flex gap-1.5">
                            <Btn sm variant="ghost" onClick={() => setPanel({ kind: 'goal', goal: g })}>Edit</Btn>
                            <Btn sm variant="ghost" onClick={() => closeGoal(g.id)}>Close goal</Btn>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="grid gap-3.5 lg:grid-cols-2">
              <div className={`${card} p-4`}>
                <div className={`${cap} mb-3`}>{recruiter ? 'Registrations, bookings & recruitments per month' : 'Registrations & bookings per month'}</div>
                {!workChart.length ? <Empty>No history yet.</Empty> : (
                  <ResponsiveContainer width="100%" height={220}>
                    <BarChart data={workChart}>
                      <XAxis dataKey="label" axisLine={false} tickLine={false} fontSize={11} />
                      <YAxis axisLine={false} tickLine={false} allowDecimals={false} width={28} fontSize={11} />
                      <Tooltip /><Legend />
                      <Bar dataKey="registrations" name="Registrations" fill="#2563eb" radius={[3, 3, 0, 0]} />
                      <Bar dataKey="bookings" name="Bookings" fill="#93c5fd" radius={[3, 3, 0, 0]} />
                      {recruiter && <Bar dataKey="recruits" name="Recruitments" fill="#0f766e" radius={[3, 3, 0, 0]} />}
                    </BarChart>
                  </ResponsiveContainer>
                )}
              </div>
              <div className={`${card} p-4`}>
                <div className={`${cap} mb-3`}>Net payable per month</div>
                {!netChart.length ? <Empty>No salary sheets yet.</Empty> : (
                  <ResponsiveContainer width="100%" height={220}>
                    <BarChart data={netChart}>
                      <XAxis dataKey="label" axisLine={false} tickLine={false} fontSize={11} />
                      <YAxis axisLine={false} tickLine={false} width={44} fontSize={11} tickFormatter={(v) => `${Math.round(v / 1000)}k`} />
                      <Tooltip formatter={(v) => money(v)} />
                      <Bar dataKey="net" name="Net payable" fill="#2563eb" radius={[3, 3, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                )}
              </div>
            </div>
          </>
        )}

        {tab === 'work' && canSalary && (
          <>
            <PeriodBar title="Period" period={period} onChange={(p) => { setPeriod(p); setWorkLimit(WORK_PAGE); }} note="applies to registrations, bookings and recruitments" />
            <div className={card}>
              <div className="flex flex-wrap gap-2 border-b border-slate-100 px-5 py-3">
                {Object.entries(workLists).map(([key, w]) => <Chip key={key} on={workKind === key} onClick={() => { setWorkKind(key); setWorkLimit(WORK_PAGE); }}>{w.label} · {w.rows.length}</Chip>)}
              </div>
              {workRows.slice(0, workLimit).map((r) => (
                <div key={r.key} className="flex items-center justify-between gap-3 border-b border-slate-100 px-5 py-2.5 text-sm">
                  <div><div className="font-semibold text-slate-900">{r.a}</div><div className="text-[13px] text-slate-500">{r.b}</div></div>
                  <div className="text-right"><div className="font-semibold tabular-nums">{r.c}</div><div className="text-[13px] text-slate-500">{r.d}</div></div>
                </div>
              ))}
              {!workRows.length && <Empty>Nothing here for this period.</Empty>}
              {workRows.length > workLimit && <div className="p-3 text-center"><Btn onClick={() => setWorkLimit((l) => l + WORK_PAGE)}>Show {Math.min(WORK_PAGE, workRows.length - workLimit)} more</Btn></div>}
            </div>
          </>
        )}

        {tab === 'sheets' && canSalary && (
          <div className={`${card} overflow-hidden`}>
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
              <b className="text-sm">Salary sheets</b>
              {canBuild && <Btn sm variant="primary" onClick={() => setPanel({ kind: 'sheet' })}><Plus className="h-3.5 w-3.5" />Generate salary sheet…</Btn>}
            </div>
            {!sheets.length ? <Empty>No salary sheets yet. Generate the first one.</Empty> : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[700px] text-sm">
                  <thead className="bg-slate-50">
                    <tr><th className={th}>Month</th><th className={th}>Status</th><th className={`${th} !text-right`}>Net payable</th><th className={th}>Finalized on</th><th className={th}><span className="sr-only">Actions</span></th></tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {sheets.map((s) => (
                      <tr key={s.id}>
                        <td className="px-4 py-3 font-semibold text-slate-900">{monthLabel(s.month)}</td>
                        <td className="px-4 py-3"><Pill tone={SHEET_STATUS[s.status].tone}>{SHEET_STATUS[s.status].label}</Pill></td>
                        <td className="px-4 py-3 text-right font-semibold tabular-nums">{money(net(s))}</td>
                        <td className="px-4 py-3 text-[13px] text-slate-500">{fmtDate(s.finalized_at)}</td>
                        <td className="px-4 py-3">
                          <div className="flex justify-end gap-1.5">
                            <Btn sm onClick={() => setPanel({ kind: 'preview', sheetId: s.id })}>Preview</Btn>
                            {s.pdf_url
                              ? <a href={s.pdf_url} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center rounded-lg border border-slate-300 px-2.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-100">PDF</a>
                              : <Btn sm disabled title="PDF is created when the sheet is finalized">PDF</Btn>}
                            <Btn sm onClick={() => openBuilder(s.id)}>{s.status === 'DRAFT' ? 'Resume' : 'View'}</Btn>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'advances' && canSalary && (
          <>
            <div className={`${card} flex flex-wrap items-center justify-between gap-3 px-6 py-4`}>
              <div className="flex flex-wrap gap-12">
                <Stat label="Outstanding" value={money(outstanding)} color={outstanding ? 'text-amber-700' : 'text-slate-900'} />
                <Stat label="Total given" value={money(advances.reduce((s, a) => s + parseFloat(a.amount), 0))} />
              </div>
              {canAdvance && <Btn variant="primary" onClick={() => setPanel({ kind: 'advance' })}><Plus className="h-4 w-4" />Give advance</Btn>}
            </div>
            <div className={`${card} overflow-hidden`}>
              {advances.map((a) => (
                <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-3 text-sm">
                  <div>
                    <b className="tabular-nums">{money(a.amount)}</b> <span className="text-[13px] text-slate-500">· deducts from {monthLabel(a.month)}</span>
                    <div className="text-[13px] text-slate-500">{a.reason || 'No reason given'}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Pill tone={a.status === 'SETTLED' ? 'mute' : 'warn'}>{a.status === 'SETTLED' ? 'Settled' : 'Pending deduction'}</Pill>
                    {a.status !== 'SETTLED' && canAdvance && <Btn sm variant="ghost" onClick={() => setPanel({ kind: 'cancel', advance: a })}>Cancel advance</Btn>}
                  </div>
                </div>
              ))}
              {!advances.length && <Empty>No advances given.</Empty>}
              <p className="bg-slate-50 px-5 py-3 text-xs text-slate-500">Pending advances are deducted when the salary sheet for that month is finalized.</p>
            </div>
          </>
        )}

        {tab === 'complaints' && <StaffComplaintsPanel kind="internal" staffId={id} staffName={staff.full_name} />}
      </div>

      {panel?.kind === 'edit' && <StaffDrawer member={staff} customRoles={customRoles} toast={toast} onSaved={load} onClose={() => setPanel(null)} />}
      {panel?.kind === 'devices' && <DevicesDrawer member={staff} toast={toast} onClose={() => setPanel(null)} />}
      {panel?.kind === 'goal' && <GoalDrawer staffId={id} name={staff.full_name} goal={panel.goal} defaultType={recruiter && !sales ? 'RECRUITMENT_COUNT' : undefined} toast={toast} onSaved={load} onClose={() => setPanel(null)} />}
      {panel?.kind === 'advance' && <AdvanceDrawer staffId={id} name={staff.full_name} toast={toast} onSaved={load} onClose={() => setPanel(null)} />}
      {panel?.kind === 'sheet' && <GenerateSheetDialog staffId={id} sheets={sheets} toast={toast} onClose={() => setPanel(null)} onCreated={openBuilder} />}
      {panel?.kind === 'preview' && (
        <PayslipPreviewModal
          sheetId={panel.sheetId}
          toast={toast}
          canFinalize={hasPermission('INTERNAL_STAFF_SALARY_FINALIZE')}
          onClose={() => setPanel(null)}
          onFinalize={async () => {
            try {
              const res = await apiClient.finalizeSalarySheet(panel.sheetId);
              toast(res.notify_sent ? 'Finalized and sent on WhatsApp' : 'Finalized. WhatsApp could not be sent.', res.notify_sent ? 'success' : 'error');
              setPanel(null);
              await load();
            } catch (e) {
              toast(e.message || 'Failed to finalize', 'error');
            }
          }}
        />
      )}
      {panel?.kind === 'toggle' && (
        <Confirm
          title={`${status === 'Inactive' ? 'Reactivate' : 'Deactivate'} ${staff.full_name}?`}
          body={status === 'Inactive' ? 'They will be set to Active and regain access if they have a login.' : 'They lose login access and drop out of payroll. All history is kept and you can reactivate them any time.'}
          okLabel={status === 'Inactive' ? 'Reactivate' : 'Deactivate'}
          variant={status === 'Inactive' ? 'primary' : 'danger'}
          onCancel={() => setPanel(null)}
          onOk={() => setActive(status === 'Inactive')}
        />
      )}
      {panel?.kind === 'cancel' && (
        <Confirm
          title="Cancel this advance?"
          body={`${money(panel.advance.amount)} will be removed from the records and nothing will be deducted from their salary. Only do this if the money was not paid out.`}
          okLabel="Cancel advance"
          cancelLabel="Keep it"
          variant="danger"
          onCancel={() => setPanel(null)}
          onOk={() => cancelAdvance(panel.advance.id)}
        />
      )}
    </AdminLayout>
  );
};

export default InternalStaffProfilePage;
