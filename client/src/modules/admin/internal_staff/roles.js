// Must match the internal/office roles in user_role_enum (backend/migrate.js).
export const ROLE_OPTIONS = [
  { value: 'SUPER_ADMIN', label: 'Super Admin' },
  { value: 'COORDINATOR', label: 'Coordinator' },
  { value: 'ACCOUNTS', label: 'Accounts' },
  { value: 'SALES', label: 'Sales' },
  { value: 'STORE_MANAGER', label: 'Store Manager' },
  { value: 'RECRUITER', label: 'Recruiter' },
];

// A login is required unless the only role is Store Manager.
export const needsLogin = (roles) => roles.some((r) => r.role !== 'STORE_MANAGER');

export const rolesOf = (m) => (m.roles?.length ? m.roles : (m.role ? [{ role: m.role, custom_role_id: m.custom_role_id }] : []));
export const roleName = (r, customRoles = []) => (r.role === 'CUSTOM_ROLE'
  ? (r.custom_role_name || customRoles.find((c) => c.id === r.custom_role_id)?.name || 'Custom role')
  : ROLE_OPTIONS.find((o) => o.value === r.role)?.label || r.role);
export const isSales = (m) => rolesOf(m).some((r) => r.role === 'SALES');
export const isRecruiter = (m) => rolesOf(m).some((r) => r.role === 'RECRUITER');
export const STATUS_TONE = { Active: 'ok', Inactive: 'bad', 'On Leave': 'warn' };
