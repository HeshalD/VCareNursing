import React, { useState, useEffect, useMemo } from 'react';
import { useParams, Link } from 'react-router-dom';
import { ArrowLeft, Loader2, Phone, Mail, MessageCircle } from 'lucide-react';
import AdminLayout from '../components/AdminLayout';
import apiClient from '../../../api/api';
import { formatMobileNumber } from '../../../utils/phoneFormat';
import {
  money, dayOf, todayISO, formatDay, formatDate, daysBetween, monthRange, inRange, periodStats, titleCase,
  useSalesPeriod, creditDay, PeriodBar, Segmented, Stat, Delta, Pill, StatusPill, FadeStyle,
  cardCls, headCls, btnCls, ghostCls, linkCls, focusCls,
} from './salesShared';

const PAGE = 5;
const gridCls = 'grid grid-cols-[minmax(150px,1fr)_minmax(180px,1.2fr)_120px_140px] gap-x-3 items-center px-5';
const codeCls = `font-mono text-[13px] font-semibold text-blue-700 hover:underline ${focusCls}`;

const bookingPath = (a) => `/admin/bookings/${a.booking_id}/detail`;
const clientPath = (id) => `/admin/users/${id}/detail`;
const codeOf = (a) => a.booking_code || a.booking_id?.slice(0, 8);

// An unexpired-looking status with a past expiry date is shown as expired.
const regStatus = (c) => {
  if (c.reg_fee_expires_at && dayOf(c.reg_fee_expires_at) < todayISO()) return 'EXPIRED';
  return String(c.reg_fee_status || 'PENDING').toUpperCase();
};

const SalespersonDetailPage = () => {
  const { id } = useParams();
  const period = useSalesPeriod();
  const { range, prevRange, compareLabel, search: periodSearch, setCustom } = period;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [salesperson, setSalesperson] = useState(null);
  const [bookingRows, setBookingRows] = useState([]);
  const [clientRows, setClientRows] = useState([]);
  const [tab, setTab] = useState('bookings');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    // All rows are fetched: the current lists, 6-month chart and comparison need them.
    Promise.all([apiClient.getSalespersonBookings(id), apiClient.getSalespersonClients(id)])
      .then(([b, c]) => {
        if (cancelled) return;
        setSalesperson(b.data?.salesperson || c.data?.salesperson || null);
        setBookingRows(b.data?.assignments || []);
        setClientRows(c.data?.assignments || []);
      })
      .catch((err) => { if (!cancelled) setError(err.message || 'Failed to load salesperson'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [id]);

  const stats = useMemo(() => periodStats(bookingRows, clientRows, range), [bookingRows, clientRows, range]);
  const previous = useMemo(
    () => (prevRange ? periodStats(bookingRows, clientRows, prevRange).total : null),
    [bookingRows, clientRows, prevRange]
  );
  const months = useMemo(() => {
    const today = todayISO();
    return [-5, -4, -3, -2, -1, 0].map((offset) => {
      const r = monthRange(today, offset);
      const label = new Date(`${r[0]}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
      return { label, from: r[0], to: r[1], value: periodStats(bookingRows, clientRows, r).total };
    });
  }, [bookingRows, clientRows]);

  const isBookings = tab === 'bookings';
  const phoneDigits = String(salesperson?.phone || '').replace(/\D/g, '').replace(/^0/, '94');
  const maxMonth = Math.max(1, ...months.map((m) => m.value));
  const average = (amount, count) => money(count ? amount / count : 0);

  return (
    <AdminLayout title="Salesperson Details" subtitle="Credited bookings, registrations and current assignments">
      <FadeStyle />
      <div className="sales-fade space-y-4">
        <Link to={`/admin/salespersons${periodSearch}`} className={ghostCls}>
          <ArrowLeft className="w-4 h-4" /> Salespersons
        </Link>

        {error && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

        {loading ? (
          <div className="flex h-64 items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-blue-600" /></div>
        ) : !salesperson ? (
          <div className={`${cardCls} p-6 text-sm text-slate-500`}>Salesperson not found.</div>
        ) : (
          <>
            <div className={`${cardCls} px-5 py-4 flex flex-wrap items-center gap-4`}>
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-blue-50 font-bold text-blue-700">
                {String(salesperson.full_name || '').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()}
              </div>
              <div className="flex-1 basis-64">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="text-xl font-semibold text-slate-900">{salesperson.full_name}</h2>
                  <StatusPill status={salesperson.status} />
                </div>
                <p className="mt-0.5 text-[13px] text-slate-500">
                  {[
                    salesperson.role,
                    salesperson.email,
                    salesperson.phone && formatMobileNumber(salesperson.phone),
                    salesperson.joined_date && `Joined ${formatDate(salesperson.joined_date)}`,
                  ].filter(Boolean).join(' · ')}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {salesperson.phone && (
                  <>
                    <a href={`tel:${salesperson.phone}`} className={btnCls}><Phone className="w-4 h-4" /> Call</a>
                    <a href={`https://wa.me/${phoneDigits}`} target="_blank" rel="noopener noreferrer" className={btnCls}>
                      <MessageCircle className="w-4 h-4" /> WhatsApp
                    </a>
                  </>
                )}
                {salesperson.email && <a href={`mailto:${salesperson.email}`} className={btnCls}><Mail className="w-4 h-4" /> Email</a>}
              </div>
            </div>

            <PeriodBar period={period} note="Credited totals, breakdowns and history follow this period. The currently assigned and managed lists always show today." />

            <div className={`${cardCls} px-6 py-4 flex flex-wrap items-end gap-x-12 gap-y-4`}>
              <Stat label="Total credited">
                <span className="text-[28px] leading-9 font-bold tabular-nums text-slate-900">{money(stats.total)}</span>
                <Delta current={stats.total} previous={previous} label={compareLabel} />
              </Stat>
              <Stat label="Bookings credited">
                <b className="text-xl tabular-nums">{stats.bookingCount}</b>
                <span className="text-[13px] text-slate-500 tabular-nums">· {money(stats.bookingAmount)}</span>
              </Stat>
              <Stat label="Registrations credited">
                <b className="text-xl tabular-nums">{stats.registrationCount}</b>
                <span className="text-[13px] text-slate-500 tabular-nums">· {money(stats.registrationAmount)}</span>
              </Stat>
              <Stat label="Average per booking">
                <b className="text-xl tabular-nums">{average(stats.bookingAmount, stats.bookingCount)}</b>
              </Stat>
              <Stat label="Average per registration">
                <b className="text-xl tabular-nums">{average(stats.registrationAmount, stats.registrationCount)}</b>
              </Stat>
            </div>

            <div className={`${cardCls} px-5 py-4`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className={headCls}>Credited per month · click a month to filter</div>
                <div className="text-[13px] text-slate-500">Bookings + registrations</div>
              </div>
              <div className="mt-2.5 flex h-24 items-end gap-3">
                {months.map((m) => {
                  const inside = (!range[0] || m.to >= range[0]) && (!range[1] || m.from <= range[1]);
                  return (
                    <button key={m.from} type="button" onClick={() => setCustom(m.from, m.to)}
                      aria-label={`Filter to ${m.label}: ${money(m.value)}`}
                      className={`flex h-full flex-1 flex-col items-center justify-end gap-1 ${focusCls}`}>
                      <span className="text-[11px] text-slate-500 tabular-nums">{m.value ? `${Math.round(m.value / 1000)}k` : '0'}</span>
                      <span className={`block w-full max-w-[56px] rounded-t ${inside ? 'bg-blue-600' : 'bg-slate-300'}`}
                        style={{ height: `${Math.max(3, (m.value / maxMonth) * 52)}px` }} />
                      <span className="text-xs font-semibold text-slate-600">{m.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <Segmented
              value={tab}
              onChange={setTab}
              options={[
                ['bookings', `Bookings · ${stats.bookingCount} · ${money(stats.bookingAmount)}`],
                ['registrations', `Registrations · ${stats.registrationCount} · ${money(stats.registrationAmount)}`],
              ]}
            />

            {/* keyed so chips, paging and toggles reset when the tab or period changes */}
            <TabPanel
              key={`${id}|${tab}|${range.join('|')}`}
              isBookings={isBookings}
              allRows={isBookings ? bookingRows : clientRows}
              credited={isBookings ? stats.bookings : stats.registrations}
              creditedTotal={isBookings ? stats.bookingAmount : stats.registrationAmount}
              range={range}
            />
          </>
        )}
      </div>
    </AdminLayout>
  );
};

const TabPanel = ({ isBookings, allRows, credited, creditedTotal, range }) => {
  const [filter, setFilter] = useState('ALL');
  const [order, setOrder] = useState('new');
  const [limit, setLimit] = useState(PAGE);
  const [showAll, setShowAll] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  const statusOf = (r) => (isBookings ? String(r.booking_status || '').toUpperCase() : regStatus(r));
  const chips = isBookings
    ? ['ALL', 'ACTIVE', 'COMPLETED', 'SCHEDULED', 'CANCELLED']
    : ['ALL', 'PAID', 'PENDING', 'EXPIRED'];
  const count = (k) => credited.filter((r) => k === 'ALL' || statusOf(r) === k).length;

  const rows = credited
    .filter((r) => filter === 'ALL' || statusOf(r) === filter)
    .sort((a, b) => (order === 'new'
      ? creditDay(b).localeCompare(creditDay(a))
      : Number(b.credited_amount) - Number(a.credited_amount)));

  const current = allRows.filter((r) => r.is_current);
  const shownCurrent = showAll ? current : current.slice(0, 3);
  // Registrations belong to the day the reg fee was paid, not the day the pointer was set (assigned_at),
  // so a registration paid before the selected period never shows up in it. Unpaid ones have no day.
  const historyDay = (r) => (isBookings ? dayOf(r.assigned_at) : r.reg_fee_date || '');
  const openRange = !range[0] && !range[1];
  const history = allRows
    .filter((r) => (openRange ? true : historyDay(r) && inRange(historyDay(r), range)))
    .sort((a, b) => (isBookings
      ? new Date(b.assigned_at) - new Date(a.assigned_at)
      : (historyDay(b) || '').localeCompare(historyDay(a) || '') || new Date(b.assigned_at) - new Date(a.assigned_at)));

  const expiringIn = (c) => {
    if (!c.reg_fee_expires_at) return null;
    const days = daysBetween(todayISO(), dayOf(c.reg_fee_expires_at));
    return days >= 0 && days <= 30 ? days : null;
  };

  return (
    <div className="space-y-4">
      <div className={`${cardCls} overflow-hidden`}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-5 py-3 text-sm">
          <div>
            <b>{isBookings ? 'Currently assigned' : 'Currently managed clients'}</b>{' '}
            <span className="text-[13px] text-slate-500">
              · {current.length} {isBookings ? 'bookings' : 'clients'} · today, not filtered by period
            </span>
          </div>
          {current.length > 3 && (
            <button type="button" className={ghostCls} onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show fewer' : `Show all ${current.length}`}
            </button>
          )}
        </div>
        {shownCurrent.map((r) => {
          const soon = isBookings ? null : expiringIn(r);
          return (
            <div key={r.id} className="flex flex-wrap items-center gap-3 border-b border-slate-100 px-5 py-2.5 text-sm last:border-0">
              {isBookings
                ? <Link to={bookingPath(r)} className={codeCls}>{codeOf(r)}</Link>
                : <Link to={clientPath(r.client_id)} className={linkCls}>{r.client_name || '—'}</Link>}
              <StatusPill status={statusOf(r)} />
              {soon !== null && <Pill tone="warn">Expires in {soon} day{soon === 1 ? '' : 's'}</Pill>}
              {!r.is_origin && <Pill>Switched in</Pill>}
              <span className="text-[13px] text-slate-500">
                {isBookings
                  ? [r.client_name, r.patient_name].filter(Boolean).join(' · ')
                  : [formatMobileNumber(r.mobile_number), r.reg_fee_expires_at && `reg. expires ${formatDate(r.reg_fee_expires_at)}`].filter(Boolean).join(' · ')}
              </span>
            </div>
          );
        })}
        {current.length === 0 && <p className="px-5 py-4 text-[13px] text-slate-500">Nothing currently assigned.</p>}
      </div>

      <div className={`${cardCls} overflow-hidden`}>
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-5 py-3.5">
          <div className="text-sm font-semibold">
            {isBookings ? 'Sales breakdown by booking' : 'Registrations breakdown by client'}{' '}
            <span className="text-[13px] font-normal text-slate-500">· {credited.length} in this period</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {chips.map((k) => (
              <button key={k} type="button" aria-pressed={filter === k}
                onClick={() => { setFilter(k); setLimit(PAGE); }}
                className={`rounded-full border px-3 py-1.5 text-[13px] font-semibold ${focusCls} ${filter === k ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-100'}`}>
                {titleCase(k)} · {count(k)}
              </button>
            ))}
            <Segmented options={[['new', 'Newest'], ['high', 'Highest']]} value={order} onChange={setOrder} />
          </div>
        </div>
        <div className="overflow-x-auto">
          <div className="min-w-[720px]">
            <div className={`${gridCls} ${headCls} min-h-[40px] border-y border-slate-200 bg-slate-50`}>
              <div>{isBookings ? 'Booking' : 'Client'}</div>
              <div>{isBookings ? 'Client / care profile' : 'Reg. status'}</div>
              <div>{isBookings ? 'Credited on' : 'Reg fee date'}</div>
              <div className="text-right">{isBookings ? 'Paid to date' : 'Amount'}</div>
            </div>
            {rows.slice(0, limit).map((r) => {
              return (
                <div key={r.id} className={`${gridCls} min-h-[60px] border-b border-slate-100 py-2.5 text-sm hover:bg-slate-50`}>
                  {isBookings ? (
                    <>
                      <div>
                        <Link to={bookingPath(r)} className={codeCls}>{codeOf(r)}</Link>
                        <div className="mt-1"><StatusPill status={r.booking_status} /></div>
                      </div>
                      <div>
                        {r.client_id
                          ? <Link to={clientPath(r.client_id)} className={`text-slate-900 hover:text-blue-700 ${focusCls}`}>{r.client_name || '—'}</Link>
                          : <span>{r.client_name || '—'}</span>}
                        <div className="text-[13px] text-slate-500">{r.patient_name}</div>
                      </div>
                    </>
                  ) : (
                    <>
                      <div>
                        <Link to={clientPath(r.client_id)} className={linkCls}>{r.client_name || '—'}</Link>
                        <div className="text-[13px] text-slate-500">{formatMobileNumber(r.mobile_number) || '—'}</div>
                      </div>
                      <div><StatusPill status={statusOf(r)} /></div>
                    </>
                  )}
                  <div className="text-[13px] text-slate-500">{formatDay(creditDay(r))}</div>
                  <div className="text-right font-semibold tabular-nums text-slate-900">{money(r.credited_amount)}</div>
                </div>
              );
            })}
            {rows.length === 0 && (
              <p className="p-8 text-center text-[13px] text-slate-500">
                No credited {isBookings ? 'bookings' : 'registrations'} {filter === 'ALL' ? 'in this period' : 'with this status'}.
              </p>
            )}
            {rows.length > limit && (
              <div className="border-b border-slate-100 p-3 text-center">
                <button type="button" className={btnCls} onClick={() => setLimit(limit + PAGE)}>
                  Show {Math.min(PAGE, rows.length - limit)} more
                </button>
              </div>
            )}
            {/* always the whole period, whatever the status chip says */}
            <div className={`${gridCls} min-h-[46px] bg-slate-50 text-sm font-semibold`}>
              <div className="col-span-3 text-slate-600">Total in this period</div>
              <div className="text-right tabular-nums text-slate-900">{money(creditedTotal)}</div>
            </div>
          </div>
        </div>
      </div>

      <div className={`${cardCls} overflow-hidden`}>
        <button type="button" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}
          className={`flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left ${focusCls}`}>
          <span className="text-sm font-semibold">
            {isBookings ? 'Booking assignment history' : 'Client assignment history'}{' '}
            <span className="text-[13px] font-normal text-slate-500">· {history.length} records in this period</span>
          </span>
          <span className="text-[13px] font-semibold text-blue-700">{historyOpen ? 'Hide' : 'Show'}</span>
        </button>
        {historyOpen && (
          <div className="sales-fade">
            {history.map((a) => (
              <div key={a.id} className="flex items-center justify-between gap-3 border-t border-slate-100 px-5 py-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-semibold text-slate-900">{isBookings ? codeOf(a) : a.client_name || '—'}</span>
                    {a.action === 'CREDITED' ? <Pill tone="info">CREDITED</Pill> : <Pill>SWITCHED IN</Pill>}
                    {a.is_current ? <Pill tone="ok">Current</Pill> : <Pill>SWITCHED OUT</Pill>}
                  </div>
                  <div className="text-[13px] text-slate-500">
                    {historyDay(a) ? formatDay(historyDay(a)) : 'Fee not paid'}{a.switch_reason ? ` · ${a.switch_reason}` : ''}
                  </div>
                </div>
                <div className="shrink-0 text-sm font-semibold tabular-nums text-slate-900">
                  {a.is_origin ? money(a.credited_amount) : '—'}
                </div>
              </div>
            ))}
            {history.length === 0 && <p className="border-t border-slate-100 px-5 py-4 text-[13px] text-slate-500">No history in this period.</p>}
          </div>
        )}
      </div>
    </div>
  );
};

export default SalespersonDetailPage;
