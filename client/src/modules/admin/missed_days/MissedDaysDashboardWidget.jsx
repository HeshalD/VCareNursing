// Admin dashboard line: how many past days still need a pay or invoice decision. Hidden when none.
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarX2 } from 'lucide-react';
import apiClient from '../../../api/api';
import { useAdminAuth } from '../../../context/AdminAuthContext';

export default function MissedDaysDashboardWidget() {
  const { hasPermission, permissionsLoaded } = useAdminAuth();
  const allowed = permissionsLoaded && hasPermission('VIEW_BOOKINGS');
  const [s, setS] = useState(null);
  useEffect(() => {
    if (allowed) apiClient.getMissedDays({ summary: true }).then((r) => setS(r.data.summary)).catch(() => {});
  }, [allowed]);
  if (!allowed || !s?.days) return null;
  return (
    <Link to="/admin/missed-days" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-amber-200 bg-amber-50 px-5 py-3.5 text-sm text-amber-900 hover:border-amber-300">
      <CalendarX2 className="h-4 w-4" />
      <span className="font-semibold">{s.days} missed {s.days === 1 ? 'day' : 'days'}</span>
      <span>{s.pay} not paid · {s.invoice} not invoiced · {s.bookings} {s.bookings === 1 ? 'booking' : 'bookings'}</span>
      <span className="ml-auto font-semibold underline">Decide them</span>
    </Link>
  );
}
