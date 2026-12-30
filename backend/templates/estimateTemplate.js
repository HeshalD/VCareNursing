const { logoCss, logoHtml } = require('./logoBlock');
const { paymentDetailsCss, paymentDetailsHtml } = require('./paymentDetails');
const { withHonorific } = require('../utils/clientName');

const REG_FEE_DESCRIPTION = 'Valid for 1 year from date of commencement';

module.exports = (data) => {
    // Generate current date
    const now = data.document_date ? new Date(data.document_date) : new Date();
    const formattedDate = now.toLocaleDateString('en-US', { 
        year: 'numeric', 
        month: 'short', 
        day: '2-digit' 
    });

    // Invoices are rendered with this template too; only estimates carry the bank accounts.
    const isEstimate = !data.document_label || data.document_label === 'Estimate';

    // Combined invoices say how much of them is paid.
    const payment = data.invoice_payment;
    const PAYMENT_LABEL = { PAID: ['Paid', '#2e7d32'], PARTIAL: ['Partially paid', '#b26a00'], PENDING: ['Unpaid', '#b71c1c'] };
    const lkr = (n) => `LKR${(Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    // Handle both old format (backwards compatibility) and new modular format
    // Filter out zero-amount items so they never appear in the PDF
    const lineItems = (data.line_items || []).filter(item => Math.abs(parseFloat(item.amount) || 0) > 0);
    let itemsHtml = '';
    let itemNumber = 1;

    // If no line_items, fall back to old format for backwards compatibility
    if (lineItems.length === 0) {
        itemsHtml = `
            <tr>
              <td>1</td>
              <td>
                Registration
                <div class="item-desc">${REG_FEE_DESCRIPTION}</div>
              </td>
              <td>1.00</td>
              <td>${parseFloat(data.registration_fee || 0).toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
              <td>${parseFloat(data.registration_fee || 0).toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
            </tr>
            <tr>
              <td>2</td>
              <td>
                ${data.service_type || 'Service'}
                <div class="item-desc">Daily rates</div>
              </td>
              <td>${data.qty_days || 1}.00<br><span style="font-size:10px;color:#888;">Days</span></td>
              <td>${parseFloat(data.daily_rate || 0).toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
              <td>${(parseFloat(data.daily_rate || 0) * parseFloat(data.qty_days || 1)).toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
            </tr>
            <tr>
              <td>3</td>
              <td>Transport</td>
              <td>1.00</td>
              <td>${parseFloat(data.transport_fee || 0).toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
              <td>${parseFloat(data.transport_fee || 0).toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
            </tr>
        `;
    } else {
        // Generate HTML for each line item
        itemsHtml = lineItems.map(item => {
            const quantity = parseFloat(item.quantity) || 1;
            const unitPrice = parseFloat(item.unit_price) || 0;
            const amount = parseFloat(item.amount) || 0;
            const isDiscount = item.item_type === 'DISCOUNT';
            const isRegFee = !isDiscount && (item.is_registration_fee === true || /registration/i.test(item.description || ''));

            return `
                <tr>
                  <td>${itemNumber++}</td>
                  <td>
                    ${item.description}
                    ${isDiscount ? '<div class="item-desc" style="color: #d32f2f;">Discount</div>' : ''}
                    ${isRegFee ? `<div class="item-desc">${REG_FEE_DESCRIPTION}</div>` : ''}
                  </td>
                  <td>${quantity.toFixed(2)}${isDiscount ? '' : '<br><span style="font-size:10px;color:#888;">Units</span>'}</td>
                  <td>${unitPrice.toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
                  <td style="${isDiscount ? 'color: #d32f2f;' : ''}">${isDiscount ? '-' : ''}${Math.abs(amount).toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
                </tr>
            `;
        }).join('');
    }

    // Calculate charges and discounts for summary
    let totalCharges = 0;
    let totalDiscounts = 0;
    
    if (lineItems.length > 0) {
        lineItems.forEach(item => {
            const amount = parseFloat(item.amount) || 0;
            if (item.item_type === 'DISCOUNT') {
                totalDiscounts += Math.abs(amount);
            } else {
                totalCharges += amount;
            }
        });
    } else {
        // Backwards compatibility calculation
        totalCharges = parseFloat(data.sub_total || 0);
    }

    return `
    <html>
      <head>
        <style>
          * { margin: 0; padding: 0; box-sizing: border-box; }
          body { font-family: 'Helvetica', Arial, sans-serif; padding: 40px; color: #333; font-size: 13px; }

          /* Header */
          .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 30px; }
          ${logoCss}
          .header-right { text-align: right; }
          .header-right h1 { font-size: 42px; font-weight: 300; color: #555; margin-bottom: 4px; }
          .header-right .est-number { font-size: 14px; color: #555; }

          /* Company address */
          .company-info { margin-bottom: 30px; font-size: 12px; line-height: 1.6; }
          .company-info strong { font-size: 13px; }

          /* Bill To + Estimate Date row */
          .bill-date-row { display: flex; justify-content: space-between; align-items: flex-end; margin-bottom: 20px; }
          .bill-to-label { font-size: 12px; color: #888; margin-bottom: 2px; }
          .bill-to-name { font-size: 14px; font-weight: bold; }
          .estimate-date { font-size: 12px; color: #555; }
          .estimate-date span { margin-left: 30px; }

          /* Table */
          table { width: 100%; border-collapse: collapse; margin: 0 0 20px 0; }
          thead tr { background: #4a90a4; color: white; }
          thead th { padding: 10px 12px; text-align: left; font-weight: normal; font-size: 12px; }
          thead th:last-child, thead th:nth-child(3), thead th:nth-child(4) { text-align: right; }
          tbody tr { border-bottom: 1px solid #e8e8e8; }
          tbody tr:nth-child(even) { background: #fafafa; }
          tbody td { padding: 12px 12px; vertical-align: top; font-size: 12px; }
          tbody td:nth-child(1) { color: #888; width: 30px; }
          tbody td:nth-child(3), tbody td:nth-child(4), tbody td:nth-child(5) { text-align: right; }
          .item-desc { font-size: 11px; color: #888; margin-top: 2px; }

          /* Totals */
          .totals-wrapper { display: flex; justify-content: flex-end; margin-bottom: 30px; }
          .totals-table { width: 260px; }
          .totals-table td { padding: 6px 12px; font-size: 13px; }
          .totals-table td:last-child { text-align: right; }
          .totals-table tr.total-row td { font-weight: bold; font-size: 14px; border-top: 2px solid #333; padding-top: 10px; }
          .discount-row td { color: #d32f2f; }

          /* Notes & Terms */
          .notes-section { margin-bottom: 20px; }
          .notes-section h4 { font-size: 12px; color: #888; font-weight: normal; margin-bottom: 6px; border-bottom: 1px solid #e8e8e8; padding-bottom: 4px; }
          .notes-section p { font-size: 12px; color: #555; line-height: 1.6; }

          ${isEstimate ? `/* Payment details */
          ${paymentDetailsCss}
          .pay-details { margin-bottom: 20px; }` : ''}

          /* Footer */
          .footer { margin-top: 60px; border-top: 1px solid #ddd; padding-top: 10px; font-size: 10px; color: #aaa; text-align: center; }
        </style>
      </head>
      <body>

        <!-- Header: Logo left, Estimate title right -->
        <div class="header">
          <div>
            ${logoHtml("VCare Logo")}
          </div>
          <div class="header-right">
            <h1>${data.document_label || 'Estimate'}</h1>
            <div class="est-number"># ${data.document_number || data.estimate_number}</div>
            ${payment ? `<div style="display:inline-block; margin-top:8px; padding:4px 12px; border:1.5px solid; border-radius:4px; font-size:13px; font-weight:bold; color:${PAYMENT_LABEL[payment.status][1]};">${PAYMENT_LABEL[payment.status][0]}</div>` : ''}
          </div>
        </div>

        <!-- Company Address -->
        <div class="company-info">
          <strong>Vcare Nursing</strong><br>
          No: 293/17B<br>
          Hospital Rd<br>
          Sri Jayewardenepura Sri Lanka<br>
          SriLanka
        </div>

        <!-- Bill To + Estimate Date inline -->
        <div class="bill-date-row">
          <div>
            <div class="bill-to-label">Bill To</div>
            <div class="bill-to-name">${withHonorific(data.client_honorific, data.payer_name)}</div>
          </div>
          <div class="estimate-date">
            ${data.document_label || 'Estimate'} Date : <span>${formattedDate}</span>
          </div>
        </div>

        <!-- Items Table -->
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Item &amp; Description</th>
              <th>Qty</th>
              <th>Rate</th>
              <th>Amount</th>
            </tr>
          </thead>
          <tbody>
            ${itemsHtml}
          </tbody>
        </table>

        <!-- Totals -->
        <div class="totals-wrapper">
          <table class="totals-table">
            <tr>
              <td>Sub Total</td>
              <td>${parseFloat(data.sub_total || 0).toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
            </tr>
            ${totalDiscounts > 0 ? `
            <tr class="discount-row">
              <td>Discounts</td>
              <td>-${totalDiscounts.toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
            </tr>
            ` : ''}
            <tr class="total-row">
              <td>Total</td>
              <td>LKR${parseFloat(data.total_amount || 0).toLocaleString('en-US', {minimumFractionDigits: 2})}</td>
            </tr>
            ${payment ? `
            <tr>
              <td>Paid</td>
              <td>${lkr(payment.paid)}</td>
            </tr>
            <tr>
              <td><strong>Balance Due</strong></td>
              <td><strong>${lkr(payment.balance)}</strong></td>
            </tr>
            ` : ''}
          </table>
        </div>

        ${data.booking_note ? `
        <div class="notes-section">
          <h4>Booking ${data.booking_note.booking_code}</h4>
          <p>Care and shift charges on this ${isEstimate ? 'estimate' : 'invoice'} are an advance payment. Each day or shift is invoiced as it is served and paid from this advance.</p>
        </div>
        ` : ''}

        ${isEstimate ? paymentDetailsHtml : ''}

        <!-- Notes -->
        <div class="notes-section">
          <h4>Notes</h4>
          <p>Looking forward for your business.</p>
        </div>

        <!-- Terms & Conditions -->
        <div class="notes-section">
          <h4>${data.terms_url ? `<a href="${data.terms_url}" style="color: inherit; text-decoration: underline;">Terms &amp; Conditions</a>` : 'Terms &amp; Conditions'}</h4>
          <p>${data.terms_conditions || 'Please note: The initial estimated amount is non-refundable. Our work includes a Service Guarantee.'}</p>
        </div>

        <!-- Page footer -->
        <div class="footer">1</div>

      </body>
    </html>`;
};