import React from 'react';

// Tells staff where the system will put a quotation raised on a service request (backend
// services/quoteRouting.js). Nothing to choose: it is decided from the request's bookings.
const QuoteRoutingNotice = ({ routing }) => {
  if (!routing || (routing.kind === 'REQUEST' && !routing.continued)) return null;
  const who = `${routing.booking_code || ''}${routing.patient_name ? ` (${routing.patient_name})` : ''}`;
  const text = {
    BOOKING: {
      title: `This quotation will be for the running booking ${who}`,
      body: 'Payments go to that booking. If it is for someone else or for separate care, stop and create a new service request instead.',
    },
    NEW_REQUEST: {
      title: `Care on ${who} has finished, so a new service request will be created`,
      body: 'The client and patient details are copied over. If this is for a different patient, stop and create a new service request instead.',
    },
    REQUEST: {
      title: 'This quotation will go on the follow-up request already created for this client',
      body: 'The care on the original request has finished.',
    },
  }[routing.kind];
  return (
    <div className="space-y-1 rounded-lg border border-violet-200 bg-violet-50 px-4 py-3 text-xs text-violet-900">
      <p className="font-semibold">{text.title}</p>
      <p>{text.body}</p>
      <p>Nothing is charged until the client pays for this quotation or it becomes a booking.</p>
    </div>
  );
};

export default QuoteRoutingNotice;
