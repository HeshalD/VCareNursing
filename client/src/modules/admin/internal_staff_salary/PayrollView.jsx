import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import {
  calcSheetRow, money, fmtDate, monthLabel, SHEET_STATUS, defaultPeriod, periodRange, periodLabel, downloadCsv,
} from '../../../utils/internalSalary';
import { card, th, Btn, Pill, Chip, Avatar, PeriodBar, Stat, Confirm, Spinner } from '../internal_staff/ui';
import { rolesOf, roleName } from '../internal_staff/roles';
import SearchBox from '../internal_staff/SearchBox';
import PayslipPreviewModal from './PayslipPreviewModal';
import { BankDrawer, PresetsDrawer } from './PayrollDrawers';

const net = (s) => calcSheetRow(s).net;
const total = (list) => list.reduce((sum, s) => sum + net(s), 0);

const PayrollView = ({ staff, customRoles, toast, drawer, onCloseDrawer, onChanged }) => {
  const navigate = useNavigate();
  const { hasPermission } = useAdminAuth();
  const canBuild = hasPermission('INTERNAL_STAFF_SALARY_BUILD');
  const canFinalize = hasPermission('INTERNAL_STAFF_SALARY_FINALIZE');

  const [period, setPeriod] = useState(defaultPeriod);
  const [sheets, setSheets] = useState(null);
  const [chip, setChip] = useState('All');
  const [query, setQuery] = useState('');
  const [resetKey, setResetKey] = useState(0);
  const [expanded, setExpanded] = useState({});
  const [previewId, setPreviewId] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [busy, setBusy] = useState(null);

  const range = periodRange(period);
  const from = range.from.slice(0, 7);
  const to = range.to.slice(0, 7);
  const single = !!from && from === to;

  const load = useCallback(() => apiClient.listSalarySheets({ ...(from ? { from } : {}), ...(to ? { to } : {}) })
    .then((res) => setSheets(res.sheets || []))
    .catch((e) => { setSheets([]); toast(e.message || 'Failed to load salary sheets', 'error'); }), [from, to, toast]);
  useEffect(() => { load(); }, [load]);

  const refresh = async () => { await load(); onChanged(); };

  if (!sheets) return <Spinner />;

  const roleText = (m) => rolesOf(m).map((r) => roleName(r, customRoles)).join(', ');
  const model = staff.filter((m) => m.status !== 'Inactive').map((m) => {
    const own = sheets.filter((s) => s.staff_id === m.id).sort((a, b) => b.month.localeCompare(a.month));
    return { m, own, one: single ? own[0] : null, status: single ? own[0]?.status || 'NONE' : null };
  });
  const has = (row, key) => {
    if (single) return row.status === key;
    return key === 'NONE' ? !row.own.length : row.own.some((s) => s.status === key);
  };
  const shown = model.filter((r) => (chip === 'All' || has(r, chip)) && (!query || `${r.m.full_name} ${roleText(r.m)}`.toLowerCase().includes(query)));
  const by = (status) => sheets.filter((s) => s.status === status);
  const notStarted = model.filter((r) => r.status === 'NONE');
  const drafts = single ? by('DRAFT') : [];
  const openSheet = (id) => navigate(`/admin/internal-staff-salary/build/${id}?from=payroll`);

  const generateOne = async (staffId) => {
    setBusy(staffId);
    try {
      const res = await apiClient.createSalarySheet(staffId, from);
      openSheet(res.sheet.id);
    } catch (e) {
      toast(e.message || 'Failed to generate the draft', 'error');
      setBusy(null);
    }
  };
  const generateAll = async () => {
    setBusy('all');
    try {
      const res = await apiClient.bulkGenerateSalarySheets(from);
      toast(`${res.created} draft sheets generated for ${monthLabel(from)}`);
      await refresh();
    } catch (e) {
      toast(e.message || 'Failed to generate drafts', 'error');
    } finally {
      setBusy(null);
    }
  };
  const finalize = async (ids) => {
    try {
      const res = await apiClient.bulkFinalizeSalarySheets(ids);
      const unsent = res.finalized - res.notified;
      toast(
        `${res.finalized} finalized${unsent ? ` · ${unsent} WhatsApp not sent` : ''}${res.failed.length ? ` · ${res.failed.length} failed` : ''}`,
        res.failed.length || unsent ? 'error' : 'success'
      );
    } catch (e) {
      toast(e.message || 'Failed to finalize', 'error');
    }
    setConfirm(null);
    await refresh();
  };
  const markPaid = async (ids) => {
    try {
      const res = await apiClient.bulkPaySalarySheets(ids);
      toast(`${res.paid} marked as paid`);
      onCloseDrawer();
    } catch (e) {
      toast(e.message || 'Failed to mark as paid', 'error');
    }
    setConfirm(null);
    await refresh();
  };

  return (
    <div className="flex flex-col gap-3.5">
      <PeriodBar week={false} title="Period" period={period} onChange={(p) => { setPeriod(p); setExpanded({}); }} />
      <div className={`${card} flex flex-wrap items-end gap-x-12 gap-y-3.5 px-6 py-4`}>
        <Stat label="Total net payable" value={money(total(sheets))} note={`${sheets.length} salary sheets`} />
        <Stat label="Paid" value={by('PAID').length} note={money(total(by('PAID')))} />
        <Stat label="Awaiting payment" value={by('FINALIZED').length} note={money(total(by('FINALIZED')))} />
        <Stat label="Drafts" value={by('DRAFT').length} note={money(total(by('DRAFT')))} />
        {single && <Stat label="Not started" value={notStarted.length} note={`of ${model.length} staff`} />}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap gap-2">
          {['All', 'NONE', 'DRAFT', 'FINALIZED', 'PAID'].map((k) => (
            <Chip key={k} on={chip === k} onClick={() => setChip(k)}>
              {k === 'All' ? 'All' : SHEET_STATUS[k].label} · {k === 'All' ? model.length : model.filter((r) => has(r, k)).length}
            </Chip>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {single && canBuild && notStarted.length > 0 && <Btn busy={busy === 'all'} onClick={generateAll}>Generate {notStarted.length} drafts</Btn>}
          {canFinalize && drafts.length > 0 && <Btn variant="primary" onClick={() => setConfirm({ kind: 'finalize', ids: drafts.map((s) => s.id), amount: total(drafts) })}>Finalize {drafts.length} drafts…</Btn>}
          <SearchBox key={resetKey} onSearch={setQuery} placeholder="Search staff" />
        </div>
      </div>

      <div className={card}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] text-sm">
            <thead className="border-b border-slate-200 bg-slate-50">
              <tr>
                <th className={th}>Staff</th><th className={th}>Status</th><th className={`${th} !text-right`}>Net payable</th>
                <th className={th}>Finalized</th><th className={th}><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shown.map(({ m, own, one, status }) => {
                const open = !!expanded[m.id];
                const count = (k) => own.filter((s) => s.status === k).length;
                const breakdown = [['PAID', 'paid'], ['FINALIZED', 'finalized'], ['DRAFT', 'draft']].filter(([k]) => count(k)).map(([k, l]) => `${count(k)} ${l}`).join(' · ');
                return (
                  <React.Fragment key={m.id}>
                    <tr className="hover:bg-slate-50">
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2.5">
                          <Avatar name={m.full_name} />
                          <div>
                            <div className="font-semibold text-slate-900">{m.full_name}</div>
                            <div className="text-[13px] text-slate-500">{roleText(m)}</div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-2.5">
                        {single
                          ? <Pill tone={SHEET_STATUS[status].tone}>{SHEET_STATUS[status].label}</Pill>
                          : <><Pill tone={own.length ? 'info' : 'mute'}>{own.length ? `${own.length} sheets` : 'Not started'}</Pill><div className="mt-0.5 text-xs text-slate-500">{breakdown}</div></>}
                      </td>
                      <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-slate-900">
                        {single ? (one ? money(net(one)) : '—') : (own.length ? money(total(own)) : '—')}
                      </td>
                      <td className="px-4 py-2.5 text-[13px] text-slate-500">{single ? fmtDate(one?.finalized_at) : '—'}</td>
                      <td className="px-4 py-2.5">
                        <div className="flex justify-end gap-1.5">
                          <Btn sm variant="ghost" onClick={() => navigate(`/admin/internal-staff/${m.id}`)}>Profile</Btn>
                          {single && status === 'NONE' && canBuild && <Btn sm variant="primary" busy={busy === m.id} onClick={() => generateOne(m.id)}>Generate draft</Btn>}
                          {single && one && <Btn sm variant={status === 'DRAFT' ? 'primary' : 'default'} onClick={() => openSheet(one.id)}>{status === 'DRAFT' ? 'Resume' : 'View'}</Btn>}
                          {!single && own.length > 0 && (
                            <Btn sm aria-expanded={open} onClick={() => setExpanded((e) => ({ ...e, [m.id]: !open }))}>
                              {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                              {open ? 'Hide sheets' : `Show ${own.length} sheets`}
                            </Btn>
                          )}
                        </div>
                      </td>
                    </tr>
                    {open && !single && own.map((s) => (
                      <tr key={s.id} className="bg-slate-50 text-slate-600">
                        <td className="py-2 pl-16 pr-4 font-semibold text-slate-900">{monthLabel(s.month)}</td>
                        <td className="px-4 py-2"><Pill tone={SHEET_STATUS[s.status].tone}>{SHEET_STATUS[s.status].label}</Pill></td>
                        <td className="px-4 py-2 text-right font-semibold tabular-nums text-slate-900">{money(net(s))}</td>
                        <td className="px-4 py-2 text-[13px]">{fmtDate(s.finalized_at)}</td>
                        <td className="px-4 py-2">
                          <div className="flex justify-end gap-1.5">
                            <Btn sm onClick={() => setPreviewId(s.id)}>Preview</Btn>
                            <Btn sm onClick={() => openSheet(s.id)}>{s.status === 'DRAFT' ? 'Resume' : 'View'}</Btn>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {shown.length === 0 && (
          <div className="p-9 text-center text-sm text-slate-500">
            No staff match. <Btn className="ml-2" onClick={() => { setChip('All'); setQuery(''); setResetKey((k) => k + 1); }}>Clear filters</Btn>
          </div>
        )}
        <div className="rounded-b-xl border-t border-slate-100 bg-slate-50 px-5 py-3 text-[13px] text-slate-500">
          Showing {shown.length} of {model.length} staff · {single ? monthLabel(from) : periodLabel(period)}
        </div>
      </div>

      {previewId && (
        <PayslipPreviewModal
          sheetId={previewId}
          toast={toast}
          canFinalize={canFinalize}
          onClose={() => setPreviewId(null)}
          onFinalize={async () => { await finalize([previewId]); setPreviewId(null); }}
        />
      )}
      {drawer === 'presets' && <PresetsDrawer toast={toast} onClose={onCloseDrawer} />}
      {drawer === 'bank' && (
        <BankDrawer
          rows={by('FINALIZED')}
          label={periodLabel(period)}
          canPay={canFinalize}
          onClose={onCloseDrawer}
          onDownload={() => downloadCsv(`salary-payments-${from || 'all'}.csv`, [
            ['Name', 'Phone', 'Month', 'Net payable (LKR)'],
            ...by('FINALIZED').map((s) => [s.staff_name, s.staff_phone, s.month, net(s).toFixed(2)]),
          ])}
          onPay={() => setConfirm({ kind: 'pay', ids: by('FINALIZED').map((s) => s.id) })}
        />
      )}
      {confirm?.kind === 'finalize' && (
        <Confirm
          title={`Finalize ${confirm.ids.length} salary sheets?`}
          body={`Net payable about ${money(confirm.amount)}; advances and performance pay are refreshed first. Each sheet locks, pending advances are settled and payslips go out on WhatsApp. A finalized sheet can be reopened until it is paid.`}
          okLabel="Finalize & send"
          onCancel={() => setConfirm(null)}
          onOk={() => finalize(confirm.ids)}
        />
      )}
      {confirm?.kind === 'pay' && (
        <Confirm
          title={`Mark ${confirm.ids.length} sheets as paid?`}
          body="Use this once the money has left the bank. Paid sheets are fully locked and cannot be reopened."
          okLabel="Mark as paid"
          variant="success"
          onCancel={() => setConfirm(null)}
          onOk={() => markPaid(confirm.ids)}
        />
      )}
    </div>
  );
};

export default PayrollView;
