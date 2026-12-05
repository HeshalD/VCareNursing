import React, { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import apiClient from '../../../api/api';
import { Btn, Pill, Drawer, field } from './ui';

const TONE = { ACTIVE: 'ok', PENDING: 'warn', REVOKED: 'bad' };

const DevicesDrawer = ({ member, onClose, toast }) => {
  const [devices, setDevices] = useState(null);
  const [label, setLabel] = useState('');
  const [assigning, setAssigning] = useState(false);
  const [confirmId, setConfirmId] = useState(null);

  useEffect(() => {
    apiClient.listDevicesForUser(member.user_id)
      .then((res) => setDevices(res.devices || []))
      .catch((e) => { setDevices([]); toast(e.message || 'Failed to load devices', 'error'); });
  }, [member.user_id, toast]);

  const assign = async (e) => {
    e.preventDefault();
    if (!label.trim()) return;
    setAssigning(true);
    try {
      const res = await apiClient.assignDevice(member.user_id, label.trim());
      setDevices((d) => [res.device, ...(d || [])]);
      setLabel('');
      toast(`Device assigned · activation code ${res.device.activation_code}`);
    } catch (err) {
      toast(err.message || 'Failed to assign device', 'error');
    } finally {
      setAssigning(false);
    }
  };

  const revoke = async (id) => {
    if (confirmId !== id) { setConfirmId(id); return; }
    try {
      await apiClient.revokeDevice(id);
      setDevices((d) => d.map((x) => (x.id === id ? { ...x, status: 'REVOKED', activation_code: null } : x)));
      toast('Device revoked');
    } catch (err) {
      toast(err.message || 'Failed to revoke device', 'error');
    }
    setConfirmId(null);
  };

  return (
    <Drawer title="Devices" sub={member.full_name} onClose={onClose} footer={<Btn variant="primary" onClick={onClose}>Done</Btn>}>
      <form onSubmit={assign} className="flex gap-1.5">
        <input aria-label="New device name" className={field} placeholder="e.g. Dell Laptop #14" value={label} onChange={(e) => setLabel(e.target.value)} />
        <Btn type="submit" variant="primary" className="!h-10" busy={assigning}>Assign</Btn>
      </form>
      {devices === null && <p className="text-center text-[13px] text-slate-500">Loading…</p>}
      {devices?.length === 0 && <p className="py-5 text-center text-[13px] text-slate-500">No devices assigned yet.</p>}
      {devices?.map((d) => (
        <div key={d.id} className="flex items-center justify-between gap-2 rounded-[10px] border border-slate-200 px-3 py-2.5">
          <div>
            <b className="text-sm">{d.label || 'Device'}</b> <Pill tone={TONE[d.status]}>{d.status}</Pill>
            {d.status === 'PENDING' && d.activation_code && (
              <div>
                <button type="button" onClick={() => { navigator.clipboard.writeText(d.activation_code); toast('Activation code copied'); }} className="mt-1 inline-flex items-center gap-1 font-mono text-[13px] text-blue-700 hover:underline">
                  Activation code: {d.activation_code} <Copy className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
          {d.status !== 'REVOKED' && (
            <Btn sm variant={confirmId === d.id ? 'danger' : 'default'} onClick={() => revoke(d.id)}>
              {confirmId === d.id ? 'Confirm revoke' : 'Revoke'}
            </Btn>
          )}
        </div>
      ))}
    </Drawer>
  );
};

export default DevicesDrawer;
