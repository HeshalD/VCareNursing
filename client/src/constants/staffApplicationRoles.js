// Service-team roles applicants can apply for. `value` is the user_role_enum
// value stored in the database; NURSE is displayed as "Professional Nurse".
export const APPLIED_ROLES = [
  { value: 'CARETAKER', label: 'Caretaker', description: 'Provides day-to-day personal care and support for elderly or ill patients.' },
  { value: 'NURSING_ASSISTANT', label: 'Nursing Assistant', description: 'Assists nurses with basic patient care under supervision.' },
  { value: 'NURSE', label: 'Professional Nurse', description: 'Registered nurse providing clinical care and medication management.' },
  { value: 'PHYSIOTHERAPIST', label: 'Physiotherapist', description: 'Delivers physical rehabilitation and mobility therapy.' },
  { value: 'NANNY', label: 'Nanny', description: 'Cares for and supervises children in the home.' },
  { value: 'COUNSELLOR', label: 'Counsellor', description: 'Offers emotional and psychological support to patients and families.' },
];

export const APPLIED_ROLE_LABELS = APPLIED_ROLES.reduce((acc, r) => ({ ...acc, [r.value]: r.label }), {});

// applied_roles is a Postgres enum array, which node-pg returns as the raw
// string "{A,B,C}". Accept that, a real array, or a single value.
export const parseAppliedRoles = (value) => {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((r) => String(r).replace(/[{}"]/g, '').trim()).filter(Boolean);
  return String(value).replace(/^\{|\}$/g, '').split(',').map((r) => r.replace(/"/g, '').trim()).filter(Boolean);
};

export const appliedRoleLabel = (role) => APPLIED_ROLE_LABELS[role] || String(role).replace(/_/g, ' ');
