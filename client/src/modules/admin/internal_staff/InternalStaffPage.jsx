// Internal Staff: one page with a Staff | Payroll switch (?view=payroll).
import React, { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Plus } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { defaultPeriod, periodRange, downloadCsv } from '../../../utils/internalSalary';
import { rolesOf, roleName, isSales, isRecruiter } from './roles';
import StaffView, { salesAmount } from './StaffView';
import StaffDrawer from './StaffDrawer';
import DevicesDrawer from './DevicesDrawer';
import PayrollView from '../internal_staff_salary/PayrollView';
import { Btn, Segmented, Spinner, Confirm, useToast } from './ui';

const InternalStaffPage = () => {
  const { hasPermission } = useAdminAuth();
  const canPayroll = hasPermission('VIEW_INTERNAL_STAFF_SALARY');
  const [params, setParams] = useSearchParams();
  const view = params.get('view') === 'payroll' && canPayroll ? 'payroll' : 'staff';

  const [staff, setStaff] = useState(null);
  const [customRoles, setCustomRoles] = useState([]);
  const [draftCount, setDraftCount] = useState(0);
  const [period, setPeriod] = useState(defaultPeriod);
  const [editing, setEditing] = useState(undefined); // undefined = closed, null = add
  const [devicesFor, setDevicesFor] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [payrollDrawer, setPayrollDrawer] = useState(null);
  const [toastNode, toast] = useToast();

  const { from, to } = periodRange(period);
  const loadStaff = useCallback(() => apiClient.listInternalStaff({ ...(from ? { from } : {}), ...(to ? { to } : {}) })
    .then((res) => setStaff(res.staff || []))
    .catch((e) => { setStaff((s) => s || []); toast(e.message || 'Failed to load staff', 'error'); }), [from, to, toast]);

  const loadDraftCount = useCallback(() => {
    if (!canPayroll) return;
    apiClient.listSalarySheets({ status: 'DRAFT' }).then((res) => setDraftCount(res.sheets?.length || 0)).catch(() => {});
  }, [canPayroll]);

  useEffect(() => { loadStaff(); }, [loadStaff]);
  useEffect(() => { loadDraftCount(); }, [loadDraftCount]);
  useEffect(() => {
    apiClient.listCustomRoles().then((res) => setCustomRoles(res.roles || [])).catch(() => {});
  }, []);

  const setActive = async (m, active) => {
    try {
      await apiClient.updateInternalStaff(m.id, { status: active ? 'Active' : 'Inactive' });
      await loadStaff();
      toast(`${m.full_name} ${active ? 'reactivated' : 'deactivated'}`);
    } catch (e) {
      toast(e.message || 'Failed to update', 'error');
    }
    setConfirm(null);
  };

  const remove = async (m) => {
    try {
      await apiClient.deleteInternalStaff(m.id);
      await loadStaff();
      toast('Staff member deleted');
    } catch (e) {
      toast(e.message || 'Failed to delete', 'error');
    }
    setConfirm(null);
  };

  const exportCsv = () => downloadCsv('internal-staff.csv', [
    ['Name', 'Email', 'Phone', 'Roles', 'Status', 'Login', 'Joined', 'Registrations', 'Bookings', 'Sales amount (LKR)', 'Recruits'],
    ...staff.map((m) => [
      m.full_name, m.email, m.phone, rolesOf(m).map((r) => roleName(r, customRoles)).join('; '), m.status,
      m.user_id ? 'Yes' : 'No', (m.joined_date || '').slice(0, 10),
      ...(isSales(m) ? [m.period_registrations, m.period_bookings, salesAmount(m)] : ['', '', '']),
      isRecruiter(m) || m.period_recruits ? m.period_recruits : '',
    ]),
  ]);

  return (
    <AdminLayout
      title="Internal Staff"
      subtitle="Manage your internal team, their access and their pay."
      actions={view === 'staff' ? (
        <div className="flex gap-2">
          <Btn onClick={exportCsv} disabled={!staff?.length}>Export CSV</Btn>
          {hasPermission('INTERNAL_STAFF_CREATE') && <Btn variant="primary" onClick={() => setEditing(null)}><Plus className="h-4 w-4" />Add staff</Btn>}
        </div>
      ) : (
        <div className="flex gap-2">
          <Btn onClick={() => setPayrollDrawer('presets')}>Salary presets</Btn>
          <Btn onClick={() => setPayrollDrawer('bank')}>Bank file</Btn>
        </div>
      )}
    >
      {toastNode}
      {!staff ? <Spinner /> : (
        <div className="flex flex-col gap-3.5">
          {canPayroll && (
            <Segmented
              label="View"
              value={view}
              onChange={(v) => { setPayrollDrawer(null); setParams(v === 'payroll' ? { view: 'payroll' } : {}); }}
              options={[
                { key: 'staff', label: `Staff · ${staff.length}` },
                { key: 'payroll', label: `Payroll${draftCount ? ` · ${draftCount} drafts` : ''}` },
              ]}
            />
          )}
          {view === 'staff' ? (
            <StaffView
              staff={staff}
              customRoles={customRoles}
              period={period}
              onPeriod={setPeriod}
              can={hasPermission}
              onEdit={setEditing}
              onDevices={setDevicesFor}
              onToggleActive={(m) => setConfirm({ kind: m.status === 'Inactive' ? 'activate' : 'deactivate', m })}
              onDelete={(m) => setConfirm({ kind: 'delete', m })}
            />
          ) : (
            <PayrollView
              staff={staff}
              customRoles={customRoles}
              toast={toast}
              drawer={payrollDrawer}
              onCloseDrawer={() => setPayrollDrawer(null)}
              onChanged={loadDraftCount}
            />
          )}
        </div>
      )}

      {editing !== undefined && (
        <StaffDrawer member={editing} customRoles={customRoles} toast={toast} onSaved={loadStaff} onClose={() => setEditing(undefined)} />
      )}
      {devicesFor && <DevicesDrawer member={devicesFor} toast={toast} onClose={() => { setDevicesFor(null); loadStaff(); }} />}
      {confirm?.kind === 'deactivate' && (
        <Confirm
          title={`Deactivate ${confirm.m.full_name}?`}
          body="They lose login access and drop out of payroll. Salary history, sales credits and advances are kept, and you can reactivate them any time."
          okLabel="Deactivate"
          variant="danger"
          onCancel={() => setConfirm(null)}
          onOk={() => setActive(confirm.m, false)}
        />
      )}
      {confirm?.kind === 'activate' && (
        <Confirm title={`Reactivate ${confirm.m.full_name}?`} body="They will be set to Active and regain access if they have a login." okLabel="Reactivate" onCancel={() => setConfirm(null)} onOk={() => setActive(confirm.m, true)} />
      )}
      {confirm?.kind === 'delete' && (
        <Confirm
          title={`Delete ${confirm.m.full_name} permanently?`}
          body={`This cannot be undone. On record: ${confirm.m.sheet_count || 0} salary sheets, ${confirm.m.advance_count || 0} advances, ${confirm.m.registrations_brought_count || 0} registration and ${confirm.m.bookings_brought_count || 0} booking sales credits. Deleting is refused if salary or sales records still depend on this person. Deactivate instead to keep everything.`}
          okLabel="Delete permanently"
          variant="danger"
          onCancel={() => setConfirm(null)}
          onOk={() => remove(confirm.m)}
        />
      )}
    </AdminLayout>
  );
};

export default InternalStaffPage;
