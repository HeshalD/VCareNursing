import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { formatMobileNumber } from '../../../utils/phoneFormat';

export const CONTACT_LABEL = {
  CLIENT: 'Client',
  STAFF: 'Staff',
  INTERNAL_STAFF: 'Internal staff',
  APPLICANT: 'Applicant',
};

// Where an admin can open the person a conversation is linked to.
export const contactPath = (c) => {
  if (!c?.contact_id) return null;
  switch (c.contact_type) {
    case 'CLIENT': return `/admin/users/${c.contact_id}/detail`;
    case 'STAFF': return `/admin/staff/${c.contact_id}/v2`;
    case 'INTERNAL_STAFF': return `/admin/internal-staff/${c.contact_id}`;
    case 'APPLICANT': return `/admin/workers/${c.contact_id}`;
    default: return null;
  }
};

export const conversationTitle = (c) => c.display_name || c.wa_profile_name || formatMobileNumber(c.phone_e164);

export const initialsOf = (c) => {
  const name = c.display_name || c.wa_profile_name || '';
  const letters = name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('');
  return (letters || '#').toUpperCase();
};

const sameDay = (a, b) => a.toDateString() === b.toDateString();

// List rows: time today, "Yesterday", else the date.
export const listTime = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  if (sameDay(d, now)) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (sameDay(d, y)) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
};

export const clockTime = (iso) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');

export const dayLabel = (iso) => {
  const d = new Date(iso);
  const now = new Date();
  if (sameDay(d, now)) return 'Today';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (sameDay(d, y)) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
};

export const isSameDay = (a, b) => sameDay(new Date(a), new Date(b));

// "3h 12m" until the reply window closes.
export const windowRemaining = (expiresIso) => {
  const ms = new Date(expiresIso).getTime() - Date.now();
  if (ms <= 0) return null;
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
};

// ── Server clock ──
// The API sends `server_now` with each conversation. Keeping the offset means a wrong PC clock
// can't open or close the 24-hour window early.
let clockOffset = 0;
export const noteServerTime = (iso) => {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (Number.isFinite(t)) clockOffset = t - Date.now();
};
export const serverNow = () => Date.now() + clockOffset;

const WINDOW_MS = 24 * 60 * 60 * 1000;

// Reply window from the server's window_expires_at, falling back to last_inbound_at + 24h.
export const windowInfo = (c) => {
  const expires = c?.window_expires_at
    ? new Date(c.window_expires_at).getTime()
    : c?.last_inbound_at ? new Date(c.last_inbound_at).getTime() + WINDOW_MS : null;
  if (!expires) return { open: false, msLeft: 0, expiresAt: null, neverMessaged: !c?.last_inbound_at };
  const msLeft = expires - serverNow();
  return { open: msLeft > 0, msLeft: Math.max(msLeft, 0), expiresAt: new Date(expires), neverMessaged: false };
};

// "23h 48m" / "12m".
export const durationLabel = (ms) => {
  const mins = Math.max(Math.floor(ms / 60000), 0);
  const h = Math.floor(mins / 60);
  return h > 0 ? `${h}h ${String(mins % 60).padStart(2, '0')}m` : `${mins}m`;
};

// Pill tone + text for the thread header: >6h emerald, 1-6h amber, <1h red, closed grey.
export const windowPill = (c) => {
  const w = windowInfo(c);
  if (!w.open) return { tone: 'mute', dot: 'bg-slate-400', label: 'Window closed' };
  if (w.msLeft > 6 * 3600000) return { tone: 'ok', dot: 'bg-emerald-500', label: `Window open · ${durationLabel(w.msLeft)} left` };
  if (w.msLeft > 3600000) return { tone: 'warn', dot: 'bg-amber-500', label: `Closes in ${durationLabel(w.msLeft)}` };
  return { tone: 'bad', dot: 'bg-red-500', label: `Closes in ${durationLabel(w.msLeft)}` };
};

// Last message is theirs, still answerable, and not just a reaction.
export const needsReply = (c) => c.last_message_direction === 'IN' && c.last_message_type !== 'reaction' && windowInfo(c).open;

// Pill colour pairs shared by the inbox.
export const PILL = {
  ok: 'bg-emerald-50 text-emerald-700',
  bad: 'bg-red-50 text-red-700',
  warn: 'bg-amber-50 text-amber-700',
  mute: 'bg-slate-100 text-slate-600',
  info: 'bg-blue-50 text-blue-700',
  vio: 'bg-violet-50 text-violet-700',
};

export const CONTACT_PILL = { CLIENT: 'info', STAFF: 'vio', INTERNAL_STAFF: 'vio', APPLICANT: 'warn' };

// Stable avatar colour per contact (hash of the phone number).
const AVATAR_COLOURS = ['bg-blue-600', 'bg-violet-600', 'bg-cyan-600', 'bg-pink-600', 'bg-orange-600', 'bg-emerald-600', 'bg-indigo-600', 'bg-teal-600', 'bg-rose-600', 'bg-amber-600'];
export const avatarColour = (c) => {
  if (!(c?.display_name || c?.wa_profile_name)) return 'bg-slate-500';
  const key = String(c.phone_e164 || c.conversation_id || '');
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return AVATAR_COLOURS[h % AVATAR_COLOURS.length];
};

// Readable list preview: "[image]" -> "Photo", reactions spelled out, "You: " for our own messages.
export const previewText = (c) => {
  const raw = c.last_message_preview || '';
  let text = raw;
  if (c.last_message_type === 'reaction') text = `Reacted ${raw}`;
  else if (/^\[template: (.+)\]$/.test(raw)) text = `Template: ${raw.slice(11, -1)}`;
  else {
    const m = /^\[(\w+)\]$/.exec(raw);
    if (m) text = { image: 'Photo', sticker: 'Sticker', video: 'Video', audio: 'Voice message', document: 'Document', location: 'Location' }[m[1]] || 'Message';
  }
  if (!text) return '—';
  return c.last_message_direction === 'OUT' ? `You: ${text}` : text;
};

// Short form for greeting variables: "Mrs. Kamala Perera" -> "Mrs. Perera", "Dilani Rathnayake" -> "Dilani".
export const shortName = (name) => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  if (/^(mr|mrs|ms|miss|dr|rev)\.?$/i.test(parts[0]) && parts.length > 1) return `${parts[0]} ${parts[parts.length - 1]}`;
  return parts[0];
};

// Phone typed in the new-chat dialog -> E.164 (same rule as the server: no "+" means Sri Lanka).
export const normalisePhone = (raw) => {
  const p = parsePhoneNumberFromString(String(raw || '').trim(), 'LK');
  return p && p.isValid() ? p.number : null;
};

// "lat, lng" at the end of a stored location body -> Google Maps link.
export const mapsLink = (body) => {
  const m = /(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)\s*$/.exec(body || '');
  return m ? `https://www.google.com/maps?q=${m[1]},${m[2]}` : null;
};

export const fillTemplate = (text, params = []) =>
  String(text || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => (params[Number(n) - 1] ? params[Number(n) - 1] : m));

// What to show for a template message: the stored text (admin sends), else rebuilt from the
// approved template definition (automated sends), else just its name.
export const templateText = (msg, templates) => {
  if (msg.body) return msg.body;
  const def = templates?.find((t) => t.name === msg.template_name);
  if (def && Array.isArray(msg.template_params)) return fillTemplate(def.body.text, msg.template_params);
  if (def && msg.template_params === null) return def.body.text.replace(/\{\{\s*\d+\s*\}\}/g, '••••');
  return null;
};
