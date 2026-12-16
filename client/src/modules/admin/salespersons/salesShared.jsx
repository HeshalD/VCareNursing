import React, { useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

// ---------- formatting ----------
export const money = (v) => `LKR ${Math.round(Number(v) || 0).toLocaleString('en-US')}`;

// Credited date = calendar day in Sri Lanka of `assigned_at` (matches the backend filter).
const colomboDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit' });
export const dayOf = (value) => (value ? colomboDay.format(new Date(value)) : '');
export const todayISO = () => dayOf(new Date());

export const formatDay = (iso) =>
  iso ? new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—';
export const formatDate = (value) => formatDay(dayOf(value));

// ---------- UTC date maths ----------
const utc = (y, m, d) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10);
const parts = (iso) => iso.split('-').map(Number);
export const addDays = (iso, n) => { const [y, m, d] = parts(iso); return utc(y, m - 1, d + n); };
export const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
export const monthRange = (iso, offset = 0) => {
  const [y, m] = parts(iso);
  return [utc(y, m - 1 + offset, 1), utc(y, m + offset, 0)];
};

// ---------- period ----------
export const PRESETS = [
  ['week', 'This week'], ['this', 'This month'], ['prev', 'Previous month'], ['year', 'This year'], ['all', 'All time'], ['custom', 'Custom'],
];
const COMPARE_LABEL = { week: 'previous week', this: 'previous month', prev: 'the month before', year: 'last year', custom: 'the previous period' };
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

// The period lives in the URL query so it survives list -> detail -> back.
export function useSalesPeriod() {
  const [params, setParams] = useSearchParams();
  const from = ISO_RE.test(params.get('from') || '') ? params.get('from') : '';
  const to = ISO_RE.test(params.get('to') || '') ? params.get('to') : '';
  const preset = params.get('period');
  const per = from || to ? 'custom' : PRESETS.some(([k]) => k === preset) ? preset : 'this';
  const today = todayISO();

  const period = useMemo(() => {
    const year = Number(today.slice(0, 4));
    let range;
    let prevRange = null;
    if (per === 'week') {
      // Weeks start on Monday.
      const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
      range = [monday, today];
      prevRange = [addDays(monday, -7), addDays(monday, -1)];
    }
    else if (per === 'this') { range = [monthRange(today)[0], today]; prevRange = monthRange(today, -1); }
    else if (per === 'prev') { range = monthRange(today, -1); prevRange = monthRange(today, -2); }
    else if (per === 'year') { range = [`${year}-01-01`, `${year}-12-31`]; prevRange = [`${year - 1}-01-01`, `${year - 1}-12-31`]; }
    else if (per === 'all') { range = ['', '']; }
    else {
      range = [from, to];
      if (from && to && from <= to) {
        const len = daysBetween(from, to) + 1;
        prevRange = [addDays(from, -len), addDays(from, -1)];
      }
    }
    return { per, range, prevRange, compareLabel: COMPARE_LABEL[per] || '' };
  }, [per, from, to, today]);

  const setPreset = useCallback((key) => {
    if (key === 'custom') {
      const [a, b] = monthRange(today, -1);
      setParams({ from: a, to: b }, { replace: true });
    } else setParams({ period: key }, { replace: true });
  }, [setParams, today]);

  const setCustom = useCallback((a, b) => {
    const next = {};
    if (a) next.from = a;
    if (b) next.to = b;
    setParams(a || b ? next : { period: 'all' }, { replace: true });
  }, [setParams]);

  const search = params.toString() ? `?${params.toString()}` : '';
  return { ...period, setPreset, setCustom, search };
}

// ---------- stats: the single place totals are computed ----------
export const inRange = (day, [from, to]) => (!from || day >= from) && (!to || day <= to);
const sum = (rows) => rows.reduce((n, r) => n + (Number(r.credited_amount) || 0), 0);

// Bookings are credited the day the salesperson was set; registrations the day the reg fee was paid.
export const creditDay = (r) => (r.reg_fee_date !== undefined ? r.reg_fee_date || '' : dayOf(r.assigned_at));

// Only origin rows carry credit, and a registration only once its fee is paid.
export function periodStats(bookingRows, clientRows, range) {
  const pick = (rows) => rows.filter((r) => r.is_origin && creditDay(r) && inRange(creditDay(r), range));
  const bookings = pick(bookingRows);
  const registrations = pick(clientRows);
  const bookingAmount = sum(bookings);
  const registrationAmount = sum(registrations);
  return {
    bookings, registrations,
    bookingCount: bookings.length, registrationCount: registrations.length,
    bookingAmount, registrationAmount,
    total: bookingAmount + registrationAmount,
  };
}

export const share = (amount, total) => (total > 0 ? (amount / total) * 100 : 0);

// ---------- UI ----------
export const cardCls = 'bg-white border border-slate-200 rounded-xl';
export const headCls = 'text-xs font-bold uppercase tracking-wide text-slate-500';
export const focusCls = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600';
export const btnCls = `inline-flex items-center justify-center gap-1.5 h-9 px-3.5 rounded-lg border border-slate-300 bg-white text-sm font-semibold text-slate-700 hover:bg-slate-100 whitespace-nowrap ${focusCls}`;
export const ghostCls = `inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[13px] font-semibold text-blue-700 hover:bg-blue-50 ${focusCls}`;
export const linkCls = `text-left font-semibold text-slate-900 hover:text-blue-700 ${focusCls}`;

const TONES = {
  ok: 'bg-emerald-50 text-emerald-700',
  bad: 'bg-red-50 text-red-700',
  warn: 'bg-amber-50 text-amber-700',
  mute: 'bg-slate-100 text-slate-600',
  info: 'bg-blue-50 text-blue-700',
};
const STATUS_TONE = {
  ACTIVE: 'ok', PAID: 'ok', COMPLETED: 'info', SCHEDULED: 'warn', PENDING: 'warn',
  CANCELLED: 'bad', TERMINATED: 'bad', EXPIRED: 'bad', INACTIVE: 'bad',
};
export const titleCase = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase().replace(/_/g, ' ') : '—');

export const Pill = ({ tone = 'mute', children }) => (
  <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ${TONES[tone]}`}>{children}</span>
);
export const StatusPill = ({ status }) => (
  <Pill tone={STATUS_TONE[String(status || '').toUpperCase()] || 'mute'}>{titleCase(status)}</Pill>
);

export const Delta = ({ current, previous, label }) => {
  if (!(previous > 0)) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  return <Pill tone={pct >= 0 ? 'ok' : 'bad'}>{pct >= 0 ? '+' : ''}{pct}% vs {label}</Pill>;
};

export const ShareBar = ({ pct, title }) => (
  <div title={title} className="h-1.5 flex-1 min-w-[40px] rounded-full bg-slate-100 overflow-hidden">
    <div className="h-full bg-blue-600" style={{ width: `${pct}%` }} />
  </div>
);

export const Segmented = ({ options, value, onChange }) => (
  <div className="inline-flex flex-wrap gap-0.5 rounded-[10px] bg-slate-100 p-[3px] w-fit">
    {options.map(([key, label]) => (
      <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}
        className={`rounded-lg px-3.5 py-1.5 text-[13px] font-semibold ${focusCls} ${value === key ? 'bg-white text-blue-700 shadow-sm' : 'text-slate-600'}`}>
        {label}
      </button>
    ))}
  </div>
);

export const Stat = ({ label, children }) => (
  <div>
    <div className={headCls}>{label}</div>
    <div className="mt-1.5 flex items-center gap-2.5">{children}</div>
  </div>
);

export const PeriodBar = ({ period, note }) => {
  const { per, range: [from, to], setPreset, setCustom } = period;
  const label = per === 'all' ? 'All time' : `${formatDay(from)} – ${formatDay(to)}`;
  const inputCls = 'h-9 w-40 rounded-lg border border-slate-300 bg-white px-3 text-sm outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100';
  return (
    <div className={`${cardCls} px-5 py-3.5 flex flex-wrap items-center gap-x-5 gap-y-3`}>
      <div className="min-w-[150px]">
        <div className={headCls}>Period</div>
        <div className="mt-0.5 text-sm font-semibold text-slate-900">{label}</div>
      </div>
      <Segmented options={PRESETS} value={per} onChange={setPreset} />
      {per === 'custom' && (
        <div className="flex items-center gap-2">
          <input type="date" aria-label="From date" value={from} onChange={(e) => setCustom(e.target.value, to)} className={inputCls} />
          <span className="text-[13px] text-slate-500">to</span>
          <input type="date" aria-label="To date" value={to} onChange={(e) => setCustom(from, e.target.value)} className={inputCls} />
        </div>
      )}
      <p className="flex-1 basis-72 min-w-[240px] text-[13px] leading-snug text-slate-500">{note}</p>
    </div>
  );
};

export function useToast() {
  const [message, setMessage] = useState('');
  const timer = React.useRef();
  const show = useCallback((m) => {
    clearTimeout(timer.current);
    setMessage(m);
    timer.current = setTimeout(() => setMessage(''), 2600);
  }, []);
  React.useEffect(() => () => clearTimeout(timer.current), []);
  const node = message ? (
    <div role="status" className="fixed left-1/2 top-5 -translate-x-1/2 z-[80] rounded-[10px] bg-slate-900 px-4 py-2.5 text-sm text-slate-50 shadow-lg">{message}</div>
  ) : null;
  return [node, show];
}

export const FadeStyle = () => (
  <style>{`@keyframes salesFade{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}.sales-fade{animation:salesFade .18s ease-out}`}</style>
);
