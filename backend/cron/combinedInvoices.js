// cron/combinedInvoices.js
// Every 10 minutes: make any combined invoice that is missing or out of date (services/combinedInvoices.js).
const cron = require('node-cron');
const { sweepCombinedInvoices } = require('../services/combinedInvoices');

const startCombinedInvoices = () => {
  cron.schedule('5-59/10 * * * *', async () => {
    const r = await sweepCombinedInvoices();
    if (r.made || r.failed) console.log(`[CombinedInvoices] made ${r.made}, failed ${r.failed}`);
  });
};

module.exports = startCombinedInvoices;
