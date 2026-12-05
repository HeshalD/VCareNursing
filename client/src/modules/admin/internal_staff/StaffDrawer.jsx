// Add / edit staff drawer, plus the one-time credentials dialog.
import React, { useState } from 'react';
import { Check } from 'lucide-react';
import apiClient from '../../../api/api';
import DateInput from '../../../components/common/DateInput';
import PhoneInput, { isValidPhoneNumber } from '../../../components/common/PhoneInput';
import { generatePassword } from '../../../utils/internalSalary';
import { ROLE_OPTIONS, rolesOf, needsLogin } from './roles';
import { Btn, Chip, Segmented, Drawer, Dialog, Confirm, field, card } from './ui';

const Field = ({ id, label, error, children }) => (
  <div>
    <label htmlFor={id} className="mb-1 block text-xs font-semibold text-slate-600">{label}</label>
    {children}
    {error && <p className="mt-1 text-xs text-red-700">{error}</p>}
  </div>
);

const toForm = (m) => ({
  full_name: m?.full_name || '',
  roles: m ? rolesOf(m).map((r) => ({ role: r.role, custom_role_id: r.custom_role_id || null })) : [],
  email: m?.email || '',
  phone: m?.phone || '',
  base_salary: m?.base_salary != null ? String(m.base_salary) : '',
  joined_date: m?.joined_date ? m.joined_date.split('T')[0] : '',
  status: m?.status || 'Active',
  password: '',
  createLogin: false,
});

const CredentialsDialog = ({ creds, onDone, toast }) => (
  <Dialog
    title={creds.title}
    onClose={onDone}
    footer={(
      <>
        <Btn onClick={() => { navigator.clipboard.writeText(creds.password); toast('Password copied'); }}>Copy password</Btn>
        <Btn variant="primary" onClick={onDone}>Done</Btn>
      </>
    )}
  >
    <p className="text-[13px] text-slate-500">Share these login details with them. The password is only shown here.</p>
    <div className="mt-3.5 rounded-[10px] border border-slate-200 bg-slate-50 px-3.5 py-3 text-[13px]">
      <div className="text-slate-500">Login mobile</div>
      <div className="font-semibold tabular-nums">{creds.phone}</div>
      <div className="mt-2 text-slate-500">Password</div>
      <div className="font-mono text-base font-bold">{creds.password}</div>
    </div>
  </Dialog>
);

const StaffDrawer = ({ member, customRoles, onClose, onSaved, toast }) => {
  const isAdd = !member;
  const [initial] = useState(() => toForm(member));
  const [form, setForm] = useState(initial);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [creds, setCreds] = useState(null);
  const [resetting, setResetting] = useState(false);

  const set = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const login = needsLogin(form.roles);
  const hasLogin = !!member?.user_id;
  const creating = login && (isAdd || (!hasLogin && form.createLogin));

  const phoneBad = creating
    ? !form.phone || !isValidPhoneNumber(form.phone)
    : !!form.phone && form.phone !== initial.phone && !isValidPhoneNumber(form.phone);
  const errors = {
    full_name: !form.full_name.trim() && "Enter the staff member's name.",
    roles: !form.roles.length && 'Pick at least one role.',
    email: !/^\S+@\S+\.\S+$/.test(form.email.trim()) && 'Enter a valid email address.',
    phone: phoneBad && 'Enter a valid phone number.',
    password: creating && form.password.trim().length < 6 && 'At least 6 characters.',
  };
  const err = (k) => (tried ? errors[k] : false);

  const selected = (role, customId = null) => form.roles.some((r) => r.role === role && (r.custom_role_id || null) === customId);
  const toggleRole = (role, customId = null) => setForm((f) => {
    const same = (r) => r.role === role && (r.custom_role_id || null) === customId;
    const roles = f.roles.some(same) ? f.roles.filter((r) => !same(r)) : [...f.roles, { role, custom_role_id: customId }];
    return { ...f, roles, password: f.password || (needsLogin(roles) ? generatePassword() : '') };
  });

  const requestClose = () => {
    if (JSON.stringify(form) !== JSON.stringify(initial)) setDiscard(true);
    else onClose();
  };

  const save = async () => {
    setTried(true);
    if (Object.values(errors).some(Boolean)) return;
    setSaving(true);
    try {
      const payload = {
        full_name: form.full_name.trim(),
        roles: form.roles,
        email: form.email.trim(),
        phone: form.phone.trim() || null,
        base_salary: form.base_salary !== '' ? parseFloat(form.base_salary) : 0,
        joined_date: form.joined_date || null,
        status: form.status,
        ...(creating ? { password: form.password.trim() } : {}),
      };
      const res = isAdd ? await apiClient.createInternalStaff(payload) : await apiClient.updateInternalStaff(member.id, payload);
      onSaved(res.staff);
      toast(`${res.staff.full_name} ${isAdd ? 'added' : 'updated'}`);
      if (creating) setCreds({ title: `${res.staff.full_name} is ready`, phone: res.staff.phone, password: form.password.trim() });
      else onClose();
    } catch (e) {
      toast(e.message || 'Failed to save', 'error');
    } finally {
      setSaving(false);
    }
  };

  const resetPassword = async () => {
    const password = generatePassword();
    try {
      await apiClient.resetInternalStaffPassword(member.id, password);
      setCreds({ title: 'Password reset', phone: member.phone, password });
    } catch (e) {
      toast(e.message || 'Failed to reset password', 'error');
    }
    setResetting(false);
  };

  if (creds) return <CredentialsDialog creds={creds} onDone={onClose} toast={toast} />;

  return (
    <>
      <Drawer
        title={isAdd ? 'Add internal staff' : 'Edit staff member'}
        sub={isAdd ? 'Create a team member and login' : member.full_name}
        onClose={requestClose}
        footer={<><Btn onClick={requestClose}>Cancel</Btn><Btn variant="primary" busy={saving} onClick={save}>{isAdd ? 'Add staff' : 'Save changes'}</Btn></>}
      >
        {isAdd && login && (
          <div className="rounded-[10px] border border-blue-200 bg-blue-50 px-3 py-2.5 text-[13px] text-blue-800">
            A login account will be created. The phone number becomes the login mobile number.
          </div>
        )}
        <Field id="f-name" label="Full name *" error={err('full_name')}>
          <input id="f-name" className={field} placeholder="e.g. Jane Perera" value={form.full_name} onChange={(e) => set('full_name', e.target.value)} />
        </Field>
        <div>
          <span className="mb-1 block text-xs font-semibold text-slate-600">Roles *</span>
          <div className="flex flex-wrap gap-1.5">
            {ROLE_OPTIONS.map((r) => (
              <Chip key={r.value} on={selected(r.value)} onClick={() => toggleRole(r.value)}>
                {selected(r.value) && <Check className="mr-1 inline h-3.5 w-3.5" />}{r.label}
              </Chip>
            ))}
          </div>
          {customRoles.length > 0 && (
            <>
              <p className="mb-1 mt-2 text-xs text-slate-500">Custom roles</p>
              <div className="flex flex-wrap gap-1.5">
                {customRoles.map((r) => (
                  <Chip key={r.id} on={selected('CUSTOM_ROLE', r.id)} onClick={() => toggleRole('CUSTOM_ROLE', r.id)}>
                    {selected('CUSTOM_ROLE', r.id) && <Check className="mr-1 inline h-3.5 w-3.5" />}{r.name}
                  </Chip>
                ))}
              </div>
            </>
          )}
          {err('roles') && <p className="mt-1 text-xs text-red-700">{err('roles')}</p>}
        </div>
        <div>
          <span className="mb-1 block text-xs font-semibold text-slate-600">Status</span>
          <Segmented label="Status" options={['Active', 'Inactive', 'On Leave'].map((s) => ({ key: s, label: s }))} value={form.status} onChange={(v) => set('status', v)} />
        </div>
        <Field id="f-email" label="Email *" error={err('email')}>
          <input id="f-email" type="email" className={field} placeholder="name@vcare.lk" value={form.email} onChange={(e) => set('email', e.target.value)} />
        </Field>
        <Field label={`Phone${creating ? ' *' : ''}`} error={err('phone')}>
          <PhoneInput placeholder="07X XXX XXXX" value={form.phone} onChange={(e) => set('phone', e.target.value)} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Joined date">
            <DateInput className={field} value={form.joined_date} onChange={(e) => set('joined_date', e.target.value)} />
          </Field>
          <Field id="f-base" label="Base salary (LKR)">
            <input id="f-base" type="number" min="0" className={field} value={form.base_salary} onChange={(e) => set('base_salary', e.target.value)} onWheel={(e) => e.target.blur()} />
          </Field>
        </div>
        {!isAdd && login && !hasLogin && (
          <div className={`${card} p-3.5`}>
            <b className="text-sm">Login access</b>
            <p className="mb-2 text-[13px] text-slate-500">This person has a login role but no account yet.</p>
            <Chip on={form.createLogin} onClick={() => setForm((f) => ({ ...f, createLogin: !f.createLogin, password: f.password || generatePassword() }))}>
              {form.createLogin ? 'Create a login account on save' : 'Create a login account'}
            </Chip>
          </div>
        )}
        {hasLogin && (
          <div className={`${card} flex items-center justify-between gap-2.5 p-3.5`}>
            <div><b className="text-sm">Login access</b><p className="text-[13px] text-slate-500">Has a login account</p></div>
            <Btn sm onClick={() => setResetting(true)}>Reset password</Btn>
          </div>
        )}
        {creating && (
          <Field id="f-pw" label="Login password *" error={err('password')}>
            <div className="flex gap-1.5">
              <input id="f-pw" className={`${field} font-mono`} value={form.password} onChange={(e) => set('password', e.target.value)} />
              <Btn className="!h-10" onClick={() => set('password', generatePassword())}>New</Btn>
              <Btn className="!h-10" onClick={() => { navigator.clipboard.writeText(form.password); toast('Password copied'); }}>Copy</Btn>
            </div>
            <p className="mt-1 text-xs text-slate-500">Auto-generated. You will see it once more after saving.</p>
          </Field>
        )}
      </Drawer>
      {discard && (
        <Confirm title="Discard changes?" body="You have unsaved changes. If you close now they will be lost." okLabel="Discard" cancelLabel="Keep editing" variant="danger" onOk={onClose} onCancel={() => setDiscard(false)} />
      )}
      {resetting && (
        <Confirm title="Reset password?" body={`A new password is generated for ${member.full_name}. The old one stops working immediately.`} okLabel="Reset password" onOk={resetPassword} onCancel={() => setResetting(false)} />
      )}
    </>
  );
};

export default StaffDrawer;
