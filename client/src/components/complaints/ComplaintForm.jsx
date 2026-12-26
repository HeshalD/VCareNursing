// Two-step complaint form, shared by the client portal (ClientNewComplaint) and the admin
// "Log complaint for client" modal (adminMode adds priority, received-via and office-staff fields).
//
// Props:
//   options      — link-options payload: { bookings, staff, invoices, quotes, rentals, products, internal_staff? }
//   onSubmit(fd) — receives a FormData ready for the API (fields + up to 5 `files`)
//   submitting, error
//   adminMode    — boolean
//   onCancel
//   initial      — optional prefill { booking_id, staff_profile_id, subject, description }
//                  (e.g. raising a complaint from a low-rated review)
import React, { useMemo, useState } from 'react';
import { ArrowLeft, Paperclip, X, Loader2, AlertCircle, Phone, ShieldAlert } from 'lucide-react';
import { COMPLAINT_CATEGORIES } from '../../constants/complaintCategories';
import { CONTACT_NUMBERS } from '../../constants/company';

const MAX_FILES = 5;
const MAX_BYTES = 10 * 1024 * 1024;
const money = (n) => (n == null ? '' : `Rs. ${Number(n).toLocaleString('en-LK')}`);
const d = (v) => (v ? new Date(v).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

const inputCls = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100';
const labelCls = 'block text-sm font-medium text-slate-700 mb-1.5';

function Field({ label, required, hint, children }) {
  return (
    <div>
      <label className={labelCls}>
        {label} {required && <span className="text-red-500">*</span>}
      </label>
      {children}
      {hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}
    </div>
  );
}

export function SafetyHotlines({ compact = false }) {
  return (
    <div className={`flex flex-wrap gap-x-4 gap-y-1 ${compact ? 'text-xs' : 'text-sm'}`}>
      {CONTACT_NUMBERS.map((n) => (
        <a key={n.href} href={n.href} onClick={(e) => e.stopPropagation()} className="inline-flex items-center gap-1 font-semibold text-red-700 hover:underline">
          <Phone className="w-3.5 h-3.5" /> {n.label}
        </a>
      ))}
    </div>
  );
}

function CategoryStep({ onPick }) {
  const entries = Object.entries(COMPLAINT_CATEGORIES).filter(([k]) => k !== 'SAFETY');
  return (
    <div>
      <p className="text-base font-semibold text-slate-900 mb-4">What is your complaint about?</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {entries.map(([code, c]) => {
          const Icon = c.icon;
          return (
            <button
              key={code}
              type="button"
              onClick={() => onPick(code)}
              className="flex items-start gap-3 rounded-xl border border-slate-200 bg-white p-4 text-left hover:border-blue-400 hover:bg-blue-50/40 transition"
            >
              <Icon className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
              <span className="text-sm font-medium text-slate-800">{c.label}</span>
            </button>
          );
        })}
      </div>

      <div
        role="button"
        tabIndex={0}
        onClick={() => onPick('SAFETY')}
        onKeyDown={(e) => { if (e.key === 'Enter') onPick('SAFETY'); }}
        className="mt-4 cursor-pointer rounded-xl border-2 border-red-300 bg-red-50 p-4 hover:border-red-500 transition"
      >
        <div className="flex items-start gap-3">
          <ShieldAlert className="w-6 h-6 text-red-600 shrink-0" />
          <div className="flex-1">
            <p className="font-semibold text-red-800">Abuse or safety incident</p>
            <p className="text-sm text-red-700 mt-0.5">
              Reports here go straight to senior management. If someone is in danger right now, call us:
            </p>
            <div className="mt-2"><SafetyHotlines /></div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function ComplaintForm({ options, onSubmit, submitting = false, error = '', adminMode = false, onCancel, initial = null }) {
  const [category, setCategory] = useState(null);
  const [f, setF] = useState({
    subcategory: '', booking_id: '', staff_profile_id: '', invoice: '', quote_id: '',
    product_id: '', rental_agreement_id: '', internal_staff_id: '',
    subject: '', description: '', preferred_contact: 'WHATSAPP', priority: '', received_via: 'PHONE',
    ...(initial || {}),
  });
  const [files, setFiles] = useState([]);
  const [localError, setLocalError] = useState('');
  const set = (k) => (e) => setF((p) => ({ ...p, [k]: e.target.value }));

  const cat = category ? COMPLAINT_CATEGORIES[category] : null;
  const links = cat?.links || {};
  const opts = options || {};

  // Staff picker: only staff who served the chosen booking (or all of this client's staff if none chosen).
  const staffChoices = useMemo(() => {
    const all = opts.staff || [];
    const list = f.booking_id ? all.filter((s) => s.booking_id === f.booking_id) : all;
    const seen = new Set();
    return list.filter((s) => (seen.has(s.staff_profile_id) ? false : seen.add(s.staff_profile_id)));
  }, [opts.staff, f.booking_id]);

  const pickFiles = (e) => {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    const tooBig = picked.find((x) => x.size > MAX_BYTES);
    if (tooBig) { setLocalError(`${tooBig.name} is larger than 10 MB.`); return; }
    const next = [...files, ...picked].slice(0, MAX_FILES);
    if (files.length + picked.length > MAX_FILES) setLocalError('You can attach up to 5 files.');
    else setLocalError('');
    setFiles(next);
  };

  const submit = (e) => {
    e.preventDefault();
    setLocalError('');
    const subs = Object.keys(cat.subcategories);
    if (subs.length && !f.subcategory) return setLocalError('Please choose what happened.');
    if (links.booking === 'required' && !f.booking_id) return setLocalError('Please choose the booking.');
    if (links.staff === 'required' && !f.staff_profile_id) return setLocalError('Please choose the staff member.');
    if (!f.subject.trim()) return setLocalError('Please add a short title.');
    if (!f.description.trim()) return setLocalError('Please describe what happened.');

    const fd = new FormData();
    fd.append('category', category);
    if (f.subcategory) fd.append('subcategory', f.subcategory);
    fd.append('subject', f.subject.trim());
    fd.append('description', f.description.trim());
    fd.append('preferred_contact', f.preferred_contact);
    if (f.booking_id) fd.append('booking_id', f.booking_id);
    if (f.staff_profile_id) fd.append('staff_profile_id', f.staff_profile_id);
    if (f.invoice) {
      const [kind, id] = f.invoice.split(':');
      fd.append('invoice_kind', kind);
      fd.append('invoice_ref_id', id);
    }
    if (f.quote_id) fd.append('quote_id', f.quote_id);
    if (f.product_id) fd.append('product_id', f.product_id);
    if (f.rental_agreement_id) fd.append('rental_agreement_id', f.rental_agreement_id);
    if (adminMode) {
      if (f.internal_staff_id) fd.append('internal_staff_id', f.internal_staff_id);
      if (f.priority) fd.append('priority', f.priority);
      fd.append('received_via', f.received_via);
    }
    files.forEach((file) => fd.append('files', file));
    onSubmit(fd);
  };

  if (!category) {
    return (
      <div>
        <CategoryStep onPick={(c) => { setCategory(c); setF((p) => ({ ...p, subcategory: '' })); }} />
        {onCancel && (
          <div className="mt-6 flex justify-end">
            <button type="button" onClick={onCancel} className="rounded-lg border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50">Cancel</button>
          </div>
        )}
      </div>
    );
  }

  const shownError = localError || error;
  const subEntries = Object.entries(cat.subcategories);

  return (
    <form onSubmit={submit} className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <button type="button" onClick={() => setCategory(null)} className="inline-flex items-center gap-1.5 text-sm text-blue-700 hover:underline">
          <ArrowLeft className="w-4 h-4" /> Change category
        </button>
        <span className={`text-sm font-semibold ${category === 'SAFETY' ? 'text-red-700' : 'text-slate-700'}`}>{cat.label}</span>
      </div>

      {category === 'SAFETY' && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3">
          <p className="text-sm text-red-800 font-medium">This report is marked urgent and goes to senior management immediately.</p>
          <p className="text-sm text-red-700 mt-1">If someone is in danger right now, please call:</p>
          <div className="mt-1.5"><SafetyHotlines /></div>
        </div>
      )}

      {subEntries.length > 0 && (
        <Field label="What happened?" required>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {subEntries.map(([code, label]) => (
              <label key={code} className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm cursor-pointer ${f.subcategory === code ? 'border-blue-500 bg-blue-50 text-blue-900' : 'border-slate-200 text-slate-700 hover:bg-slate-50'}`}>
                <input type="radio" name="subcategory" value={code} checked={f.subcategory === code} onChange={set('subcategory')} className="accent-blue-600" />
                {label}
              </label>
            ))}
          </div>
        </Field>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {links.booking && (
          <Field label="Which booking?" required={links.booking === 'required'}>
            <select className={inputCls} value={f.booking_id} onChange={(e) => setF((p) => ({ ...p, booking_id: e.target.value, staff_profile_id: '' }))}>
              <option value="">{links.booking === 'required' ? '— Choose a booking —' : '— Not about a specific booking —'}</option>
              {(opts.bookings || []).map((b) => (
                <option key={b.booking_id} value={b.booking_id}>
                  {b.booking_code} · {String(b.service_type || '').replace(/_/g, ' ').toLowerCase()}{b.patient_name ? ` · ${b.patient_name}` : ''}
                </option>
              ))}
            </select>
          </Field>
        )}
        {links.staff && (
          <Field label="Which staff member?" required={links.staff === 'required'} hint={f.booking_id ? 'Only staff who served this booking' : undefined}>
            <select className={inputCls} value={f.staff_profile_id} onChange={set('staff_profile_id')}>
              <option value="">— Choose —</option>
              {staffChoices.map((s) => (
                <option key={s.staff_profile_id} value={s.staff_profile_id}>
                  {s.full_name} ({d(s.from_date)} – {s.to_date ? d(s.to_date) : 'now'})
                </option>
              ))}
            </select>
          </Field>
        )}
        {links.invoice && (
          <Field label="Which invoice?">
            <select className={inputCls} value={f.invoice} onChange={set('invoice')}>
              <option value="">— Not about a specific invoice —</option>
              {(opts.invoices || []).map((i) => (
                <option key={`${i.kind}:${i.id}`} value={`${i.kind}:${i.id}`}>
                  {i.kind === 'DAILY' ? `${i.booking_code} · day ${d(i.service_date)}` : i.invoice_code} · {money(i.amount)}
                </option>
              ))}
            </select>
          </Field>
        )}
        {links.quote && (
          <Field label="Which quotation?">
            <select className={inputCls} value={f.quote_id} onChange={set('quote_id')}>
              <option value="">— Not about a quotation —</option>
              {(opts.quotes || []).map((q) => (
                <option key={q.quote_id} value={q.quote_id}>{q.estimate_number} · {money(q.total_amount)} · {d(q.created_at)}</option>
              ))}
            </select>
          </Field>
        )}
        {links.rental && (
          <Field label="Which rental?">
            <select className={inputCls} value={f.rental_agreement_id} onChange={set('rental_agreement_id')}>
              <option value="">— Not about a rental —</option>
              {(opts.rentals || []).map((r) => (
                <option key={r.rental_agreement_id} value={r.rental_agreement_id}>
                  {r.product_name}{r.unit_code ? ` (${r.unit_code})` : ''} · from {d(r.start_date)}
                </option>
              ))}
            </select>
          </Field>
        )}
        {links.product && (
          <Field label="Which product?">
            <select className={inputCls} value={f.product_id} onChange={set('product_id')}>
              <option value="">— Choose a product —</option>
              {(opts.products || []).map((p) => <option key={p.product_id} value={p.product_id}>{p.name}</option>)}
            </select>
          </Field>
        )}
        {adminMode && category === 'ADMIN_SERVICE' && (
          <Field label="Which office staff member?" hint="Only admins see this link">
            <select className={inputCls} value={f.internal_staff_id} onChange={set('internal_staff_id')}>
              <option value="">— Not about a specific person —</option>
              {(opts.internal_staff || []).map((s) => <option key={s.id} value={s.id}>{s.full_name} · {s.role}</option>)}
            </select>
          </Field>
        )}
      </div>

      <Field label="Short title" required>
        <input className={inputCls} maxLength={200} value={f.subject} onChange={set('subject')} placeholder="e.g. Caregiver arrived 2 hours late" />
      </Field>

      <Field label="Describe what happened" required hint="Include dates, times and anything that helps us look into it.">
        <textarea className={`${inputCls} min-h-[130px]`} maxLength={5000} value={f.description} onChange={set('description')} />
      </Field>

      <Field label="Photos or documents" hint="Up to 5 files, 10 MB each (images or PDF)">
        <div className="flex flex-wrap items-center gap-2">
          {files.map((file, i) => (
            <span key={`${file.name}-${i}`} className="inline-flex items-center gap-1.5 rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-700">
              <Paperclip className="w-3 h-3" /> {file.name}
              <button type="button" onClick={() => setFiles((x) => x.filter((_, j) => j !== i))} aria-label={`Remove ${file.name}`}>
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
          {files.length < MAX_FILES && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50">
              <Paperclip className="w-4 h-4" /> Add files
              <input type="file" multiple accept="image/*,application/pdf" className="hidden" onChange={pickFiles} />
            </label>
          )}
        </div>
      </Field>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Field label={adminMode ? 'Client prefers contact by' : 'How should we contact you?'}>
          <div className="flex gap-4 pt-1">
            {[['WHATSAPP', 'WhatsApp'], ['PHONE', 'Phone'], ['EMAIL', 'Email']].map(([v, l]) => (
              <label key={v} className="inline-flex items-center gap-1.5 text-sm text-slate-700">
                <input type="radio" name="preferred_contact" value={v} checked={f.preferred_contact === v} onChange={set('preferred_contact')} className="accent-blue-600" /> {l}
              </label>
            ))}
          </div>
        </Field>
        {adminMode && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Received via">
              <select className={inputCls} value={f.received_via} onChange={set('received_via')}>
                <option value="PHONE">Phone</option>
                <option value="WHATSAPP">WhatsApp</option>
                <option value="WALK_IN">Walk-in</option>
                <option value="EMAIL">Email</option>
              </select>
            </Field>
            <Field label="Priority">
              <select className={inputCls} value={category === 'SAFETY' ? 'URGENT' : f.priority} disabled={category === 'SAFETY'} onChange={set('priority')}>
                <option value="">Default</option>
                <option value="LOW">Low</option>
                <option value="NORMAL">Normal</option>
                <option value="HIGH">High</option>
                <option value="URGENT">Urgent</option>
              </select>
            </Field>
          </div>
        )}
      </div>

      {shownError && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <AlertCircle className="w-4 h-4 shrink-0" /> {shownError}
        </div>
      )}

      <div className="flex justify-end gap-3 pt-2">
        {onCancel && (
          <button type="button" onClick={onCancel} className="rounded-lg border border-slate-300 px-4 py-2 text-sm text-slate-700 hover:bg-slate-50">Cancel</button>
        )}
        <button
          type="submit"
          disabled={submitting}
          className={`inline-flex items-center gap-2 rounded-lg px-5 py-2 text-sm font-semibold text-white disabled:opacity-60 ${category === 'SAFETY' ? 'bg-red-600 hover:bg-red-700' : 'bg-blue-600 hover:bg-blue-700'}`}
        >
          {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
          {adminMode ? 'Log complaint' : 'Submit complaint'}
        </button>
      </div>
    </form>
  );
}
