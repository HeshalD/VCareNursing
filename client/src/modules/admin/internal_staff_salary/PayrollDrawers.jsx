import React, { useEffect, useState } from 'react';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';
import { calcSheetRow, money, monthLabel } from '../../../utils/internalSalary';
import { cap, card, field, Btn, Pill, Segmented, Drawer } from '../internal_staff/ui';

export const BankDrawer = ({ rows, label, canPay, onClose, onDownload, onPay }) => (
  <Drawer
    title="Bank file"
    sub="Finalized, unpaid sheets in the selected period"
    onClose={onClose}
    footer={(
      <>
        <Btn disabled={!rows.length} onClick={onDownload}>Download payment list (CSV)</Btn>
        {canPay && <Btn variant="success" disabled={!rows.length} onClick={onPay}>Mark {rows.length} as paid…</Btn>}
      </>
    )}
  >
    <div className={`${card} bg-slate-50 px-4 py-3`}>
      <div className={cap}>Awaiting payment</div>
      <div className="text-xl font-bold tabular-nums">{money(rows.reduce((s, r) => s + calcSheetRow(r).net, 0))}</div>
      <div className="text-[13px] text-slate-500">{rows.length} finalized sheets · {label}</div>
    </div>
    <p className="text-xs text-amber-700">Internal staff bank details are not stored yet, so a CEFT upload file cannot be produced.</p>
    {rows.map((r) => (
      <div key={r.id} className="flex justify-between gap-3 border-b border-slate-100 py-1.5 text-[13px]">
        <span>{r.staff_name} <span className="text-slate-500">· {monthLabel(r.month)}</span></span>
        <b className="tabular-nums">{money(calcSheetRow(r).net)}</b>
      </div>
    ))}
    {!rows.length && <p className="py-6 text-center text-[13px] text-slate-500">No finalized sheets awaiting payment in this period.</p>}
  </Drawer>
);

export const PresetsDrawer = ({ onClose, toast }) => {
  const { hasPermission } = useAdminAuth();
  const canManage = hasPermission('INTERNAL_STAFF_SALARY_PRESET_MANAGE');
  const [presets, setPresets] = useState([]);
  const [type, setType] = useState('ALLOWANCE');
  const [name, setName] = useState('');

  useEffect(() => {
    apiClient.listSalaryPresets().then((res) => setPresets(res.presets || [])).catch((e) => toast(e.message, 'error'));
  }, [toast]);

  const add = async (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    try {
      const res = await apiClient.createSalaryPreset({ name: name.trim(), type });
      setPresets((p) => [...p, res.preset]);
      setName('');
      toast('Preset added');
    } catch (err) {
      toast(err.message || 'Failed to add preset', 'error');
    }
  };
  const toggle = async (p) => {
    try {
      const res = await apiClient.updateSalaryPreset(p.id, { is_active: !p.is_active });
      setPresets((list) => list.map((x) => (x.id === p.id ? res.preset : x)));
    } catch (err) {
      toast(err.message || 'Failed to update preset', 'error');
    }
  };
  const visible = presets.filter((p) => p.type === type);

  return (
    <Drawer title="Salary presets" sub="Quick labels for allowances and deductions" onClose={onClose}>
      <Segmented label="Preset type" value={type} onChange={setType} options={[{ key: 'ALLOWANCE', label: 'Allowances' }, { key: 'DEDUCTION', label: 'Deductions' }]} />
      {!visible.length && <p className="py-4 text-center text-[13px] text-slate-500">No presets yet.</p>}
      {visible.map((p) => (
        <div key={p.id} className="flex items-center justify-between gap-2 rounded-[10px] border border-slate-200 px-3 py-2 text-sm">
          <span className={p.is_active ? 'text-slate-900' : 'text-slate-400'}>{p.name}</span>
          <span className="flex items-center gap-2">
            <Pill tone={p.is_active ? 'ok' : 'mute'}>{p.is_active ? 'Active' : 'Inactive'}</Pill>
            {canManage && <Btn sm variant="ghost" onClick={() => toggle(p)}>{p.is_active ? 'Deactivate' : 'Activate'}</Btn>}
          </span>
        </div>
      ))}
      {canManage && (
        <form onSubmit={add} className="flex gap-2">
          <input aria-label="New preset name" className={field} placeholder={type === 'ALLOWANCE' ? 'e.g. Transport allowance' : 'e.g. Loan repayment'} value={name} onChange={(e) => setName(e.target.value)} />
          <Btn type="submit" variant="primary" className="!h-10">Add</Btn>
        </form>
      )}
    </Drawer>
  );
};
