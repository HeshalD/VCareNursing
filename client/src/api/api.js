const API_BASE_URL = import.meta.env.VITE_API_URL;



class ApiClient {

  constructor(baseURL = API_BASE_URL) {

    this.baseURL = baseURL;

    this.token = localStorage.getItem('token');

  }



  setToken(token) {

    this.token = token;

    if (token) {

      localStorage.setItem('token', token);

    } else {

      localStorage.removeItem('token');

    }

  }



  async request(endpoint, options = {}) {

    const url = `${this.baseURL}${endpoint}`;

    const config = {

      headers: {

        ...(this.token && { Authorization: `Bearer ${this.token}` }),

        ...options.headers,

      },

      ...options,

    };



    // Only set Content-Type to application/json if body is not FormData

    if (options.body && !(options.body instanceof FormData)) {

      config.headers['Content-Type'] = 'application/json';

    }

    // Set while the frontdesk Cash Register screen is open: tells the payment endpoints
    // that this payment is being taken at the desk, so it lands in that day's till.
    if (this.registerSessionId) {

      config.headers['X-Register-Session'] = this.registerSessionId;

    }

    // Set while an admin is acting on a complaint (opened a page with ?complaint=<id>):
    // successful corrective actions (swap, revoke, correct amount, ...) get linked to it.
    if (this.complaintContextId && options.method && options.method !== 'GET') {

      config.headers['X-Complaint-Id'] = this.complaintContextId;

    }



    try {

      const response = await fetch(url, config);

      const data = await response.json();



      if (!response.ok) {

        const error = new Error(data.message || 'API request failed');

        error.code = data.code;

        error.status = response.status;

        throw error;

      }



      return data;

    } catch (error) {

      console.error('API Error:', error);

      throw error;

    }

  }



  // Auth endpoints

  async registerClient(userData) {

    return this.request('/auth/register', {

      method: 'POST',

      body: JSON.stringify(userData),

    });

  }



  async login(credentials) {

    const data = await this.request('/auth/login', {

      method: 'POST',

      body: JSON.stringify({

        mobile_number: credentials.identifier,

        password: credentials.password,

        ...(credentials.device_id && { device_id: credentials.device_id })

      }),

    });

    

    if (data.token) {

      this.setToken(data.token);

      // Return both response data and user info for AuthContext

      return {

        ...data,

        user: {

          id: data.data?.user_id,

          role: data.data?.roles,

          mobile_number: data.data?.mobile_number,

          ...data.data?.roles

        }

      };

    }

    

    return data;

  }



  async resendOtp(mobileNumber) {

    return this.request('/auth/resend-otp', {

      method: 'POST',

      body: JSON.stringify({ mobile_number: mobileNumber }),

    });

  }



  async verifyOtp(mobileNumber, otp) {

    return this.request('/auth/verify-otp', {

      method: 'POST',

      body: JSON.stringify({ mobile_number: mobileNumber, otp_code: otp }),

    });

  }

  // Forgot password endpoints
  async requestForgotPasswordOtp(mobileNumber) {
    return this.request('/auth/forgot-password/request-otp', {
      method: 'POST',
      body: JSON.stringify({ mobile_number: mobileNumber }),
    });
  }

  async verifyForgotPasswordOtp(userId, otp) {
    return this.request('/auth/forgot-password/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ user_id: userId, otp_code: otp }),
    });
  }

  async resetPassword(userId, otp, newPassword, confirmPassword) {
    return this.request('/auth/forgot-password/reset', {
      method: 'POST',
      body: JSON.stringify({ 
        user_id: userId, 
        otp_code: otp, 
        new_password: newPassword, 
        confirm_password: confirmPassword 
      }),
    });
  }



  async getUnifiedOverview() {

    return this.request('/auth/unified-overview');

  }

  async getMyAccountInfo() {
    return this.request('/auth/me');
  }

  async createClientProfileForExistingUser(payload) {
    return this.request('/auth/create-client-profile', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }



  async getAllUsers() {

    return this.request('/auth/users');

  }



  // Client endpoints

  async updateMe(userData) {

    return this.request('/client/update-me', {

      method: 'PATCH',

      body: JSON.stringify(userData),

    });

  }



  async deleteMe() {

    return this.request('/client/delete-me', {

      method: 'DELETE',

    });

  }



  async getAllClients(filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/client?${queryParams}` : '/client';
    return this.request(url);
  }

  async deleteClientProfile(clientId) {
    return this.request(`/client/${clientId}`, {
      method: 'DELETE',
    });
  }

  async getClientDeleteImpact(clientId) {
    return this.request(`/client/${clientId}/delete-impact`);
  }

  async forceDeleteClientProfile(clientId, password) {
    return this.request(`/client/${clientId}/force`, {
      method: 'DELETE',
      body: JSON.stringify({ password }),
    });
  }

  async createClientProfile(data) {
    return this.request('/client/proxy-create', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }



  async getClientProfile(clientId) {

    return this.request(`/client/${clientId}`);

  }

  async getAdminClientDetail(clientId) {
    return this.request(`/client/${clientId}/detail`);
  }

  async updateClientBilling(clientId, { company_name, honorific, display_name_source }) {
    return this.request(`/client/${clientId}/billing`, {
      method: 'PATCH',
      body: JSON.stringify({ company_name, honorific, display_name_source }),
    });
  }

  async updateClientProfile(clientId, { full_name, honorific, mobile_number, email, primary_address, gender, secondary_phone_numbers, city_id }) {
    return this.request(`/client/${clientId}/profile`, {
      method: 'PATCH',
      body: JSON.stringify({ full_name, honorific, mobile_number, email, primary_address, gender, secondary_phone_numbers, city_id: city_id || undefined }),
    });
  }

  async adminUploadRegFeeReceipt(clientId, file) {
    const formData = new FormData();
    formData.append('receipt', file);
    return this.request(`/client/${clientId}/admin-upload-reg-fee-receipt`, {
      method: 'POST',
      body: formData,
    });
  }

  async sendRegFeeInvoice(clientId, { amount, bank_account_id, salesperson_id }) {
    return this.request(`/client/${clientId}/send-reg-fee-invoice`, {
      method: 'POST',
      body: JSON.stringify({ amount, bank_account_id, salesperson_id }),
    });
  }

  // extra: { payment_method, reference, pre_system, reason } — required by the server for PAID / WAIVED / PENDING.
  async updateRegFeeStatus(clientId, status, salespersonId = null, paymentDate = null, extra = {}) {
    return this.request(`/client/${clientId}/reg-fee-status`, {
      method: 'PATCH',
      body: JSON.stringify({ status, salesperson_id: salespersonId, payment_date: paymentDate, ...extra }),
    });
  }
  // invoice_id (optional) names the invoice being edited; the server only allows the current one.
  async updateRegFeeAmount(clientId, { amount, reason, invoice_id }) {
    return this.request(`/client/${clientId}/reg-fee-amount`, {
      method: 'PATCH',
      body: JSON.stringify({ amount, reason, invoice_id }),
    });
  }

  async verifyRegFeePayment(clientId, salespersonId = null, paymentDate = null) {
    return this.request(`/client/${clientId}/verify-reg-fee-payment`, {
      method: 'POST',
      body: JSON.stringify({ salesperson_id: salespersonId, payment_date: paymentDate }),
    });
  }

  async backdateRegFeePayment(clientId, { amount, payment_date, salesperson_id }) {
    return this.request(`/client/${clientId}/backdate-reg-fee-payment`, {
      method: 'POST',
      body: JSON.stringify({ amount, payment_date, salesperson_id }),
    });
  }

  async getReceiptUploadPortal(token) {
    return this.request(`/client-receipt-upload/${token}`);
  }

  async uploadPaymentReceipt(token, formData) {
    return this.request(`/client-receipt-upload/${token}`, {
      method: 'POST',
      body: formData,
    });
  }

  async getAdminClientBookings(clientId) {
    return this.request(`/client/${clientId}/bookings`);
  }

  async getAdminClientBookingsPaginated(clientId, { active_page = 1, recent_page = 1, page_size = 5, search = '' } = {}) {
    const params = new URLSearchParams({ active_page, recent_page, page_size });
    if (search) params.set('search', search);
    return this.request(`/client/${clientId}/bookings-paginated?${params.toString()}`);
  }

  async getClientProfileByUserId(userId) {
    try {
      return this.request(`/client/profile/user/${userId}`);
    } catch (error) {
      throw error;
    }
  }

  // Product endpoints

  async getAllProducts() {

    return this.request('/products');

  }



  async createProduct(productData, imageFile) {

    const formData = new FormData();

    

    // Append all product data fields

    Object.keys(productData).forEach(key => {

      formData.append(key, productData[key]);

    });

    

    // Append image file if provided

    if (imageFile) {

      formData.append('image', imageFile);

    }



    return this.request('/products', {

      method: 'POST',

      headers: {

        // Remove Content-Type to let browser set it with boundary for FormData

        ...(this.token && { Authorization: `Bearer ${this.token}` }),

      },

      body: formData,

    });

  }



  // Service Request endpoints

  async submitServiceRequest(requestData) {

    return this.request('/service-requests/submit-request', {

      method: 'POST',

      body: JSON.stringify(requestData),

    });

  }



  async getAllServiceRequests() {

    return this.request('/service-requests/all-leads');

  }



  async getNewLeads() {

    return this.request('/service-requests/new_leads');

  }



  async getServiceRequestWhatsappText(requestId) {
    return this.request(`/service-requests/${requestId}/whatsapp-text`);
  }

  async getServiceRequestById(requestId) {

    return this.request(`/service-requests/${requestId}`);

  }

  async getSentCandidates(requestId) {
    return this.request(`/service-requests/${requestId}/sent-candidates`);
  }

  async sendCandidateProfile(requestId, staffProfileId) {
    return this.request(`/service-requests/${requestId}/send-candidate`, {
      method: 'POST',
      body: JSON.stringify({ staff_profile_id: staffProfileId }),
    });
  }

  async updateServiceRequestStatus(requestId, status) {
    return this.request(`/service-requests/${requestId}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status })

    });

  }

  async getShiftSetup(requestId) {
    return this.request(`/service-requests/${requestId}/shift-setup`);
  }

  async updateServiceRequest(requestId, data) {
    return this.request(`/service-requests/${requestId}`, {
      method: 'PUT',
      body: JSON.stringify(data)
    });
  }

  async getServiceRequestQuotes(requestId) {
    return this.request(`/quotes/request/${requestId}`);
  }

  async listQuotations(params = {}) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null)).toString();
    return this.request(`/quotes/list${qs ? `?${qs}` : ''}`);
  }

  async getServiceRequestQuoteList(requestId) {
    return this.request(`/quotes/request/${requestId}/list`);
  }

  async getQuoteDetails(quoteId) {
    return this.request(`/quotes/${quoteId}/details`);
  }

  async getQuotePaymentProgress(quoteId) {
    return this.request(`/quotes/${quoteId}/payment-progress`);
  }

  async getCombinedInvoices(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/quotes/invoices/list?${qs}` : '/quotes/invoices/list');
  }

  async sendCombinedInvoice(quoteId) {
    return this.request(`/quotes/${quoteId}/send-invoice`, { method: 'POST' });
  }

  async getQuotePayments(quoteId) {
    return this.request(`/quotes/${quoteId}/payments`);
  }

  async getBookingAssignmentFormData(bookingId) {
    return this.request(`/assignments/${bookingId}/assignment-form`);
  }

  async assignStaffToBooking(bookingId, assignmentData) {
    return this.request(`/assignments/${bookingId}/assign-staff`, {
      method: 'POST',
      body: JSON.stringify(assignmentData),
    });
  }

  async getBookingAssignments(bookingId) {
    return this.request(`/assignments/${bookingId}/assignments`);
  }

  // ── Salesperson crediting ──
  // Public service request: a guest using a number that already belongs to a client proves ownership by OTP
  async sendServiceRequestOtp(mobileNumber) {
    return this.request('/service-requests/otp/send', {
      method: 'POST',
      body: JSON.stringify({ mobile_number: mobileNumber }),
    });
  }

  async verifyServiceRequestOtp(mobileNumber, otp) {
    return this.request('/service-requests/otp/verify', {
      method: 'POST',
      body: JSON.stringify({ mobile_number: mobileNumber, otp_code: otp }),
    });
  }

  // Priority Membership (public registration-fee request)
  async sendPriorityMembershipOtp(mobileNumber) {
    return this.request('/priority-membership/otp/send', {
      method: 'POST',
      body: JSON.stringify({ mobile_number: mobileNumber }),
    });
  }

  async verifyPriorityMembershipOtp(mobileNumber, otp) {
    return this.request('/priority-membership/otp/verify', {
      method: 'POST',
      body: JSON.stringify({ mobile_number: mobileNumber, otp_code: otp }),
    });
  }

  async registerPriorityMembershipGuest(payload) {
    return this.request('/priority-membership/register', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async registerPriorityMembership() {
    return this.request('/priority-membership/register/me', { method: 'POST' });
  }
  // ── Success stories ──
  async getPublicSuccessStories({ page = 1, limit = 9 } = {}) {
    return this.request(`/success-stories?page=${page}&limit=${limit}`);
  }
  async getFeaturedSuccessStories() {
    return this.request('/success-stories/featured');
  }
  async getPublicSuccessStory(slug) {
    return this.request(`/success-stories/${encodeURIComponent(slug)}`);
  }
  async getAdminSuccessStories() {
    return this.request('/success-stories/admin/list');
  }
  async getAdminSuccessStory(id) {
    return this.request(`/success-stories/admin/${id}`);
  }
  async createSuccessStory(payload) {
    return this.request('/success-stories', { method: 'POST', body: JSON.stringify(payload) });
  }
  async updateSuccessStory(id, payload) {
    return this.request(`/success-stories/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
  }
  async setSuccessStoryPublished(id, published) {
    return this.request(`/success-stories/${id}/publish`, { method: 'PATCH', body: JSON.stringify({ published }) });
  }
  async setSuccessStoryArchived(id, archived) {
    return this.request(`/success-stories/${id}/archive`, { method: 'PATCH', body: JSON.stringify({ archived }) });
  }
  async toggleSuccessStoryFeatured(id, featured) {
    return this.request(`/success-stories/${id}/feature`, { method: 'PATCH', body: JSON.stringify({ featured }) });
  }
  async setSuccessStoryFeatured(orderedIds) {
    return this.request('/success-stories/featured-order', { method: 'PUT', body: JSON.stringify({ ordered_ids: orderedIds }) });
  }
  async uploadSuccessStoryImage(file) {
    const formData = new FormData();
    formData.append('image', file);
    return this.request('/success-stories/upload-image', { method: 'POST', body: formData });
  }

  async getSalespersons(period) {
    const query = period ? `?${new URLSearchParams(period)}` : '';
    return this.request(`/salespersons${query}`);
  }

  async getBookingSalesperson(bookingId) {
    return this.request(`/salespersons/booking/${bookingId}`);
  }

  async getSalespersonBookings(salespersonId) {
    return this.request(`/salespersons/${salespersonId}/bookings`);
  }

  async creditBookingSalesperson(bookingId, salespersonId) {
    return this.request(`/salespersons/booking/${bookingId}/credit`, {
      method: 'POST',
      body: JSON.stringify({ salesperson_id: salespersonId }),
    });
  }

  async switchBookingSalesperson(bookingId, salespersonId, switchReason = null) {
    return this.request(`/salespersons/booking/${bookingId}/switch`, {
      method: 'PUT',
      body: JSON.stringify({ salesperson_id: salespersonId, switch_reason: switchReason }),
    });
  }

  // ── Salesperson crediting — client registrations (separate metric from bookings) ──
  async getClientSalesperson(clientId) {
    return this.request(`/salespersons/client/${clientId}`);
  }

  async getSalespersonClients(salespersonId) {
    return this.request(`/salespersons/${salespersonId}/clients`);
  }

  async creditClientSalesperson(clientId, salespersonId) {
    return this.request(`/salespersons/client/${clientId}/credit`, {
      method: 'POST',
      body: JSON.stringify({ salesperson_id: salespersonId }),
    });
  }

  async switchClientSalesperson(clientId, salespersonId, switchReason = null) {
    return this.request(`/salespersons/client/${clientId}/switch`, {
      method: 'PUT',
      body: JSON.stringify({ salesperson_id: salespersonId, switch_reason: switchReason }),
    });
  }

  // ── Recruiter crediting (staff hires — mirrors salesperson crediting above) ──
  async getRecruiters(params = {}) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
    return this.request(`/recruiters${qs ? `?${qs}` : ''}`);
  }

  async getRecruiterOptions() {
    return this.request('/recruiters/options');
  }

  async getRecruiterStaff(recruiterId) {
    return this.request(`/recruiters/${recruiterId}/staff`);
  }

  async getSheetRecruits(sheetId) {
    return this.request(`/internal-staff-salary/sheets/${sheetId}/recruits`);
  }

  async getStaffRecruiter(staffProfileId) {
    return this.request(`/recruiters/staff/${staffProfileId}`);
  }

  async creditStaffRecruiter(staffProfileId, recruiterId) {
    return this.request(`/recruiters/staff/${staffProfileId}/credit`, {
      method: 'POST',
      body: JSON.stringify({ recruiter_id: recruiterId }),
    });
  }

  async switchStaffRecruiter(staffProfileId, recruiterId, switchReason = null) {
    return this.request(`/recruiters/staff/${staffProfileId}/switch`, {
      method: 'PUT',
      body: JSON.stringify({ recruiter_id: recruiterId, switch_reason: switchReason }),
    });
  }

  // ── Client portal documents (quotations, receipts, invoices, statements, care team log) ──
  async getClientPortalList(kind) {
    return this.request(`/client-portal/${kind}`);
  }

  // Resolves a client-portal PDF endpoint to { blob, url, filename }. Endpoints
  // either stream the PDF directly (quotations, statements) or return a stored
  // pdf_url (receipts, invoices); for the latter we try to pull the file into a
  // blob so "download" saves it instead of navigating away.
  async fetchClientPortalPdf(path, fallbackName = 'document.pdf') {
    const response = await fetch(`${this.baseURL}/client-portal${path}`, {
      headers: { ...(this.token && { Authorization: `Bearer ${this.token}` }) },
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error(err.message || 'Could not load the document');
    }
    if ((response.headers.get('content-type') || '').includes('application/pdf')) {
      return { blob: await response.blob(), filename: fallbackName };
    }
    const data = await response.json();
    const filename = data.filename || fallbackName;
    try {
      const file = await fetch(data.pdf_url);
      if (file.ok) return { blob: await file.blob(), filename };
    } catch { /* CORS or network — fall back to the raw URL */ }
    return { url: data.pdf_url, filename };
  }

  // ── Bulk data migration (spreadsheet import) ──
  async downloadImportTemplate() {
    const url = `${this.baseURL}/bulk-import/template`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        ...(this.token && { Authorization: `Bearer ${this.token}` }),
      },
    });
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      throw new Error(errorData.message || 'Template download failed');
    }
    return await response.blob();
  }

  // Preview/commit start a background job on the server and return a job id
  // immediately; we poll for real per-row progress until it finishes.
  async pollImportJob(jobId, onProgress) {
    for (;;) {
      const res = await this.request(`/bulk-import/jobs/${jobId}`);
      const job = res.data;
      if (onProgress) onProgress(job.processed, job.total);
      if (job.status === 'done') return { data: job.result };
      if (job.status === 'error') throw new Error(job.message || 'Import job failed');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  async previewBulkImport(file, onProgress) {
    const formData = new FormData();
    formData.append('file', file);
    const started = await this.request('/bulk-import/preview', { method: 'POST', body: formData });
    return this.pollImportJob(started.data.job_id, onProgress);
  }

  async commitBulkImport(file, onProgress) {
    const formData = new FormData();
    formData.append('file', file);
    const started = await this.request('/bulk-import/commit', { method: 'POST', body: formData });
    return this.pollImportJob(started.data.job_id, onProgress);
  }

  async getImportBatches() {
    return this.request('/bulk-import/batches');
  }

  async getImportBatch(batchId) {
    return this.request(`/bulk-import/batches/${batchId}`);
  }

  async recordQuotePayment(quoteId, paymentData, paymentSlipFile = null) {
    if (paymentSlipFile) {
      const formData = new FormData();
      Object.entries(paymentData).forEach(([key, value]) => {
        if (value !== null && value !== undefined && value !== '') {
          formData.append(key, value);
        }
      });
      formData.append('payment_slip', paymentSlipFile);

      return this.request(`/quotes/${quoteId}/record-payment`, {
        method: 'POST',
        headers: {
          ...(this.token && { Authorization: `Bearer ${this.token}` }),
        },
        body: formData,
      });
    }

    return this.request(`/quotes/${quoteId}/record-payment`, {
      method: 'POST',
      body: JSON.stringify(paymentData),
    });
  }

  // amount_received: number, allocations: { reg_fee, service, products },
  // overflow (optional): { type: 'WALLET' } | { type: 'BOOKING_PAYOFF', booking_id }.
  // Backend expects allocations/overflow as JSON strings when sent via
  // multipart (paymentSlipFile present), and accepts them as plain objects otherwise.
  async recordAllocatedQuotePayment(quoteId, paymentData, paymentSlipFile = null) {
    if (paymentSlipFile) {
      const formData = new FormData();
      Object.entries(paymentData).forEach(([key, value]) => {
        if (value === null || value === undefined || value === '') return;
        formData.append(key, ['allocations', 'overflow', 'removed_line_item_ids'].includes(key) ? JSON.stringify(value) : value);
      });
      formData.append('payment_slip', paymentSlipFile);

      return this.request(`/quotes/${quoteId}/record-payment-allocated`, {
        method: 'POST',
        headers: {
          ...(this.token && { Authorization: `Bearer ${this.token}` }),
        },
        body: formData,
      });
    }

    return this.request(`/quotes/${quoteId}/record-payment-allocated`, {
      method: 'POST',
      body: JSON.stringify(paymentData),
    });
  }

  // Generates a standalone invoice for each given quote line item — shown as
  // an admin-triggered picker after recording a payment, independent of the
  // combined invoice (see quoteController.ensureCombinedInvoice).
  async createLineItemInvoices(quoteId, lineItemIds) {
    return this.request(`/quotes/${quoteId}/line-item-invoices`, {
      method: 'POST',
      body: JSON.stringify({ line_item_ids: lineItemIds }),
    });
  }

  async recordBookingPayment(bookingId, paymentData, paymentSlipFile = null) {
    if (paymentSlipFile) {
      const formData = new FormData();
      Object.entries(paymentData).forEach(([key, value]) => {
        if (value !== null && value !== undefined && value !== '') {
          formData.append(key, value);
        }
      });
      formData.append('payment_slip', paymentSlipFile);

      return this.request(`/bookings/${bookingId}/record-payment`, {
        method: 'POST',
        headers: {
          ...(this.token && { Authorization: `Bearer ${this.token}` }),
        },
        body: formData,
      });
    }

    return this.request(`/bookings/${bookingId}/record-payment`, {
      method: 'POST',
      body: JSON.stringify(paymentData),
    });
  }

  async walletPayoffBooking(bookingId, amount, notes = null) {
    return this.request(`/bookings/${bookingId}/wallet-payoff`, {
      method: 'POST',
      body: JSON.stringify({ amount, notes }),
    });
  }

  async verifyQuotePayment(paymentId, verification_notes) {
    return this.request(`/payments/${paymentId}/verify`, {
      method: 'POST',
      body: JSON.stringify({ verification_notes }),
    });
  }

  async rejectQuotePayment(paymentId, rejection_reason) {
    return this.request(`/payments/${paymentId}/reject`, {
      method: 'POST',
      body: JSON.stringify({ rejection_reason }),
    });
  }

  async convertToBooking(bookingData, paymentSlipFile) {
    const formData = new FormData();
    
    // Append all booking data fields
    Object.keys(bookingData).forEach(key => {
      formData.append(key, bookingData[key]);
    });
    
    // Append payment slip file if provided
    if (paymentSlipFile) {
      formData.append('payment_slip', paymentSlipFile);
    }

    return this.request('/bookings/convert', {
      method: 'POST',
      headers: {
        // Remove Content-Type to let browser set it with boundary for FormData
        ...(this.token && { Authorization: `Bearer ${this.token}` }),
      },
      body: formData,
    });
  }

  async checkQuoteBooking(quoteId) {
    return this.request(`/quotes/${quoteId}/check-booking`);
  }

  async updateQuoteStatus(quoteId, status) {
    return this.request(`/quotes/${quoteId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  }

  async createQuotation(quoteData) {
    return this.request('/quotes/create', {

      method: 'POST',

      body: JSON.stringify(quoteData),

    });

  }

  async sendQuotePDF(quoteId, productQuoteId = null) {

    const res = await this.request(`/quotes/send-pdf/${quoteId}`, {

      method: 'POST',
      body: JSON.stringify(productQuoteId ? { product_quote_id: productQuoteId } : {}),

    });

    // The quotation went out, but it has no registration fee line and the client's fee isn't
    // in order — tell staff once, in one place, for every screen that sends quotations.
    if (res?.registration_warning?.message) {
      try { window.alert(`Quotation sent.

Registration fee: ${res.registration_warning.message}
Add the registration fee to the quotation, or settle it from the client page.`); } catch { /* non-browser */ }
    }
    return res;

  }



  // Staff endpoints

  async checkMobileAvailability(mobile) {
    return this.request(`/staff/check-mobile/${encodeURIComponent(mobile)}`);
  }

  async checkStaffCode(code) {
    return this.request(`/staff/check-staff-code/${encodeURIComponent(code)}`);
  }

  async checkStaffMobile(mobile) {
    return this.request(`/staff/check-staff-mobile/${encodeURIComponent(mobile)}`);
  }

  async submitApplication(applicationData, documentFiles, profilePictureFile, nicFrontFile, nicBackFile) {

    const formData = new FormData();

    

    // Append all application data fields

    Object.keys(applicationData).forEach(key => {

      if ((key === 'applied_roles' || key === 'languages' || key === 'secondary_phone_numbers') && Array.isArray(applicationData[key])) {

        formData.append(key, JSON.stringify(applicationData[key]));

      } else {

        formData.append(key, applicationData[key]);

      }

    });

    

    // Append document files if provided

    if (documentFiles && documentFiles.length > 0) {

      documentFiles.forEach(file => {

        formData.append('documents', file);

      });

    }

    // Append profile picture if provided

    if (profilePictureFile) {

      formData.append('profile_picture', profilePictureFile);

    }

    if (nicFrontFile) {

      formData.append('nic_front', nicFrontFile);

    }

    if (nicBackFile) {

      formData.append('nic_back', nicBackFile);

    }



    return this.request('/staff/apply', {

      method: 'POST',

      headers: {

        // Remove Content-Type to let browser set it with boundary for FormData

        ...(this.token && { Authorization: `Bearer ${this.token}` }),

      },

      body: formData,

    });

  }



  async verifyStaffApplicationOtp(applicationId, otpCode) {
    return this.request('/staff/verify-otp', {
      method: 'POST',
      body: JSON.stringify({ application_id: applicationId, otp_code: otpCode }),
    });
  }

  async resendStaffApplicationOtp(applicationId) {
    return this.request('/staff/resend-otp', {
      method: 'POST',
      body: JSON.stringify({ application_id: applicationId }),
    });
  }

  async getApplications() {

    return this.request('/staff/applications');

  }



  async getApplication(applicationId) {
    return this.request(`/staff/applications/${applicationId}`);
  }

  async updateApplicationDetails(applicationId, data, profilePictureFile = null) {
    const formData = new FormData();
    Object.keys(data).forEach(key => {
      if ((key === 'applied_roles' || key === 'languages' || key === 'secondary_phone_numbers') && Array.isArray(data[key])) {
        formData.append(key, JSON.stringify(data[key]));
      } else {
        formData.append(key, data[key] ?? '');
      }
    });
    if (profilePictureFile) {
      formData.append('profile_picture', profilePictureFile);
    }

    return this.request(`/staff/applications/${applicationId}`, {
      method: 'PUT',
      headers: {
        // Let the browser set Content-Type with the multipart boundary
        ...(this.token && { Authorization: `Bearer ${this.token}` }),
      },
      body: formData,
    });
  }

  // Master list of Sri Lankan cities (public - the registration form needs it)
  async getSriLankaCities() {
    return this.request('/locations/cities');
  }

  async getNextStaffCode(start) {
    return this.request(`/staff/next-staff-code${start ? `?start=${start}` : ''}`);
  }

  async sendDocumentRequest(applicationId) {
    return this.request(`/staff/applications/${applicationId}/send-document-request`, {
      method: 'POST',
    });
  }

  // ── Multi-page compliance documents (Grama Niladhari / Police report) ──
  // scope: { mode: 'applicant', applicationId } | { mode: 'staff', token }
  //      | { mode: 'admin', ownerKind: 'application' | 'staff', ownerId }
  // docType: 'GRAMA_NILADHARI' | 'POLICE_REPORT'
  complianceBasePath(scope) {
    if (scope.mode === 'applicant') return `/staff/application-docs/${encodeURIComponent(scope.applicationId)}`;
    if (scope.mode === 'staff') return `/staff/doc-upload/${encodeURIComponent(scope.token)}`;
    return `/staff/compliance/${scope.ownerKind}/${encodeURIComponent(scope.ownerId)}`;
  }

  async getComplianceDocs(scope) {
    return this.request(this.complianceBasePath(scope));
  }

  async addCompliancePages(scope, docType, files) {
    const formData = new FormData();
    for (const file of files) formData.append('files', file);
    return this.request(`${this.complianceBasePath(scope)}/${docType}/pages`, { method: 'POST', body: formData });
  }

  async deleteCompliancePage(scope, pageId) {
    return this.request(`${this.complianceBasePath(scope)}/pages/${pageId}`, { method: 'DELETE' });
  }

  async reorderCompliancePages(scope, docType, pageIds) {
    return this.request(`${this.complianceBasePath(scope)}/${docType}/order`, {
      method: 'PUT',
      body: JSON.stringify({ page_ids: pageIds }),
    });
  }

  async verifyComplianceDoc(scope, docType) {
    return this.request(`${this.complianceBasePath(scope)}/${docType}/verify`, { method: 'POST' });
  }

  async rejectComplianceDoc(scope, docType, reason) {
    return this.request(`${this.complianceBasePath(scope)}/${docType}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  // Bank details on the document upload page (same scope object as the compliance calls).
  async saveOnboardingBank(scope, details) {
    return this.request(`${this.complianceBasePath(scope)}/bank`, {
      method: 'PUT',
      body: JSON.stringify(details),
    });
  }

  async verifyOnboardingBank(scope, staffBankAccountId = null) {
    return this.request(`${this.complianceBasePath(scope)}/bank/verify`, {
      method: 'POST',
      body: JSON.stringify(staffBankAccountId ? { staff_bank_account_id: staffBankAccountId } : {}),
    });
  }

  async sendApplicationAgreement(applicationId, language) {
    return this.request(`/staff/applications/${applicationId}/send-agreement`, {
      method: 'POST',
      body: JSON.stringify({ language }),
    });
  }

  async sendStaffAgreement(staffProfileId, language) {
    return this.request(`/staff/${staffProfileId}/send-agreement`, {
      method: 'POST',
      body: JSON.stringify({ language }),
    });
  }

  async sendStaffDocumentRequest(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/send-document-request`, {
      method: 'POST',
    });
  }

  async acceptApplication(applicationId, extras = {}) {

    return this.request('/staff/accept', {

      method: 'POST',

      body: JSON.stringify({ application_id: applicationId, ...extras }),

    });

  }



  async rejectApplication(applicationId, reason) {

    return this.request('/staff/reject', {

      method: 'POST',

      body: JSON.stringify({ application_id: applicationId, reason }),

    });

  }



  async getAvailableStaffByRole(role) {

    const queryParams = role ? `?role=${encodeURIComponent(role)}` : '';

    return this.request(`/staff/available${queryParams}`);

  }


  async staffLogin(credentials) {
    const data = await this.request('/staff/login', {
      method: 'POST',
      body: JSON.stringify({
        email: credentials.identifier,
        password: credentials.password
      }),
    });
    
    if (data.token) {
      this.setToken(data.token);
      // Return both response data and user info for AuthContext
      return {
        ...data,
        user: {
          id: data.data?.user_id,
          staff_id: data.data?.staff_info?.staff_id,
          role: data.data?.staff_info,
          email: data.data?.email,
          requires_password_change: data.requires_password_change,
          ...data.data?.staff_info
        }
      };
    }
    
    return data;
  }

  async changeStaffPassword(passwordData) {
    const data = await this.request('/staff/change-password', {
      method: 'POST',
      body: JSON.stringify({
        current_password: passwordData.current_password,
        new_password: passwordData.new_password
      }),
    });
    
    if (data.token) {
      this.setToken(data.token);
    }
    
    return data;
  }

  async getStaffByID(staffId) {
    return this.request(`/staff/${staffId}`);
  }

  async getStaffByUserID(userId) {
    return this.request(`/staff/user/${userId}`);
  }

  async getAllStaff(filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff?${queryParams}` : '/staff';
    return this.request(url);
  }

  async updateStaffToUnavailable(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/unavailable`, {
      method: 'PUT'
    });
  }

  async updateStaffStatus(staffProfileId, status) {
    return this.request(`/staff/${staffProfileId}/status`, {
      method: 'PUT',
      body: JSON.stringify({ current_status: status })
    });
  }

  async updateStaffExperienceLevel(staffProfileId, experienceLevel) {
    return this.request(`/staff/${staffProfileId}/experience-level`, {
      method: 'PATCH',
      body: JSON.stringify({ experience_level: experienceLevel })
    });
  }

  async updateStaffDualBooking(staffProfileId, canDualBook) {
    return this.request(`/staff/${staffProfileId}/dual-booking`, {
      method: 'PATCH',
      body: JSON.stringify({ can_dual_book: canDualBook })
    });
  }

  async getStaffByRole(role, filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff/role/${role}?${queryParams}` : `/staff/role/${role}`;
    return this.request(url);
  }

  async getStaffByGender(gender, filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff/gender/${gender}?${queryParams}` : `/staff/gender/${gender}`;
    return this.request(url);
  }

  async getStaffWillingToLiveIn(filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff/willing-to-live-in?${queryParams}` : '/staff/willing-to-live-in';
    return this.request(url);
  }

  async getAdminStaffDetail(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/admin-detail`);
  }

  async getStaffCurrentBooking(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/current-booking`);
  }

  async getStaffBookingHistory(staffProfileId, filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff/${staffProfileId}/booking-history?${queryParams}` : `/staff/${staffProfileId}/booking-history`;
    return this.request(url);
  }

  async getStaffFutureBookings(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/future-bookings`);
  }

  async getStaffSchedules(staffProfileIds) {
    const ids = [...new Set((staffProfileIds || []).filter(Boolean))];
    if (ids.length === 0) return { status: 'success', data: {} };
    return this.request('/staff/schedules', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  }

  async getStaffAttendanceCalendar(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/attendance-calendar`);
  }

  async getStaffEarningsSummary(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/earnings-summary`);
  }

  async getStaffEarningsTransactions(staffProfileId, filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff/${staffProfileId}/earnings-transactions?${queryParams}` : `/staff/${staffProfileId}/earnings-transactions`;
    return this.request(url);
  }

  // selection is { dates: ['YYYY-MM-DD', ...] } or { from, to }
  async getStaffPaidSalaryDays(staffProfileId, { dates, from, to }) {
    const qs = dates?.length ? `dates=${dates.join(',')}` : `from=${from}&to=${to}`;
    return this.request(`/staff/${staffProfileId}/salary-days?${qs}`);
  }

  async correctStaffSalaryDays(staffProfileId, { items, reason }) {
    return this.request(`/staff/${staffProfileId}/salary-days/correct`, {
      method: 'POST',
      body: JSON.stringify({ items, reason }),
    });
  }

  async revokeStaffSalaryRange(staffProfileId, { dates, from, to, reason, password, attendance_ids }) {
    return this.request(`/staff/${staffProfileId}/salary-days/revoke`, {
      method: 'POST',
      body: JSON.stringify({ dates, from, to, reason, password, attendance_ids }),
    });
  }

  async getStaffPayoutsSummary(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/payouts/summary`);
  }

  async getStaffPayouts(staffProfileId, filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff/${staffProfileId}/payouts?${queryParams}` : `/staff/${staffProfileId}/payouts`;
    return this.request(url);
  }

  // The unpaid days (credited + waiting to be confirmed), balance and brought-forward amount the
  // Record payout window works from.
  async getStaffMoneyStatement(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/money-statement`);
  }

  async editStaffEntry(staffProfileId, transactionId, changes) {
    return this.request(`/staff/${staffProfileId}/entries/${transactionId}`, {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
  }

  async voidStaffEntry(staffProfileId, transactionId, payload) {
    return this.request(`/staff/${staffProfileId}/entries/${transactionId}/void`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getStaffPayoutDays(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/payout-days`);
  }

  // Record a payout for the ticked days — rate edits, day confirmations, bonuses, deductions and
  // rounding are committed together with it.
  // Save rate changes (unpaid credited days and/or the rate going forward) without paying.
  async saveStaffPayoutRates(staffProfileId, payload) {
    return this.request(`/staff/${staffProfileId}/payout-days/rates`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async createStaffPayoutByDays(staffProfileId, payload) {
    return this.request(`/staff/${staffProfileId}/payouts/by-days`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // The days and extra lines a recorded payout covered.
  async getStaffPayoutBreakdown(staffProfileId, staffPaymentId) {
    return this.request(`/staff/${staffProfileId}/payouts/${staffPaymentId}/breakdown`);
  }

  async createStaffPayout(staffProfileId, payoutData) {
    return this.request(`/staff/${staffProfileId}/payouts`, {
      method: 'POST',
      body: JSON.stringify(payoutData),
    });
  }

  async voidStaffPayout(staffProfileId, staffPaymentId, { reason, password }) {
    return this.request(`/staff/${staffProfileId}/payouts/${staffPaymentId}/void`, {
      method: 'POST',
      body: JSON.stringify({ reason, password }),
    });
  }

  // changes: any of amount, payment_date, payment_method, company_bank_account_id,
  // staff_bank_account_id, reference_number, notes — plus reason and password.
  async editStaffPayout(staffProfileId, staffPaymentId, changes) {
    return this.request(`/staff/${staffProfileId}/payouts/${staffPaymentId}/edit`, {
      method: 'POST',
      body: JSON.stringify(changes),
    });
  }

  async getStaffTotalEarningsBreakdown(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/total-earnings-breakdown`);
  }

  // from/to (YYYY-MM-DD, both or neither) add the per-period figures; none = all time.
  async getStaffSalariesOverview(showAll = false, { from, to } = {}) {
    const qs = new URLSearchParams();
    if (showAll) qs.set('all', 'true');
    if (from && to) { qs.set('from', from); qs.set('to', to); }
    const q = qs.toString();
    return this.request(`/staff/salaries/overview${q ? `?${q}` : ''}`);
  }

  async getStaffSalariesExportData() {
    return this.request('/staff/salaries/full-export');
  }

  async getStaffCeftExport(params = {}) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
    return this.request(`/staff/salaries/ceft-export${qs ? `?${qs}` : ''}`);
  }

  async getStaffBookingSalaryBreakdown(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/booking-salary-breakdown`);
  }

  async getStaffMonthlyEarnings(staffProfileId, year, month) {
    return this.request(`/staff/${staffProfileId}/monthly-earnings?year=${year}&month=${month}`);
  }

  async getSalarySheetLedger() {
    return this.request('/staff/salary-sheets/ledger');
  }

  async resendSalarySheetNotification(staffPaymentId) {
    return this.request(`/staff/salary-sheets/${staffPaymentId}/send-notification`, { method: 'POST' });
  }

  async bulkResendSalarySheetNotifications(staffPaymentIds, mode = 'selective') {
    return this.request('/staff/salary-sheets/bulk-send-notifications', {
      method: 'POST',
      body: JSON.stringify({ staff_payment_ids: staffPaymentIds, mode }),
    });
  }

  async bulkStaffPayouts(payouts, companyBankAccountId, paymentMethod, referenceNumber, notes, paymentDate = null, salaryMonth = null) {
    return this.request('/staff/salaries/bulk-payouts', {
      method: 'POST',
      body: JSON.stringify({
        payouts,
        company_bank_account_id: companyBankAccountId,
        payment_method: paymentMethod,
        reference_number: referenceNumber,
        notes,
        payment_date: paymentDate,
        salary_month: salaryMonth,
      }),
    });
  }

  async getStaffCurrentEarningsBreakdown(staffProfileId, filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams
      ? `/staff/${staffProfileId}/current-earnings-breakdown?${queryParams}`
      : `/staff/${staffProfileId}/current-earnings-breakdown`;
    return this.request(url);
  }

  async getStaffMissingBankDetails() {
    return this.request('/staff/missing-bank-details');
  }

  async getManagedDocuments() {
    return this.request('/documents');
  }

  async replaceManagedDocument(documentKey, file, note) {
    const formData = new FormData();
    formData.append('file', file);
    if (note) formData.append('note', note);
    return this.request(`/documents/${documentKey}/replace`, { method: 'POST', body: formData });
  }

  async restoreManagedDocument(documentKey, version) {
    return this.request(`/documents/${documentKey}/restore/${version}`, { method: 'POST' });
  }

  async getPublicAgreements() {
    return this.request('/documents/public/agreements');
  }

  async getPublicLegalDocuments() {
    return this.request('/documents/public/legal');
  }

  // ── WhatsApp inbox (admin) ──
  async getWaConversations({ search, unreadOnly, before, limit } = {}) {
    const q = new URLSearchParams();
    if (search) q.set('search', search);
    if (unreadOnly) q.set('unread', 'true');
    if (before) q.set('before', before);
    if (limit) q.set('limit', limit);
    const qs = q.toString();
    return this.request(`/whatsapp/conversations${qs ? `?${qs}` : ''}`);
  }

  // Admin-wide search. `signal` lets the caller cancel a superseded keystroke's request.
  async adminSearch(q, signal) {
    return this.request(`/admin-search?q=${encodeURIComponent(q)}`, { signal });
  }

  async getWaUnreadCount() {
    return this.request('/whatsapp/unread-count');
  }

  // Ledger health check — read-only audit of invoices, the ledger and client totals.
  async getLedgerHealthSummary() {
    return this.request('/ledger-health/summary');
  }

  async getLedgerHealthFindings(params = {}) {
    const query = new URLSearchParams(params).toString();
    return this.request(query ? `/ledger-health/findings?${query}` : '/ledger-health/findings');
  }

  async runLedgerHealth() {
    return this.request('/ledger-health/run', { method: 'POST' });
  }

  async acknowledgeLedgerHealthFinding(id, note) {
    return this.request(`/ledger-health/findings/${id}/acknowledge`, { method: 'POST', body: JSON.stringify({ note }) });
  }

  async unacknowledgeLedgerHealthFinding(id) {
    return this.request(`/ledger-health/findings/${id}/unacknowledge`, { method: 'POST' });
  }

  async getWaConversation(id) {
    return this.request(`/whatsapp/conversations/${id}`);
  }

  async getWaMessages(id, before) {
    return this.request(`/whatsapp/conversations/${id}/messages${before ? `?before=${encodeURIComponent(before)}` : ''}`);
  }

  async markWaConversationRead(id) {
    return this.request(`/whatsapp/conversations/${id}/read`, { method: 'POST' });
  }

  // Free-form reply: text, or a file with the text as its caption.
  async sendWaMessage(id, { text, file }) {
    if (file) {
      const formData = new FormData();
      formData.append('file', file);
      if (text) formData.append('text', text);
      return this.request(`/whatsapp/conversations/${id}/messages`, { method: 'POST', body: formData });
    }
    return this.request(`/whatsapp/conversations/${id}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
  }

  async getWaTemplates(refresh = false) {
    return this.request(`/whatsapp/templates${refresh ? '?refresh=true' : ''}`);
  }

  // Approved template to an existing conversation (conversationId) or a new number (phone).
  async sendWaTemplate({ conversationId, phone, name, language, bodyParams, headerParams, buttonParams, file }) {
    const formData = new FormData();
    if (conversationId) formData.append('conversation_id', conversationId);
    if (phone) formData.append('phone', phone);
    formData.append('name', name);
    formData.append('language', language);
    formData.append('bodyParams', JSON.stringify(bodyParams || []));
    formData.append('headerParams', JSON.stringify(headerParams || []));
    formData.append('buttonParams', JSON.stringify(buttonParams || []));
    if (file) formData.append('file', file);
    return this.request('/whatsapp/send-template', { method: 'POST', body: formData });
  }

  async getNotificationSettings() {
    return this.request('/notification-settings');
  }

  async updateNotificationSettings(data) {
    return this.request('/notification-settings', {
      method: 'PUT',
      body: JSON.stringify(data)
    });
  }

  async getStaffBankAccounts(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/bank-accounts`);
  }

  async createStaffBankAccount(staffProfileId, data) {
    return this.request(`/staff/${staffProfileId}/bank-accounts`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateStaffBankAccount(staffProfileId, bankAccountId, data) {
    return this.request(`/staff/${staffProfileId}/bank-accounts/${bankAccountId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async deleteStaffBankAccount(staffProfileId, bankAccountId) {
    return this.request(`/staff/${staffProfileId}/bank-accounts/${bankAccountId}`, {
      method: 'DELETE',
    });
  }

  async getStaffDeductions(staffProfileId, filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff/${staffProfileId}/deductions?${queryParams}` : `/staff/${staffProfileId}/deductions`;
    return this.request(url);
  }

  async createStaffDeduction(staffProfileId, data) {
    return this.request(`/staff/${staffProfileId}/deductions`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getStaffBonuses(staffProfileId, filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff/${staffProfileId}/bonuses?${queryParams}` : `/staff/${staffProfileId}/bonuses`;
    return this.request(url);
  }

  async createStaffBonus(staffProfileId, data) {
    return this.request(`/staff/${staffProfileId}/bonuses`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getStaffAdminNotes(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/admin-notes`);
  }

  async createStaffAdminNote(staffProfileId, note) {
    return this.request(`/staff/${staffProfileId}/admin-notes`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    });
  }

  async updateStaffAdminNote(staffProfileId, noteId, note) {
    return this.request(`/staff/${staffProfileId}/admin-notes/${noteId}`, {
      method: 'PUT',
      body: JSON.stringify({ note }),
    });
  }

  async deleteStaffAdminNote(staffProfileId, noteId) {
    return this.request(`/staff/${staffProfileId}/admin-notes/${noteId}`, {
      method: 'DELETE',
    });
  }

  async deactivateStaffAccount(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/deactivate`, {
      method: 'PATCH',
    });
  }

  async reactivateStaffAccount(staffProfileId) {
    return this.request(`/staff/${staffProfileId}/reactivate`, {
      method: 'PATCH',
    });
  }

  async getMyStaffPortalStatus() {
    return this.request('/staff/portal-status/me');
  }

  async setStaffPortalAccess(staffProfileId, disabled) {
    return this.request(`/staff/${staffProfileId}/portal-access`, {
      method: 'PATCH',
      body: JSON.stringify({ disabled }),
    });
  }

  async bulkSetStaffPortalAccess(staffProfileIds, disabled) {
    return this.request('/staff/portal-access/bulk', {
      method: 'POST',
      body: JSON.stringify({ staff_profile_ids: staffProfileIds, disabled }),
    });
  }

  async setStaffPublicVisibility(staffProfileId, visible) {
    return this.request(`/staff/${staffProfileId}/public-visibility`, {
      method: 'PATCH',
      body: JSON.stringify({ visible }),
    });
  }

  async bulkSetStaffPublicVisibility(staffProfileIds, visible) {
    return this.request('/staff/public-visibility/bulk', {
      method: 'POST',
      body: JSON.stringify({ staff_profile_ids: staffProfileIds, visible }),
    });
  }

  // Booking endpoints
  async createBooking(bookingData) {
    return this.request('/bookings', {
      method: 'POST',
      body: JSON.stringify(bookingData),
    });
  }

  async getMyBookings() {
    return this.request('/bookings/my-bookings');
  }

  async getActiveBookings() {
    // used by admin to fetch all active bookings
    return this.request('/bookings/active-bookings');
  }

  async getAllBookings(params = {}) {
    // used by admin to fetch bookings (active, terminated, etc.). With no params the
    // full list is returned; pass page/limit (+ search, status, service_model,
    // hospitalized, salesperson) for a server-paginated page with tab counts.
    const clean = Object.fromEntries(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false)
    );
    const qs = new URLSearchParams(clean).toString();
    return this.request(qs ? `/bookings?${qs}` : '/bookings');
  }

  async adminDirectBooking(data) {
    return this.request('/bookings/admin-direct', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getBookingById(bookingId) {
    return this.request(`/bookings/${bookingId}`);
  }

  async getAdminBookingDetail(bookingId) {
    return this.request(`/bookings/${bookingId}/admin-detail`);
  }

  async getBookingTerminationHistory(bookingId) {
    return this.request(`/bookings/${bookingId}/termination-requests`);
  }

  async getBookingInvoiceBreakdown(bookingId) {
    return this.request(`/bookings/${bookingId}/invoice-breakdown`);
  }

  async getBookingStaffAllocationHistory(bookingId) {
    return this.request(`/bookings/${bookingId}/staff-allocation-history`);
  }

  // ── Undecided days, days added after closing, reopening, undoing a revoke ──
  async getMissedDays({ summary = false } = {}) {
    return this.request(`/bookings/missed-days${summary ? '?summary=true' : ''}`);
  }

  async getUndecidedDays(bookingId, through) {
    return this.request(`/bookings/${bookingId}/undecided-days?through=${encodeURIComponent(through)}`);
  }

  async decideUndecidedDays(bookingId, body) {
    return this.request(`/bookings/${bookingId}/decide-days`, { method: 'POST', body: JSON.stringify(body) });
  }

  async getAddDaysOptions(bookingId) {
    return this.request(`/bookings/${bookingId}/closed-days/options`);
  }

  async previewAddDays(bookingId, body) {
    return this.request(`/bookings/${bookingId}/closed-days/preview`, { method: 'POST', body: JSON.stringify(body) });
  }

  async addClosedBookingDays(bookingId, body) {
    return this.request(`/bookings/${bookingId}/closed-days`, { method: 'POST', body: JSON.stringify(body) });
  }

  async previewReopenBooking(bookingId) {
    return this.request(`/bookings/${bookingId}/reopen/preview`);
  }

  async reopenBooking(bookingId, body) {
    return this.request(`/bookings/${bookingId}/reopen`, { method: 'POST', body: JSON.stringify(body) });
  }

  async undoRevokedDay(bookingId, body) {
    return this.request(`/bookings/${bookingId}/attendance/undo-revoke`, { method: 'POST', body: JSON.stringify(body) });
  }

  async completeBooking(bookingId, bookingData) {
    return this.request(`/bookings/${bookingId}/complete`, {
      method: 'POST',
      body: JSON.stringify(bookingData),
    });
  }

  async adminTerminateBooking(bookingId, bookingData) {
    return this.request(`/bookings/${bookingId}/admin-terminate`, {
      method: 'POST',
      body: JSON.stringify(bookingData),
    });
  }

  async pauseBooking(bookingId, pauseData) {
    return this.request(`/bookings/${bookingId}/pause`, {
      method: 'POST',
      body: JSON.stringify(pauseData || {}),
    });
  }

  async resumeBooking(bookingId) {
    return this.request(`/bookings/${bookingId}/resume`, { method: 'POST' });
  }

  // LIVE_IN: resume a paused booking straight onto a staff member (past / today / future start).
  async resumeBookingWithStaff(bookingId, data) {
    return this.request(`/bookings/${bookingId}/resume-with-staff`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getBookingPauses(bookingId) {
    return this.request(`/bookings/${bookingId}/pauses`);
  }

  // ── Amount corrections ────────────────────────────────────────────────────
  // Restating a wrong figure on a day that stays paid/invoiced. Distinct from
  // revokeDays, which cancels the day and hands the money back.

  async getBookingCorrections(bookingId) {
    return this.request(`/bookings/${bookingId}/corrections`);
  }

  // daily_invoice_id targets one staff member's share on a day invoiced per assignment.
  async correctInvoiceAmount(bookingId, serviceDate, { new_amount, reason, daily_invoice_id }) {
    return this.request(`/bookings/${bookingId}/invoices/${serviceDate}/amount`, {
      method: 'PATCH',
      body: JSON.stringify({ new_amount, reason, daily_invoice_id }),
    });
  }

  async correctSalaryAmount(bookingId, attendanceId, { new_amount, reason }) {
    return this.request(`/bookings/${bookingId}/attendance/${attendanceId}/amount`, {
      method: 'PATCH',
      body: JSON.stringify({ new_amount, reason }),
    });
  }

  // target: 'INVOICE' | 'SALARY' | 'BOTH' — applies across a date range in one
  // transaction, so a booking is never left half corrected.
  async correctAmountsBulk(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/corrections/bulk`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async swapBookingStaff(bookingId, swapData) {
    return this.request(`/bookings/${bookingId}/swap-staff`, {
      method: 'POST',
      body: JSON.stringify(swapData),
    });
  }

  // Closes the outgoing side of a swap once they've actually left — the only
  // thing that ever ends an assignment a swap left open. settlement_days carries
  // the pay decision for the assignment's first/last day, which commit in the
  // same transaction as the close.
  async closeStaffAssignment(bookingId, assignmentId, { out_time, settlement_days }) {
    return this.request(`/bookings/${bookingId}/assignments/${assignmentId}/close-out`, {
      method: 'PATCH',
      body: JSON.stringify({ out_time, settlement_days }),
    });
  }

  // Decides the first/last-day pay of an assignment that already ended — a
  // scheduled termination/completion runs overnight and leaves those days pending.
  async settleAssignmentBoundaryPay(bookingId, assignmentId, { settlement_days }) {
    return this.request(`/bookings/${bookingId}/assignments/${assignmentId}/settle-boundary-pay`, {
      method: 'POST',
      body: JSON.stringify({ settlement_days }),
    });
  }

  // Share a staff member's profile with the booking's client on WhatsApp — used by the
  // swap/assign modal to introduce a replacement carer to the client.
  async sendBookingStaffProfile(bookingId, staffProfileId) {
    return this.request(`/bookings/${bookingId}/send-staff-profile`, {
      method: 'POST',
      body: JSON.stringify({ staff_profile_id: staffProfileId }),
    });
  }

  // ── Shift patterns & per-shift staff assignment (SHIFT_BASED only) ────

  async getShiftPattern(bookingId) {
    return this.request(`/bookings/${bookingId}/shift-pattern`);
  }

  async getShiftPatternHistory(bookingId) {
    return this.request(`/bookings/${bookingId}/shift-pattern/history`);
  }

  async createShiftPattern(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/shift-pattern`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getShiftSlots(bookingId) {
    return this.request(`/bookings/${bookingId}/shift-slots`);
  }

  async assignStaffToShiftSlot(bookingId, shiftSlotId, payload) {
    return this.request(`/bookings/${bookingId}/shift-slots/${shiftSlotId}/assign-staff`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async reassignShiftSlotStaff(bookingId, shiftSlotId, payload) {
    return this.request(`/bookings/${bookingId}/shift-slots/${shiftSlotId}/reassign-staff`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // ── Daily attendance & manual daily invoicing ──────────────────────────

  async getBookingAttendance(bookingId) {
    return this.request(`/bookings/${bookingId}/attendance`);
  }

  async getAttendanceHistory(bookingId) {
    return this.request(`/bookings/${bookingId}/attendance/history`);
  }

  async upsertBookingAttendance(bookingId, attendanceData) {
    return this.request(`/bookings/${bookingId}/attendance`, {
      method: 'POST',
      body: JSON.stringify(attendanceData),
    });
  }

  // Sets/edits just in_time and/or out_time on one assignment's day — used for
  // staff-swap out/in time capture and for editing a past swap's recorded times.
  async setAttendanceTime(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/attendance/time`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async markAttendanceAbsent(bookingId, attendanceData) {
    return this.request(`/bookings/${bookingId}/attendance/absent`, {
      method: 'POST',
      body: JSON.stringify(attendanceData),
    });
  }

  // Flat "present" mark for a non-boundary day — no in/out time captured.
  async markAttendancePresent(bookingId, attendanceData) {
    return this.request(`/bookings/${bookingId}/attendance/present`, {
      method: 'POST',
      body: JSON.stringify(attendanceData),
    });
  }

  // Admin exception reasons (ON_LEAVE, LEFT_WITHOUT_NOTICE) — like markAttendanceAbsent, with a mandatory reason.
  async markAttendanceException(bookingId, attendanceData) {
    return this.request(`/bookings/${bookingId}/attendance/exception`, {
      method: 'POST',
      body: JSON.stringify(attendanceData),
    });
  }

  async confirmAttendanceSalary(attendanceId, approve, amount) {
    return this.request(`/bookings/attendance/${attendanceId}/confirm-salary`, {
      method: 'POST',
      body: JSON.stringify({ approve, ...(amount !== undefined ? { amount } : {}) }),
    });
  }

  async getBookingDailyInvoices(bookingId) {
    return this.request(`/bookings/${bookingId}/daily-invoices`);
  }

  // LIVE_IN only — marks the staff member absent for a set of dates/range and takes back any salary already paid.
  async markAbsentRange(bookingId, { assignment_id, dates, from, to, reason }) {
    return this.request(`/bookings/${bookingId}/attendance/absent-range`, {
      method: 'POST',
      body: JSON.stringify({ assignment_id, dates, from, to, reason }),
    });
  }

  // Which of the selected days were never paid (those are cancelled with no charge on revoke).
  async previewRevokeDays(bookingId, targets) {
    return this.request(`/bookings/${bookingId}/attendance/revoke-preview`, {
      method: 'POST',
      body: JSON.stringify({ targets }),
    });
  }

  async revokeAttendanceDays(bookingId, { targets, reason, password, settlement_action }) {
    return this.request(`/bookings/${bookingId}/attendance/revoke`, {
      method: 'POST',
      body: JSON.stringify({ targets, reason, password, settlement_action }),
    });
  }

  // Undo an accidental skip — SKIPPED days only, no money moves.
  async reopenSalaryDay(bookingId, attendanceId, { reason }) {
    return this.request(`/bookings/${bookingId}/attendance/${attendanceId}/reopen`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async reopenInvoiceDay(bookingId, dailyInvoiceId, { reason }) {
    return this.request(`/bookings/${bookingId}/invoices/day/${dailyInvoiceId}/reopen`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  // ── Day drafts (Draft -> Preview -> Confirm staging for the Day Detail modal) ──

  async getBookingDayDrafts(bookingId) {
    return this.request(`/bookings/${bookingId}/day-drafts`);
  }

  async getDayDraft(bookingId, serviceDate) {
    const qs = new URLSearchParams({ service_date: serviceDate }).toString();
    return this.request(`/bookings/${bookingId}/day-draft?${qs}`);
  }

  async upsertDayDraft(bookingId, { service_date, payload }) {
    return this.request(`/bookings/${bookingId}/day-draft`, {
      method: 'PUT',
      body: JSON.stringify({ service_date, payload }),
    });
  }

  async discardDayDraft(bookingId, service_date) {
    return this.request(`/bookings/${bookingId}/day-draft`, {
      method: 'DELETE',
      body: JSON.stringify({ service_date }),
    });
  }

  async confirmDayDraft(bookingId, service_date) {
    return this.request(`/bookings/${bookingId}/day-draft/confirm`, {
      method: 'POST',
      body: JSON.stringify({ service_date }),
    });
  }

  async getClientInvoices(clientId, filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/client/${clientId}/invoices?${qs}` : `/client/${clientId}/invoices`);
  }

  // Pay unpaid invoices (care days, products/rentals, registration fee) from the client's wallet.
  async getWalletPayInfo(clientId) {
    return this.request(`/client/${clientId}/wallet-pay/info`);
  }

  async previewWalletPay(clientId, payload) {
    return this.request(`/client/${clientId}/wallet-pay/preview`, { method: 'POST', body: JSON.stringify(payload) });
  }

  async walletPay(clientId, payload) {
    return this.request(`/client/${clientId}/wallet-pay`, { method: 'POST', body: JSON.stringify(payload) });
  }

  async getAdminInvoices(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/client/all-invoices?${qs}` : '/client/all-invoices');
  }

  async downloadDailyInvoicePdf(dailyInvoiceId) {
    const url = `${this.baseURL}/client/invoice-pdf/${dailyInvoiceId}`;
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          ...(this.token && { Authorization: `Bearer ${this.token}` }),
        },
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.message || 'Invoice PDF download failed');
      }
      return await response.blob();
    } catch (error) {
      console.error('Invoice PDF Download Error:', error);
      throw error;
    }
  }

  async getRegFeeIntegrity() {
    return this.request('/client/reg-fee-integrity');
  }

  async getClientRegistrationAudit(clientId) {
    return this.request(`/client/${clientId}/registration-audit`);
  }

  async getClientRegFeeInvoices(clientId) {
    return this.request(`/client/${clientId}/reg-fee-invoices`);
  }

  async editRegFeeInvoiceDate(invoiceId, { invoice_date, reason }) {
    return this.request(`/client/reg-fee-invoices/${invoiceId}/date`, {
      method: 'PATCH',
      body: JSON.stringify({ invoice_date, reason }),
    });
  }

  // Void a registration fee (backend/services/registrationFeeVoid.js)
  async getVoidableRegFees(clientId) {
    return this.request(`/client/${clientId}/voidable-reg-fees`);
  }

  async previewVoidRegFee(clientId, payload) {
    return this.request(`/client/${clientId}/void-reg-fee/preview`, { method: 'POST', body: JSON.stringify(payload) });
  }

  async voidRegFee(clientId, payload) {
    return this.request(`/client/${clientId}/void-reg-fee`, { method: 'POST', body: JSON.stringify(payload) });
  }

  async deleteRegFeeInvoice(invoiceId, reason) {
    return this.request(`/client/reg-fee-invoices/${invoiceId}`, {
      method: 'DELETE',
      body: JSON.stringify({ reason }),
    });
  }

  async resendRegFeeInvoice(invoiceId) {
    return this.request(`/client/reg-fee-invoices/${invoiceId}/resend`, { method: 'POST' });
  }

  async resendDailyInvoice(dailyInvoiceId) {
    return this.request(`/client/invoice/${dailyInvoiceId}/resend`, { method: 'POST' });
  }

  async getAllRegFeeInvoices(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/client/all-reg-fee-invoices?${qs}` : '/client/all-reg-fee-invoices');
  }

  async getRegistrationFeesOverview(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/client/registration-fees-overview?${qs}` : '/client/registration-fees-overview');
  }

  async getClientOverdueInvoices(clientId) {
    return this.request(`/client/${clientId}/overdue-invoices`);
  }

  async getAllOverdueInvoices(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/client/all-overdue-invoices?${qs}` : '/client/all-overdue-invoices');
  }

  // ── Payment receipts ──────────────────────────────────────────────
  async getAllReceipts(filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    return this.request(queryParams ? `/payment-receipts?${queryParams}` : '/payment-receipts');
  }

  async getBookingReceipts(bookingId) {
    return this.request(`/payment-receipts/booking/${bookingId}`);
  }

  async getClientReceipts(clientId) {
    return this.request(`/payment-receipts/client/${clientId}`);
  }

  async sendPaymentReceipt(receiptId) {
    return this.request(`/payment-receipts/${receiptId}/send`, { method: 'POST' });
  }

  async regenerateReceiptPdf(receiptId) {
    return this.request(`/payment-receipts/${receiptId}/regenerate`, { method: 'POST' });
  }

  async generateBookingPaymentReceipt(bookingPaymentId) {
    return this.request(`/payment-receipts/booking-payment/${bookingPaymentId}/generate`, { method: 'POST' });
  }

  // ── Service request coordinator ──
  async getAssignableCoordinators() {
    return this.request('/service-requests/coordinators');
  }

  async assignServiceRequestCoordinator(requestId, coordinatorStaffId) {
    return this.request(`/service-requests/${requestId}/coordinator`, {
      method: 'PUT',
      body: JSON.stringify({ coordinator_staff_id: coordinatorStaffId }),
    });
  }

  // ── New service request email notifications ──
  async getServiceRequestNotificationRecipients() {
    return this.request('/service-requests/notification-recipients');
  }

  async addServiceRequestNotificationRecipient(email) {
    return this.request('/service-requests/notification-recipients', { method: 'POST', body: JSON.stringify({ email }) });
  }

  async removeServiceRequestNotificationRecipient(recipientId) {
    return this.request(`/service-requests/notification-recipients/${recipientId}`, { method: 'DELETE' });
  }

  async sendServiceRequestNotificationTest() {
    return this.request('/service-requests/notification-recipients/test', { method: 'POST' });
  }

  // Super admin: current values + what is editable for the payment behind a receipt.
  async getPaymentEditContext(receiptId) {
    return this.request(`/payment-receipts/${receiptId}/edit-context`);
  }

  // Super admin: edit the payment behind a receipt. The receipt is voided and re-issued.
  // `fields` holds only what changed (+ `reason`); `allocations` is sent as JSON.
  async editPaymentReceipt(receiptId, fields, slipFile = null) {
    const formData = new FormData();
    Object.entries(fields).forEach(([key, value]) => {
      if (value === undefined || value === null) return;
      formData.append(key, key === 'allocations' ? JSON.stringify(value) : value);
    });
    if (slipFile) formData.append('payment_slip', slipFile);
    return this.request(`/payment-receipts/${receiptId}/edit`, { method: 'PATCH', body: formData });
  }

  // Super admin: dry run - everything deleting the payment behind a receipt would reverse.
  async previewDeletePaymentReceipt(receiptId) {
    return this.request(`/payment-receipts/${receiptId}/delete-preview`, { method: 'POST', body: JSON.stringify({}) });
  }

  // Super admin: permanently delete the payment behind a receipt (reverses the ledger,
  // wallet, invoices and bookings, and deletes the receipt(s)).
  async deletePaymentReceipt(receiptId, reason, password) {
    return this.request(`/payment-receipts/${receiptId}`, { method: 'DELETE', body: JSON.stringify({ reason, password }) });
  }

  // ── Frontdesk cash register ────────────────────────────────────────────────────────
  // While the register screen is mounted it sets this so every payment recorded from it
  // (client payment, quotation, invoice, booking) is stamped with the open day.
  setRegisterSession(sessionId) {
    this.registerSessionId = sessionId || null;
  }

  async getCashRegisterCurrent() {
    return this.request('/cash-register/current');
  }

  async openCashRegister({ opening_float, note }) {
    return this.request('/cash-register/open', { method: 'POST', body: JSON.stringify({ opening_float, note }) });
  }

  async closeCashRegister(sessionId, { counted_cash, variance_note }) {
    return this.request(`/cash-register/sessions/${sessionId}/close`, { method: 'POST', body: JSON.stringify({ counted_cash, variance_note }) });
  }

  async reopenCashRegister(sessionId, reason) {
    return this.request(`/cash-register/sessions/${sessionId}/reopen`, { method: 'POST', body: JSON.stringify({ reason }) });
  }

  async reviewCashRegister(sessionId, note) {
    return this.request(`/cash-register/sessions/${sessionId}/review`, { method: 'POST', body: JSON.stringify({ note }) });
  }

  async getCashRegisterSession(sessionId) {
    return this.request(`/cash-register/sessions/${sessionId}`);
  }

  async listCashRegisterSessions(params = {}) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
    return this.request(qs ? `/cash-register/sessions?${qs}` : '/cash-register/sessions');
  }

  async recordCashRegisterCashOut(payload) {
    return this.request('/cash-register/cash-out', { method: 'POST', body: JSON.stringify(payload) });
  }

  async voidCashRegisterCashOut(transactionId, reason) {
    return this.request(`/cash-register/cash-outs/${transactionId}/void`, { method: 'POST', body: JSON.stringify({ reason }) });
  }

  async voidCashRegisterPayment(receiptId, reason) {
    return this.request(`/cash-register/payments/${receiptId}/void`, { method: 'POST', body: JSON.stringify({ reason }) });
  }

  async getCashRegisterPaymentEditContext(receiptId) {
    return this.request(`/cash-register/payments/${receiptId}/edit-context`);
  }

  async editCashRegisterPayment(receiptId, fields, slipFile = null) {
    const formData = new FormData();
    Object.entries(fields).forEach(([key, value]) => {
      if (value === undefined || value === null) return;
      formData.append(key, key === 'allocations' ? JSON.stringify(value) : value);
    });
    if (slipFile) formData.append('payment_slip', slipFile);
    return this.request(`/cash-register/payments/${receiptId}/edit`, { method: 'PATCH', body: formData });
  }

  async confirmBookingDailyInvoice(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/daily-invoices`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async updateBookingInvoicingMode(bookingId, invoicing_mode) {
    return this.request(`/bookings/${bookingId}/invoicing-mode`, {
      method: 'PATCH',
      body: JSON.stringify({ invoicing_mode }),
    });
  }

  async updateBookingHospitalization(bookingId, { is_hospitalized, hospital_name }) {
    return this.request(`/bookings/${bookingId}/hospitalization`, {
      method: 'PATCH',
      body: JSON.stringify({ is_hospitalized, hospital_name }),
    });
  }

  // Updates the CLIENT-facing billing rate(s) on a booking (daily_rate/shift_rate/ot_rate).
  async updateBookingRates(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/rates`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  // Read-only: what moving a shift-based booking's start date earlier would change, and any blocks.
  async previewBookingStartDate(bookingId, newStartDate) {
    return this.request(`/bookings/${bookingId}/start-date/preview?new_start_date=${encodeURIComponent(newStartDate)}`);
  }

  // Moves a shift-based booking's start date earlier. Body: { new_start_date, expected_old_start_date, reason }.
  async changeBookingStartDate(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/start-date`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  // Live-in swap: what moving it to another day would do to staff pay, and any blocks.
  // Body: { incoming_assignment_id, new_date, new_time?, handoff_pay?: { outgoing, incoming } }.
  async previewHandoffMove(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/handoff-move/preview`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Moves a live-in swap to another day. Body: preview body + { expected_old_date, reason }.
  async moveHandoff(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/handoff-move`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Live-in: what keeping a swapped-out staff member on until a later date (or moving it back)
  // would do to staff pay and client charges. Body: { assignment_id, new_date?, new_time?, choices? }.
  async previewLogoutCorrection(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/logout-correction/preview`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Body: preview body + { expected_current_date, expected_totals, reason }.
  async correctLogoutDate(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/logout-correction`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Not-started booking (PENDING, staff scheduled): what moving its start date would change.
  async previewScheduledStart(bookingId, newStartDate, newEndDate) {
    const end = newEndDate ? `&new_end_date=${encodeURIComponent(newEndDate)}` : '';
    return this.request(`/bookings/${bookingId}/scheduled-start/preview?new_start_date=${encodeURIComponent(newStartDate)}${end}`);
  }

  // Moves a not-started booking's start date (and planned end for live-in).
  // Body: { new_start_date, new_end_date?, expected_old_start_date, reason, notify }.
  async changeScheduledStart(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/scheduled-start`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  // Updates a specific staff assignment's pay rate (and/or dates/notes).
  async updateStaffAssignment(assignmentId, payload) {
    return this.request(`/assignments/assignment/${assignmentId}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  }

  // ── Per-shift billing (SHIFT_BASED bookings) ──────────────────────
  async getBookingShiftSchedule(bookingId, from, to) {
    const qs = new URLSearchParams({ from, to }).toString();
    return this.request(`/bookings/${bookingId}/shift-schedule?${qs}`);
  }

  async getBookingShiftReschedules(bookingId) {
    return this.request(`/bookings/${bookingId}/shift-reschedules`);
  }

  async waiveShiftOccurrence(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/shift-occurrences/waive`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async rescheduleShiftOccurrence(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/shift-occurrences/reschedule`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async cancelShiftReschedule(bookingId, rescheduleId) {
    return this.request(`/bookings/${bookingId}/shift-occurrences/${rescheduleId}/cancel`, {
      method: 'POST',
    });
  }

  async markBookingOverdue(bookingId, payload) {
    return this.request(`/bookings/${bookingId}/mark-overdue`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async resolveBookingOverdue(bookingId, payload = {}) {
    return this.request(`/bookings/${bookingId}/resolve-overdue`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getActiveBookingByClientID(clientId = '') {
    const endpoint = clientId ? `/client/active-bookings/${clientId}` : '/client/active-bookings';
    return this.request(endpoint);
  }

  async getAllBookingsForClient(clientId = '') {
    const endpoint = clientId ? `/client/all-bookings/${clientId}` : '/client/all-bookings';
    return this.request(endpoint);
  }

  async updateBookingStatus(bookingId, status) {
    return this.request(`/bookings/${bookingId}/status`, {
      method: 'PUT',
      body: JSON.stringify({ status }),
    });
  }

  async requestBookingTermination(bookingId, terminationData) {
    return this.request(`/bookings/terminate/${bookingId}`, {
      method: 'POST',
      body: JSON.stringify(terminationData),
    });
  }

  async getPendingTerminationRequests() {
    return this.request('/bookings/terminations/pending');
  }

  async getTerminationHistory() {
    return this.request('/bookings/terminations/history');
  }

  async approveTerminationRequest(terminationId, finalEndDate, settlementAction, settlementNote, confirmUndecidedDays = false) {
    return this.request(`/bookings/terminations/approve/${terminationId}`, {
      method: 'POST',
      body: JSON.stringify({
        final_end_date: finalEndDate,
        settlement_action: settlementAction,
        settlement_note: settlementNote || null,
        confirm_undecided_days: confirmUndecidedDays,
      }),
    });
  }

  async rejectTerminationRequest(terminationId, reason) {
    return this.request(`/bookings/terminations/reject/${terminationId}`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  // ── Scheduled actions / Upcoming Events ────────────────────────────────

  async getUpcomingEvents() {
    return this.request('/scheduled-actions/upcoming');
  }

  async getBookingScheduledEvents(bookingId) {
    return this.request(`/scheduled-actions/booking/${bookingId}`);
  }

  async cancelScheduledAction(actionId) {
    return this.request(`/scheduled-actions/${actionId}/cancel`, {
      method: 'POST',
    });
  }

  // Name the replacement for a swap that was scheduled without one (STAFF_SWAP /
  // SHIFT_REASSIGNMENT with no new staff yet). { new_staff_id, new_staff_daily_rate?, new_staff_in_time? }
  async assignScheduledSwapReplacement(actionId, payload) {
    return this.request(`/scheduled-actions/${actionId}/assign-replacement`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async executeScheduledActionNow(actionId) {
    return this.request(`/scheduled-actions/${actionId}/execute-now`, {
      method: 'POST',
    });
  }

  // Statement endpoints
  async getClientStatement(clientId, dateRange = {}) {
    const params = new URLSearchParams();
    if (dateRange.start_date) params.set('start_date', dateRange.start_date);
    if (dateRange.end_date) params.set('end_date', dateRange.end_date);
    if (dateRange.booking_id) params.set('booking_id', dateRange.booking_id); // that booking's statement only
    const qs = params.toString();
    return this.request(`/statement/${clientId}${qs ? `?${qs}` : ''}`);
  }

  // The entries behind a headline figure on the client page.
  // metric: 'payments-made' | 'total-invoiced' | 'overdue' | 'wallet'
  async getClientFinancialBreakdown(clientId, metric) {
    return this.request(`/client/${clientId}/financial-breakdown/${metric}`);
  }

  async getClientTransactions(clientId) {
    return this.request(`/statement/transactions/${clientId}`);
  }

  async downloadClientStatement(clientId, dateRange) {
    const url = `${this.baseURL}/statement/download/${clientId}`;
    
    const config = {
      method: 'POST',
      headers: {
        ...(this.token && { Authorization: `Bearer ${this.token}` }),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(dateRange),
    };

    try {
      const response = await fetch(url, config);
      
      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.message || 'PDF download failed');
      }

      // Return the PDF blob directly
      return await response.blob();
    } catch (error) {
      console.error('PDF Download Error:', error);
      throw error;
    }
  }

  // A saved statement as a PDF, rebuilt from the live ledger (read-only: no new history record).
  async downloadSavedStatement(statementId) {
    const response = await fetch(`${this.baseURL}/statement/saved/${statementId}/pdf`, {
      headers: { ...(this.token && { Authorization: `Bearer ${this.token}` }) },
    });
    if (!response.ok) {
      let message = 'PDF download failed';
      try { message = (await response.json()).message || message; } catch { /* not JSON */ }
      throw new Error(message);
    }
    return await response.blob();
  }

  async sendClientStatementToWhatsApp(clientId, dateRange) {
    return this.request(`/statement/whatsapp/${clientId}`, {
      method: 'POST',
      body: JSON.stringify(dateRange),
    });
  }

  async resendStatementWhatsApp(statementId) {
    return this.request(`/statement/whatsapp-resend/${statementId}`, {
      method: 'POST',
    });
  }

  async deleteStatement(statementId) {
    return this.request(`/statement/${statementId}`, {
      method: 'DELETE',
    });
  }

  // Filters: client_id, booking_id, source (BOOKING|CLIENT), search, page, limit.
  async getSavedStatements(params = {}) {
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const qs = new URLSearchParams(clean).toString();
    return this.request(`/statement/saved${qs ? '?' + qs : ''}`);
  }

  // Admin Statements page list: mode (booking|client), sort (overdue_desc|overdue_asc|recent),
  // search, status, page, limit. Rows carry overdue, last_downloaded_at and history_count.
  async getStatementOverview(params = {}) {
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    return this.request(`/statement/overview?${new URLSearchParams(clean).toString()}`);
  }

  // Admin Staff Management endpoints
  async createStaffProfile(staffData) {
    return this.request('/staff/proxy-create', {
      method: 'POST',
      body: staffData, // Pass FormData directly without JSON.stringify
    });
  }

  async updateStaffProfile(staffProfileId, staffData) {
    return this.request(`/staff/${staffProfileId}`, {
      method: 'PUT',
      body: staffData, // Pass FormData directly without JSON.stringify
    });
  }

  async deleteStaffProfile(staffProfileId) {
    return this.request(`/staff/${staffProfileId}`, {
      method: 'DELETE',
    });
  }

  // Admin Service Request Management endpoints
  async createProxyServiceRequest(requestData) {
    return this.request('/service-requests/proxy-service-request', {
      method: 'POST',
      body: JSON.stringify(requestData),
    });
  }

  async getMyWallet() {
    return this.request('/staff-wallet/my-wallet');
  }

  async getMySalarySheets() {
    return this.request('/staff-wallet/my-salary-sheets');
  }

  async getMyCareHistory() {
    return this.request('/staff-wallet/my-care-history');
  }

  async getReviewsForStaff(staffProfileId, page = 1, limit = 10) {
    return this.request(`/staff-reviews/staff/${staffProfileId}?page=${page}&limit=${limit}`);
  }

  async requestAdvance(advanceData) {
    return this.request('/staff-wallet/request-advance', {
      method: 'POST',
      body: JSON.stringify(advanceData),
    });
  }

  async getMyAdvances() {
    return this.request('/staff-wallet/my-advances');
  }

  async getMyCurrentEarningsBreakdown(filters = {}) {
    const queryParams = new URLSearchParams(filters).toString();
    const url = queryParams ? `/staff-wallet/my-earnings-breakdown?${queryParams}` : `/staff-wallet/my-earnings-breakdown`;
    return this.request(url);
  }

  async getAllAdvances() {
    return this.request('/staff-wallet/advances');
  }

  async approveAdvance(advanceId, payment) {
    return this.request(`/staff-wallet/approve-advance/${advanceId}`, {
      method: 'POST',
      body: JSON.stringify(payment),
    });
  }

  async rejectAdvance(advanceId, reason) {
    return this.request(`/staff-wallet/reject-advance/${advanceId}`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async giveOverAdvance(staffProfileId, payload) {
    return this.request(`/staff-wallet/give-over-advance/${staffProfileId}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getStaffAdvances(staffProfileId) {
    return this.request(`/staff-wallet/staff-advances/${staffProfileId}`);
  }

  async correctAdvance(advanceId, payload) {
    return this.request(`/staff-wallet/advances/${advanceId}/correct`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  }

  async deleteAdvance(advanceId, reason) {
    return this.request(`/staff-wallet/advances/${advanceId}`, {
      method: 'DELETE',
      body: JSON.stringify({ reason }),
    });
  }

  async getStaffOverAdvances(staffProfileId) {
    return this.request(`/staff-wallet/over-advances/${staffProfileId}`);
  }

  async updateAdvanceThreshold(staffProfileId, thresholdData) {
    return this.request(`/staff-wallet/threshold/${staffProfileId}`, {
      method: 'PATCH',
      body: JSON.stringify(thresholdData),
    });
  }

  async getPendingAdvances() {
    return this.request('/staff-wallet/advances/pending');
  }

  // Staff Leave endpoints
  async getMyLeaves() {
    return this.request('/staff-leave/my-leaves');
  }

  async requestLeave(leaveData) {
    return this.request('/staff-leave/request', {
      method: 'POST',
      body: JSON.stringify(leaveData),
    });
  }

  async getAllLeaves(status) {
    const url = status ? `/staff-leave/all?status=${encodeURIComponent(status)}` : '/staff-leave/all';
    return this.request(url);
  }

  async getPendingLeaves() {
    return this.request('/staff-leave/pending');
  }

  async getLeaveConflicts(leaveId) {
    return this.request(`/staff-leave/${leaveId}/conflicts`);
  }

  async getLeaveReplacementCandidates(leaveId) {
    return this.request(`/staff-leave/${leaveId}/candidates`);
  }

  async approveLeave(leaveId) {
    return this.request(`/staff-leave/approve/${leaveId}`, {
      method: 'POST',
    });
  }

  async rejectLeave(leaveId, reason) {
    return this.request(`/staff-leave/reject/${leaveId}`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async getStaffLeaveSummary(staffProfileId) {
    return this.request(`/staff-leave/summary/${staffProfileId}`);
  }

  async getLeaveStaffOptions() {
    return this.request('/staff-leave/staff-options');
  }

  async adminCreateLeave(leaveData) {
    return this.request('/staff-leave/admin-create', {
      method: 'POST',
      body: JSON.stringify(leaveData),
    });
  }

  async getOnLeaveStaff() {
    return this.request('/staff-leave/on-leave');
  }

  async extendLeave(leaveId, newEndDate) {
    return this.request(`/staff-leave/${leaveId}/extend`, {
      method: 'POST',
      body: JSON.stringify({ new_end_date: newEndDate }),
    });
  }

  async reportLeaveBack(leaveId, returnDate) {
    return this.request(`/staff-leave/${leaveId}/report-back`, {
      method: 'POST',
      body: JSON.stringify({ return_date: returnDate || null }),
    });
  }

  // Staff Review endpoints
  async createStaffReview(reviewData) {
    return this.request('/staff-reviews', {
      method: 'POST',
      body: JSON.stringify(reviewData),
    });
  }

  async getClientReviews(clientProfileId, page = 1, limit = 10) {
    return this.request(`/staff-reviews/client/${clientProfileId}?page=${page}&limit=${limit}`);
  }

  async getReviewableBookings() {
    return this.request('/staff-reviews/reviewable');
  }

  async getReviewableBookingsForClient(clientId) {
    return this.request(`/staff-reviews/admin/reviewable/${clientId}`);
  }

  async getClientBookingsForAdmin(clientId) {
    return this.request(`/staff-reviews/admin/bookings/${clientId}`);
  }

  async getBookingStaffForReview(bookingId) {
    return this.request(`/staff-reviews/admin/booking/${bookingId}/staff`);
  }

  async adminCreateReview(reviewData) {
    return this.request('/staff-reviews/admin/create', {
      method: 'POST',
      body: JSON.stringify(reviewData),
    });
  }

  async getAdminAllReviews({ page = 1, limit = 10, is_visible, search = '' } = {}) {
    const params = new URLSearchParams({ page, limit });
    if (is_visible !== undefined && is_visible !== '') params.set('is_visible', is_visible);
    if (search) params.set('search', search);
    return this.request(`/staff-reviews?${params.toString()}`);
  }

  async toggleReviewVisibility(reviewId) {
    return this.request(`/staff-reviews/${reviewId}/visibility`, { method: 'PATCH' });
  }

  // Review slots = booking × staff member who worked it (admin Reviews page).
  async getReviewSlots({ page = 1, limit = 20, booking_status = 'all', state = '', search = '', from = '', to = '' } = {}) {
    const params = new URLSearchParams({ page, limit, booking_status });
    if (state) params.set('state', state);
    if (search) params.set('search', search);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    return this.request(`/staff-reviews/admin/slots?${params.toString()}`);
  }

  async getReviewSlotRequests(bookingId, staffProfileId) {
    return this.request(`/staff-reviews/admin/slots/${bookingId}/${staffProfileId}/requests`);
  }

  // slots: [{ booking_id, staff_profile_id }] — one WhatsApp per staff member.
  async sendReviewRequests(slots, source = 'MANUAL') {
    return this.request('/staff-reviews/admin/requests', {
      method: 'POST',
      body: JSON.stringify({ slots, source }),
    });
  }

  async approveReview(reviewId) {
    return this.request(`/staff-reviews/admin/${reviewId}/approve`, { method: 'PATCH' });
  }

  async rejectReview(reviewId, reason) {
    return this.request(`/staff-reviews/admin/${reviewId}/reject`, {
      method: 'PATCH',
      body: JSON.stringify({ reason }),
    });
  }

  async adminEditReview(reviewId, { rating, review_text, reason }) {
    return this.request(`/staff-reviews/admin/${reviewId}`, {
      method: 'PATCH',
      body: JSON.stringify({ rating, review_text, reason }),
    });
  }

  async adminDeleteReview(reviewId, reason) {
    return this.request(`/staff-reviews/admin/${reviewId}`, {
      method: 'DELETE',
      body: JSON.stringify({ reason }),
    });
  }

  async linkReviewComplaint(reviewId, complaintId) {
    return this.request(`/staff-reviews/admin/${reviewId}/complaint`, {
      method: 'PATCH',
      body: JSON.stringify({ complaint_id: complaintId }),
    });
  }

  // Dashboard endpoints
  async getDashboardOverview(tab) {
    const queryParams = tab ? `?tab=${encodeURIComponent(tab)}` : '';
    return this.request(`/dashboard/overview${queryParams}`);
  }

  // Finances endpoints
  async getFinancesOverview() {
    return this.request('/finances/overview');
  }

  async getAdvancesSummary() {
    return this.request('/finances/advances-summary');
  }

  async getStaffWalletsSummary() {
    return this.request('/finances/staff-wallets-summary');
  }

  async getCreditAlertsSummary() {
    return this.request('/finances/credit-alerts-summary');
  }

  async getReceivablesAging() {
    return this.request('/finances/receivables-aging');
  }

  async getPayablesAging() {
    return this.request('/finances/payables-aging');
  }

  async getProfitLoss({ mode = 'month', date } = {}) {
    const qs = new URLSearchParams({ mode, ...(date && { date }) }).toString();
    return this.request(`/finances/profit-loss?${qs}`);
  }

  async downloadProfitLossPdf({ mode = 'month', date } = {}) {
    const qs = new URLSearchParams({ mode, ...(date && { date }) }).toString();
    const url = `${this.baseURL}/finances/profit-loss/pdf?${qs}`;
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          ...(this.token && { Authorization: `Bearer ${this.token}` }),
        },
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.message || 'Profit & Loss PDF download failed');
      }
      return await response.blob();
    } catch (error) {
      console.error('Profit & Loss PDF Download Error:', error);
      throw error;
    }
  }

  async getBalanceSheet({ date } = {}) {
    const qs = new URLSearchParams({ ...(date && { date }) }).toString();
    return this.request(`/finances/balance-sheet${qs ? `?${qs}` : ''}`);
  }

  async downloadBalanceSheetPdf({ date } = {}) {
    const qs = new URLSearchParams({ ...(date && { date }) }).toString();
    const url = `${this.baseURL}/finances/balance-sheet/pdf${qs ? `?${qs}` : ''}`;
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          ...(this.token && { Authorization: `Bearer ${this.token}` }),
        },
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.message || 'Balance Sheet PDF download failed');
      }
      return await response.blob();
    } catch (error) {
      console.error('Balance Sheet PDF Download Error:', error);
      throw error;
    }
  }

  async getSalesByCustomer({ from, to } = {}) {
    const qs = new URLSearchParams({ ...(from && { from }), ...(to && { to }) }).toString();
    return this.request(`/finances/sales-by-customer${qs ? `?${qs}` : ''}`);
  }

  async downloadSalesByCustomerPdf({ from, to } = {}) {
    const qs = new URLSearchParams({ ...(from && { from }), ...(to && { to }) }).toString();
    const url = `${this.baseURL}/finances/sales-by-customer/pdf${qs ? `?${qs}` : ''}`;
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          ...(this.token && { Authorization: `Bearer ${this.token}` }),
        },
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.message || 'Sales by Customer PDF download failed');
      }
      return await response.blob();
    } catch (error) {
      console.error('Sales by Customer PDF Download Error:', error);
      throw error;
    }
  }

  // Bank Account Management endpoints
  async getBankAccounts() {
    return this.request('/bank-accounts');
  }

  async createBankAccount(accountData) {
    return this.request('/bank-accounts', {
      method: 'POST',
      body: JSON.stringify(accountData),
    });
  }

  async updateBankAccount(accountId, accountData) {
    return this.request(`/bank-accounts/${accountId}`, {
      method: 'PUT',
      body: JSON.stringify(accountData),
    });
  }

  async deactivateBankAccount(accountId) {
    return this.request(`/bank-accounts/${accountId}`, {
      method: 'DELETE',
    });
  }

  async getBankAccountTransactions(accountId, filters = {}) {
    const query = new URLSearchParams(filters).toString();
    const endpoint = query
      ? `/bank-accounts/${accountId}/transactions?${query}`
      : `/bank-accounts/${accountId}/transactions`;
    return this.request(endpoint);
  }

  // Banks page "Payments" view: actual payments through the account, not split by ledger category.
  async getBankAccountPayments(accountId, filters = {}) {
    const query = new URLSearchParams(filters).toString();
    return this.request(query
      ? `/bank-accounts/${accountId}/payments?${query}`
      : `/bank-accounts/${accountId}/payments`);
  }

  async verifyBankAccountPayment(accountId, kind, rowId, verified) {
    return this.request(`/bank-accounts/${accountId}/payments/${kind}/${rowId}/verify`, {
      method: 'PATCH',
      body: JSON.stringify({ verified }),
    });
  }

  async getBankAccountReconciliation(accountId) {
    return this.request(`/bank-accounts/${accountId}/reconciliation`);
  }

  async recordPettyCashTransaction(data) {
    return this.request('/bank-accounts/petty-cash/transactions', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async transferBankFunds(data) {
    return this.request('/bank-accounts/transfer', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async verifyBankAccountTransaction(accountId, transactionId, verified) {
    return this.request(`/bank-accounts/${accountId}/transactions/${transactionId}/verify`, {
      method: 'PATCH',
      body: JSON.stringify({ verified }),
    });
  }

  async getVendors(filters = {}) {
    const query = new URLSearchParams(filters).toString();
    return this.request(query ? `/vendors?${query}` : '/vendors');
  }

  async getVendor(vendorId) {
    return this.request(`/vendors/${vendorId}`);
  }

  async createVendor(data) {
    return this.request('/vendors', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateVendor(vendorId, data) {
    return this.request(`/vendors/${vendorId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async deactivateVendor(vendorId) {
    return this.request(`/vendors/${vendorId}`, {
      method: 'DELETE',
    });
  }

  async getVendorBills(vendorId) {
    return this.request(`/vendors/${vendorId}/bills`);
  }

  async createVendorBill(vendorId, data) {
    return this.request(`/vendors/${vendorId}/bills`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async payVendorBill(billId, data) {
    return this.request(`/vendors/bills/${billId}/payments`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getStoreSummary() {
    return this.request('/finances/store-summary');
  }

  async getRevenueChart(period) {
    const queryParams = period ? `?period=${encodeURIComponent(period)}` : '';
    const url = `/finances/revenue-chart${queryParams}`;
    return this.request(url);
  }

  async getTransactionCategoriesChart() {
    return this.request('/finances/transaction-categories-chart');
  }

  async getCashFlowSummary({ period = 'this_fiscal_year' } = {}) {
    const qs = new URLSearchParams({ period }).toString();
    return this.request(`/finances/cash-flow?${qs}`);
  }

  async getIncomeExpenseChart({ period = 'this_fiscal_year' } = {}) {
    const qs = new URLSearchParams({ period }).toString();
    return this.request(`/finances/income-expense-chart?${qs}`);
  }

  async getTopExpenses({ period = 'this_fiscal_year' } = {}) {
    const qs = new URLSearchParams({ period }).toString();
    return this.request(`/finances/top-expenses?${qs}`);
  }

  // Client-specific endpoints
  async getClientProfileByUserId(userId) {
    return this.request(`/client/profile/user/${userId}`);
  }

  async getClientServiceHistory(clientId) {
    return this.request(`/client/service-history/${clientId}`);
  }

  async getClientServiceRequests(clientId) {
    return this.request(`/service-requests/client/${clientId}`);
  }

  async getClientServiceRequestsWithQuotes(clientId) {
    return this.request(`/service-requests/client/${clientId}/with-quotes`);
  }

  async getClientServiceRequestsWithPayments(clientId) {
    return this.request(`/service-requests/client/${clientId}/with-payments`);
  }

  async getClientQuotes(clientId) {
    return this.request(`/quotes/client/${clientId}`);
  }

  async getClientPaymentSlips(clientId) {
    return this.request(`/payment-slips/client/${clientId}`);
  }

  async getClientBookings(clientId) {
    return this.request(`/bookings/client/${clientId}`);
  }

  async getClientOverdueBookings(clientId) {
    return this.request(`/bookings/client/${clientId}/overdue-bookings`);
  }

  async getStaffBookings(staffId) {
    return this.request(`/assignments/staff/${staffId}/bookings`);
  }

  // Financial endpoints
  async getClientWalletBalance(clientId) {
    return this.request(`/client/wallet-balance/${clientId}`);
  }

  async getClientPaymentHistory(clientId, queryParams = {}) {
    const queryString = new URLSearchParams(queryParams).toString();
    const url = queryString ? `/client/payment-history/${clientId}?${queryString}` : `/client/payment-history/${clientId}`;
    return this.request(url);
  }

  async getClientOverduePayments(clientId) {
    return this.request(`/client/overdue-payments/${clientId}`);
  }

  // ==================== MODULAR QUOTE ENDPOINTS ====================

  // Preset Items Management
  async getPresetItems() {
    return this.request('/quotes/presets');
  }

  async createPresetItem(presetData) {
    return this.request('/quotes/presets', {
      method: 'POST',
      body: JSON.stringify(presetData),
    });
  }

  async updatePresetItem(presetId, presetData) {
    return this.request(`/quotes/presets/${presetId}`, {
      method: 'PUT',
      body: JSON.stringify(presetData),
    });
  }

  async deletePresetItem(presetId) {
    return this.request(`/quotes/presets/${presetId}`, {
      method: 'DELETE',
    });
  }

  // Transport charges waiting for a decision.
  async getBillingApprovals(status = 'PENDING') {
    return this.request(`/billing-approvals?status=${status}`);
  }

  async getBillingApprovalCount() {
    return this.request('/billing-approvals/count');
  }

  // Payments the system could not match to a booking or quotation.
  async getPaymentsToCheck() {
    return this.request('/billing-approvals/payments');
  }

  // With a booking the money goes there; without one it stays in the wallet.
  async resolvePaymentToCheck(recordId, bookingId = null) {
    return this.request(`/billing-approvals/payments/${recordId}`, { method: 'POST', body: JSON.stringify({ booking_id: bookingId }) });
  }

  async decideBillingApproval(id, action) {
    return this.request(`/billing-approvals/${id}/${action}`, { method: 'POST', body: JSON.stringify({}) });
  }

  // Where a quotation on this service request will go: the running booking, a new request, or the request itself.
  async getQuoteRouting(requestId) {
    return this.request(`/quotes/routing/${requestId}`);
  }

  // Modular Quote Operations
  async createModularQuotation(quoteData) {
    return this.request('/quotes/create-modular', {
      method: 'POST',
      body: JSON.stringify(quoteData),
    });
  }

  async getQuoteWithLineItems(quoteId) {
    return this.request(`/quotes/${quoteId}/details`);
  }

  async generateQuotePdf(quoteId, productQuoteId = null) {
    return this.request(`/quotes/${quoteId}/generate-pdf`, {
      method: 'POST',
      body: JSON.stringify(productQuoteId ? { product_quote_id: productQuoteId } : {}),
    });
  }

  async updateQuoteLineItems(quoteId, lineItemsData) {
    return this.request(`/quotes/${quoteId}/line-items`, {
      method: 'PUT',
      body: JSON.stringify(lineItemsData),
    });
  }

  // Product quotes (quote_type = 'PRODUCT' — no service_request involved)
  // Quotations raised directly on an ongoing booking.
  async getQuotableBookings(clientId) {
    return this.request(`/quotes/booking/options/${clientId}`);
  }

  async getQuoteWalletOptions(quoteId) {
    return this.request(`/quotes/${quoteId}/wallet-options`);
  }

  async applyWalletToQuote(quoteId, data) {
    return this.request(`/quotes/${quoteId}/apply-wallet`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async applyQuoteRate(quoteId) {
    return this.request(`/quotes/${quoteId}/apply-rate`, { method: 'POST' });
  }

  async createProductQuotation(quoteData) {
    return this.request('/quotes/create-modular', {
      method: 'POST',
      body: JSON.stringify({ ...quoteData, quote_type: 'PRODUCT' }),
    });
  }

  async getProductQuote(quoteId) {
    return this.request(`/quotes/product/${quoteId}`);
  }

  // Bookings a stand-alone product sale can be tied to (live ones first)
  async getClientBookingsForSale(clientId) {
    return this.request(`/quotes/product/client-bookings/${clientId}`);
  }

  async getProductQuotes(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/quotes/product/list?${qs}` : '/quotes/product/list');
  }

  async generateProductQuotePdf(quoteId) {
    return this.request(`/quotes/product/${quoteId}/generate-pdf`, { method: 'POST' });
  }

  async sendProductQuotePDF(quoteId) {
    return this.request(`/quotes/product/${quoteId}/send`, { method: 'POST' });
  }

  // The single "accept" action for any PRODUCT quote — creates a rental
  // agreement for each rental line item (using its own quoted terms) and a
  // combined invoice for any remaining non-rental items, in one call.
  async acceptProductQuote(quoteId, data) {
    return this.request(`/quotes/product/${quoteId}/accept`, {
      method: 'POST',
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  // Client portal: express interest in a catalog product
  async submitProductInterest(productId, quantity = 1) {
    return this.request('/quotes/product/request', {
      method: 'POST',
      body: JSON.stringify({ product_id: productId, quantity }),
    });
  }

  // ==================== PRODUCTS / CATALOG ====================

  async getProducts(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/products?${qs}` : '/products');
  }

  async getProduct(productId) {
    return this.request(`/products/${productId}`);
  }

  async getProductCategories() {
    return this.request('/products/categories');
  }

  async getProductPurchaseHistory(productId) {
    return this.request(`/products/${productId}/purchase-history`);
  }

  // Client portal: the logged-in client's own purchased/rented products + deposits
  async getMyProductOrders() {
    return this.request('/products/mine');
  }

  async createProductCategory(categoryData) {
    return this.request('/products/categories', {
      method: 'POST',
      body: JSON.stringify(categoryData),
    });
  }

  async createProduct(productData, imageFile = null) {
    const formData = new FormData();
    Object.entries(productData).forEach(([key, value]) => {
      if (value !== null && value !== undefined && value !== '') {
        formData.append(key, value);
      }
    });
    if (imageFile) formData.append('image', imageFile);

    return this.request('/products', {
      method: 'POST',
      headers: { ...(this.token && { Authorization: `Bearer ${this.token}` }) },
      body: formData,
    });
  }

  async updateProduct(productId, productData, imageFile = null) {
    const formData = new FormData();
    Object.entries(productData).forEach(([key, value]) => {
      if (value !== null && value !== undefined && value !== '') {
        formData.append(key, value);
      }
    });
    if (imageFile) formData.append('image', imageFile);

    return this.request(`/products/${productId}`, {
      method: 'PUT',
      headers: { ...(this.token && { Authorization: `Bearer ${this.token}` }) },
      body: formData,
    });
  }

  async setProductsVisibility(productIds, isPublic) {
    return this.request('/products/visibility', {
      method: 'PATCH',
      body: JSON.stringify({ product_ids: productIds, is_public: isPublic }),
    });
  }

  // Permanent delete of a never-used product (needs the PRODUCT_DELETE permission)
  async deleteProduct(productId) {
    return this.request(`/products/${productId}`, { method: 'DELETE' });
  }

  async deactivateProduct(productId) {
    return this.request(`/products/${productId}/deactivate`, { method: 'PATCH' });
  }

  // ==================== WALK-IN CUSTOMERS ====================

  async searchWalkInCustomers(query = '') {
    const qs = query ? `?q=${encodeURIComponent(query)}` : '';
    return this.request(`/walk-in-customers${qs}`);
  }

  async createWalkInCustomer(customerData) {
    return this.request('/walk-in-customers', {
      method: 'POST',
      body: JSON.stringify(customerData),
    });
  }

  // ==================== PRODUCT INVOICES ====================

  async getProductInvoices(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/product-invoices?${qs}` : '/product-invoices');
  }

  // Per-line-item invoices (category: 'LINE_ITEM') share the same generic
  // `invoices` table/listing endpoint as product invoices.
  // The invoices raised for individual lines of a quotation: a product line's own invoice, or an old
  // document-only invoice. The quotation's combined or rental invoices (no line) are left out.
  async getLineItemInvoices(quoteId) {
    const res = await this.getProductInvoices({ quote_id: quoteId });
    return { ...res, data: (Array.isArray(res?.data) ? res.data : []).filter((inv) => inv.line_item_id) };
  }

  async getProductInvoice(invoiceId) {
    return this.request(`/product-invoices/${invoiceId}`);
  }

  // Restate a product/rental or extra-charge invoice's amount (marks it edited).
  // Cancels an unpaid per-line product invoice (removes it and its ledger charge, restores stock).
  async cancelProductInvoice(invoiceId, { reason }) {
    return this.request(`/product-invoices/${invoiceId}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  }

  async editInvoiceAmount(invoiceId, { new_amount, reason }) {
    return this.request(`/product-invoices/${invoiceId}/amount`, {
      method: 'PATCH',
      body: JSON.stringify({ new_amount, reason }),
    });
  }

  // A service quotation's line items + what's been paid towards each (combined-invoice editor).
  async getQuoteInvoiceLines(quoteId) {
    return this.request(`/quotes/${quoteId}/invoice-lines`);
  }

  async editQuoteInvoiceAmounts(quoteId, { items, reason }) {
    return this.request(`/quotes/${quoteId}/invoice-amounts`, {
      method: 'PATCH',
      body: JSON.stringify({ items, reason }),
    });
  }

  async getProductInvoicePdf(invoiceId) {
    return this.request(`/product-invoices/${invoiceId}/pdf`);
  }

  async resendProductInvoice(invoiceId) {
    return this.request(`/product-invoices/${invoiceId}/resend`, { method: 'POST' });
  }

  async createInvoiceFromQuote(quoteId, dueDate = null, invoiceDate = null) {
    return this.request(`/product-invoices/from-quote/${quoteId}`, {
      method: 'POST',
      body: JSON.stringify({
        ...(dueDate ? { due_date: dueDate } : {}),
        ...(invoiceDate ? { invoice_date: invoiceDate } : {}),
      }),
    });
  }

  // Re-dates a product/rental invoice (and its ledger charge). invoiceDate is YYYY-MM-DD.
  async editInvoiceDate(invoiceId, { invoice_date, reason }) {
    return this.request(`/product-invoices/${invoiceId}/date`, {
      method: 'PATCH',
      body: JSON.stringify({ invoice_date, reason }),
    });
  }

  async recordProductInvoicePayment(invoiceId, paymentData, paymentSlipFile = null) {
    if (paymentSlipFile) {
      const formData = new FormData();
      Object.entries(paymentData).forEach(([key, value]) => {
        if (value !== null && value !== undefined && value !== '') {
          formData.append(key, value);
        }
      });
      formData.append('payment_slip', paymentSlipFile);

      return this.request(`/product-invoices/${invoiceId}/record-payment`, {
        method: 'POST',
        headers: { ...(this.token && { Authorization: `Bearer ${this.token}` }) },
        body: formData,
      });
    }

    return this.request(`/product-invoices/${invoiceId}/record-payment`, {
      method: 'POST',
      body: JSON.stringify(paymentData),
    });
  }

  // ==================== RENTALS (units, agreements, deposits) ====================

  async getRentalUnits(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/rentals/units?${qs}` : '/rentals/units');
  }

  async createRentalUnit(unitData) {
    return this.request('/rentals/units', {
      method: 'POST',
      body: JSON.stringify(unitData),
    });
  }

  async updateRentalUnitStatus(unitId, status, notes) {
    return this.request(`/rentals/units/${unitId}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status, notes }),
    });
  }

  async getRentalAgreements(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/rentals/agreements?${qs}` : '/rentals/agreements');
  }

  async getRentalAgreement(rentalAgreementId) {
    return this.request(`/rentals/agreements/${rentalAgreementId}`);
  }

  async createRentalAgreement(agreementData) {
    return this.request('/rentals/agreements', {
      method: 'POST',
      body: JSON.stringify(agreementData),
    });
  }

  async returnRentalUnit(rentalAgreementId) {
    return this.request(`/rentals/agreements/${rentalAgreementId}/return`, { method: 'POST' });
  }

  async getDeposits(filters = {}) {
    const qs = new URLSearchParams(filters).toString();
    return this.request(qs ? `/rentals/deposits?${qs}` : '/rentals/deposits');
  }

  async refundDeposit(depositId, paymentData) {
    return this.request(`/rentals/deposits/${depositId}/refund`, {
      method: 'POST',
      body: JSON.stringify(paymentData),
    });
  }

  async forfeitDeposit(depositId, payload) {
    const body = typeof payload === 'string' || payload === undefined ? { notes: payload } : payload;
    return this.request(`/rentals/deposits/${depositId}/forfeit`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // Patient endpoints
  async getAllPatients(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return this.request(`/patients/all${qs ? `?${qs}` : ''}`);
  }

  async getPatientsByClient(clientId) {
    return this.request(`/patients/client/${clientId}`);
  }

  async createPatient(patientData) {
    return this.request('/patients/create', {
      method: 'POST',
      body: JSON.stringify(patientData),
    });
  }

  async updatePatient(patientId, patientData) {
    return this.request(`/patients/${patientId}`, {
      method: 'PUT',
      body: JSON.stringify(patientData),
    });
  }

  async deletePatient(patientId) {
    return this.request(`/patients/${patientId}`, {
      method: 'DELETE',
    });
  }

  async getPatientDetail(patientId) {
    return this.request(`/patients/${patientId}/detail`);
  }

  // Staff change request endpoints (staff-facing)
  async submitChangeRequest(data) {
    return this.request('/staff-change-requests', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getMyChangeRequests() {
    return this.request('/staff-change-requests/my');
  }

  // Staff change request endpoints (admin-facing)
  async getAllChangeRequests(params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = query ? `/staff-change-requests?${query}` : '/staff-change-requests';
    return this.request(endpoint);
  }

  async claimChangeRequest(id) {
    return this.request(`/staff-change-requests/${id}/claim`, {
      method: 'PATCH',
    });
  }

  async resolveChangeRequest(id, data) {
    return this.request(`/staff-change-requests/${id}/resolve`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
  }

  async getChangeRequestLogs(id) {
    return this.request(`/staff-change-requests/${id}/logs`);
  }

  // Booking Notes endpoints
  async getBookingNotes(bookingId) {
    return this.request(`/bookings/${bookingId}/notes`);
  }

  async addBookingNote(bookingId, noteData) {
    return this.request(`/bookings/${bookingId}/notes`, {
      method: 'POST',
      body: JSON.stringify(noteData),
    });
  }

  async updateBookingNote(bookingId, noteId, noteData) {
    return this.request(`/bookings/${bookingId}/notes/${noteId}`, {
      method: 'PATCH',
      body: JSON.stringify(noteData),
    });
  }

  async deleteBookingNote(bookingId, noteId) {
    return this.request(`/bookings/${bookingId}/notes/${noteId}`, {
      method: 'DELETE',
    });
  }

  async hardDeleteBooking(bookingId, password) {
    return this.request(`/bookings/${bookingId}/hard-delete`, {
      method: 'DELETE',
      body: JSON.stringify({ password }),
    });
  }

  async getClientNotes(clientId, params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = query ? `/client/${clientId}/notes?${query}` : `/client/${clientId}/notes`;
    return this.request(endpoint);
  }

  async addClientNote(clientId, noteData) {
    return this.request(`/client/${clientId}/notes`, {
      method: 'POST',
      body: JSON.stringify(noteData),
    });
  }

  async updateClientNote(clientId, noteId, noteData) {
    return this.request(`/client/${clientId}/notes/${noteId}`, {
      method: 'PATCH',
      body: JSON.stringify(noteData),
    });
  }

  async deleteClientNote(clientId, noteId) {
    return this.request(`/client/${clientId}/notes/${noteId}`, {
      method: 'DELETE',
    });
  }

  // Client Payment Recording endpoints
  async recordClientPayment(clientId, paymentData, paymentSlipFile = null) {
    if (paymentSlipFile) {
      const formData = new FormData();
      formData.append('payment_slip', paymentSlipFile);
      const { allocations, ...rest } = paymentData;
      Object.entries(rest).forEach(([key, value]) => {
        if (value !== null && value !== undefined && value !== '') {
          formData.append(key, value);
        }
      });
      if (allocations) formData.append('allocations', JSON.stringify(allocations));
      return this.request(`/client-payments/${clientId}/record`, {
        method: 'POST',
        headers: { ...(this.token && { Authorization: `Bearer ${this.token}` }) },
        body: formData,
      });
    }
    return this.request(`/client-payments/${clientId}/record`, {
      method: 'POST',
      body: JSON.stringify(paymentData),
    });
  }

  // Where a payment of this amount would go: { amount, booking_id | quote_id | unsure }.
  async getClientPaymentPlan(clientId, params) {
    return this.request(`/client-payments/${clientId}/plan?${new URLSearchParams(params)}`);
  }

  async getClientPaymentRecords(clientId) {
    return this.request(`/client-payments/${clientId}`);
  }

  // Activity log endpoints
  async getActivityLog(params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = query ? `/activity-log?${query}` : '/activity-log';
    return this.request(endpoint);
  }

  async getActivityLogByActor(userId, params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = query ? `/activity-log/actor/${userId}?${query}` : `/activity-log/actor/${userId}`;
    return this.request(endpoint);
  }

  async getActivityLogByClient(clientId, params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = query ? `/activity-log/client/${clientId}?${query}` : `/activity-log/client/${clientId}`;
    return this.request(endpoint);
  }

  async getActivityLogByBooking(bookingId, params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = query ? `/activity-log/booking/${bookingId}?${query}` : `/activity-log/booking/${bookingId}`;
    return this.request(endpoint);
  }

  // Temporary shared "statement sent" ticks (Client Management list)
  async getStatementTicks() {
    return this.request('/statement-ticks');
  }

  async setStatementTick(clientProfileId, ticked) {
    return this.request(`/statement-ticks/${clientProfileId}`, {
      method: 'PUT',
      body: JSON.stringify({ ticked }),
    });
  }

  async resetStatementTicks() {
    return this.request('/statement-ticks', { method: 'DELETE' });
  }

  async getActivityLogByServiceRequest(requestId, params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = query ? `/activity-log/service-request/${requestId}?${query}` : `/activity-log/service-request/${requestId}`;
    return this.request(endpoint);
  }

  async getActivityLogByStaff(staffProfileId, params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = query ? `/activity-log/staff/${staffProfileId}?${query}` : `/activity-log/staff/${staffProfileId}`;
    return this.request(endpoint);
  }

  // Transactions endpoints
  async getAllTransactions(params = {}) {
    const query = new URLSearchParams(params).toString();
    const endpoint = query ? `/transactions?${query}` : '/transactions';
    return this.request(endpoint);
  }

  async getTransactionMeta() {
    return this.request('/transactions/meta');
  }

  async exportTransactionsPdf(params = {}) {
    const query = new URLSearchParams(params).toString();
    const url = `${this.baseURL}/transactions/export/pdf${query ? `?${query}` : ''}`;
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          ...(this.token && { Authorization: `Bearer ${this.token}` }),
        },
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.message || 'Transactions PDF download failed');
      }
      return await response.blob();
    } catch (error) {
      console.error('Transactions PDF Download Error:', error);
      throw error;
    }
  }

  async createManualTransaction(transactionData) {
    return this.request('/transactions/manual', {
      method: 'POST',
      body: JSON.stringify(transactionData),
    });
  }

  async getManualCategories() {
    return this.request('/transactions/manual-categories');
  }

  async createManualCategory(categoryData) {
    return this.request('/transactions/manual-categories', {
      method: 'POST',
      body: JSON.stringify(categoryData),
    });
  }

  // Permissions endpoints
  async getMyPermissions() {
    return this.request('/permissions/my-permissions');
  }

  async getPermissionsRegistry() {
    return this.request('/permissions/registry');
  }

  async getAdminUsers() {
    return this.request('/permissions/admin-users');
  }

  async getUserPermissions(userId) {
    return this.request(`/permissions/users/${userId}`);
  }

  async setUserPermissions(userId, permissions) {
    return this.request(`/permissions/users/${userId}`, {
      method: 'PUT',
      body: JSON.stringify({ permissions }),
    });
  }

  // Custom Roles endpoints
  async listCustomRoles() {
    return this.request('/custom-roles');
  }

  async getCustomRole(roleId) {
    return this.request(`/custom-roles/${roleId}`);
  }

  async createCustomRole(data) {
    return this.request('/custom-roles', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateCustomRole(roleId, data) {
    return this.request(`/custom-roles/${roleId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async deleteCustomRole(roleId) {
    return this.request(`/custom-roles/${roleId}`, { method: 'DELETE' });
  }

  // Internal Staff endpoints
  async listInternalStaff(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return this.request(`/internal-staff${qs ? `?${qs}` : ''}`);
  }

  async createInternalStaff(data) {
    return this.request('/internal-staff', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateInternalStaff(id, data) {
    return this.request(`/internal-staff/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async deleteInternalStaff(id) {
    return this.request(`/internal-staff/${id}`, {
      method: 'DELETE',
    });
  }

  async getInternalStaff(id) {
    return this.request(`/internal-staff/${id}`);
  }

  // Internal Staff Salary endpoints
  async listSalaryPresets() {
    return this.request('/internal-staff-salary/presets');
  }

  async createSalaryPreset(data) {
    return this.request('/internal-staff-salary/presets', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateSalaryPreset(id, data) {
    return this.request(`/internal-staff-salary/presets/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async deleteSalaryPreset(id) {
    return this.request(`/internal-staff-salary/presets/${id}`, {
      method: 'DELETE',
    });
  }

  async listSalarySheets(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return this.request(`/internal-staff-salary/sheets${qs ? `?${qs}` : ''}`);
  }

  async getInternalStaffSalaryProfile(staffId) {
    return this.request(`/internal-staff-salary/staff/${staffId}/profile`);
  }

  async getSalesAttribution(staffId, month) {
    return this.request(`/internal-staff-salary/staff/${staffId}/sales-attribution?month=${month}`);
  }

  async updateRegistrationCommission(assignmentId, amount) {
    return this.request(`/internal-staff-salary/registrations/${assignmentId}/commission`, {
      method: 'PUT',
      body: JSON.stringify({ amount }),
    });
  }

  async getSalesAttributionRange(staffId, params = {}) {
    const qs = new URLSearchParams(params).toString();
    return this.request(`/internal-staff-salary/staff/${staffId}/sales-attribution?${qs}`);
  }

  async getCoordinatorWork(staffId) {
    return this.request(`/internal-staff-salary/staff/${staffId}/coordinator-work`);
  }

  async getMyInternalStaffId() {
    return this.request('/internal-staff-salary/my-staff-id');
  }

  async createSalarySheet(staffId, month) {
    return this.request(`/internal-staff-salary/staff/${staffId}/sheets`, {
      method: 'POST',
      body: JSON.stringify({ month }),
    });
  }

  async getSalarySheet(sheetId) {
    return this.request(`/internal-staff-salary/sheets/${sheetId}`);
  }

  async updateSalarySheet(sheetId, data) {
    return this.request(`/internal-staff-salary/sheets/${sheetId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async previewSalarySheet(sheetId) {
    return this.request(`/internal-staff-salary/sheets/${sheetId}/preview`);
  }

  async bulkGenerateSalarySheets(month) {
    return this.request(`/internal-staff-salary/sheets/bulk-generate`, { method: 'POST', body: JSON.stringify({ month }) });
  }

  async bulkFinalizeSalarySheets(ids) {
    return this.request(`/internal-staff-salary/sheets/bulk-finalize`, { method: 'POST', body: JSON.stringify({ ids }) });
  }

  async bulkPaySalarySheets(ids) {
    return this.request(`/internal-staff-salary/sheets/bulk-paid`, { method: 'POST', body: JSON.stringify({ ids }) });
  }

  async reopenSalarySheet(sheetId) {
    return this.request(`/internal-staff-salary/sheets/${sheetId}/reopen`, { method: 'POST' });
  }

  async resendSalarySheet(sheetId) {
    return this.request(`/internal-staff-salary/sheets/${sheetId}/resend`, { method: 'POST' });
  }

  async cancelStaffAdvance(advanceId) {
    return this.request(`/internal-staff-salary/advances/${advanceId}`, { method: 'DELETE' });
  }

  async resetInternalStaffPassword(id, password) {
    return this.request(`/internal-staff/${id}/reset-password`, { method: 'POST', body: JSON.stringify({ password }) });
  }

  async finalizeSalarySheet(sheetId) {
    return this.request(`/internal-staff-salary/sheets/${sheetId}/finalize`, {
      method: 'POST',
    });
  }

  // Goals
  async listStaffGoals(staffId) {
    return this.request(`/internal-staff-salary/staff/${staffId}/goals`);
  }

  async createStaffGoal(staffId, data) {
    return this.request(`/internal-staff-salary/staff/${staffId}/goals`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateStaffGoal(goalId, data) {
    return this.request(`/internal-staff-salary/goals/${goalId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  // Performance tiers, summary & history
  async listPerformanceTiers() {
    return this.request('/internal-staff-salary/performance-tiers');
  }

  async upsertPerformanceTiers(tiers) {
    return this.request('/internal-staff-salary/performance-tiers', {
      method: 'PUT',
      body: JSON.stringify({ tiers }),
    });
  }

  async getPerformanceSummary(staffId, month) {
    return this.request(`/internal-staff-salary/staff/${staffId}/performance-summary?month=${month}`);
  }

  async getStaffPerformanceHistory(staffId) {
    return this.request(`/internal-staff-salary/staff/${staffId}/performance-history`);
  }

  // Advances
  async listStaffAdvances(staffId) {
    return this.request(`/internal-staff-salary/staff/${staffId}/advances`);
  }

  async giveStaffAdvance(staffId, data) {
    return this.request(`/internal-staff-salary/staff/${staffId}/advances`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // Device binding endpoints
  async assignDevice(userId, label) {
    return this.request('/devices/assign', {
      method: 'POST',
      body: JSON.stringify({ user_id: userId, label }),
    });
  }

  async activateDevice({ activation_code, device_id, password }) {
    return this.request('/devices/activate', {
      method: 'POST',
      body: JSON.stringify({ activation_code, device_id, password }),
    });
  }

  async revokeDevice(deviceRowId) {
    return this.request(`/devices/${deviceRowId}`, {
      method: 'DELETE',
    });
  }

  async listDevicesForUser(userId) {
    return this.request(`/devices/user/${userId}`);
  }

  async listAllSessions() {
    return this.request('/devices/sessions');
  }

  async forceLogoutSession(sessionId) {
    return this.request(`/devices/sessions/${sessionId}/force-logout`, {
      method: 'POST',
    });
  }

  async deviceLogout() {
    return this.request('/devices/logout', {
      method: 'POST',
    });
  }

  // ── Complaints ──────────────────────────────────────────────────────────────
  // Client portal
  async getComplaintLinkOptions() {
    return this.request('/complaints/link-options');
  }

  async createComplaint(formData) {
    return this.request('/complaints', { method: 'POST', body: formData });
  }

  async getMyComplaints(status = 'open', page = 1) {
    return this.request(`/complaints/mine?status=${status}&page=${page}`);
  }

  async getMyComplaint(code) {
    return this.request(`/complaints/mine/${encodeURIComponent(code)}`);
  }

  async replyToMyComplaint(code, formData) {
    return this.request(`/complaints/mine/${encodeURIComponent(code)}/messages`, { method: 'POST', body: formData });
  }

  async confirmMyComplaint(code) {
    return this.request(`/complaints/mine/${encodeURIComponent(code)}/confirm`, { method: 'POST' });
  }

  async reopenMyComplaint(code, reason) {
    return this.request(`/complaints/mine/${encodeURIComponent(code)}/reopen`, {
      method: 'POST', body: JSON.stringify({ reason }),
    });
  }

  // Admin
  async getComplaintSummary() {
    return this.request('/complaints/admin/summary');
  }

  async getAdminComplaints(params = {}) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v != null && v !== false)).toString();
    return this.request(`/complaints/admin${qs ? `?${qs}` : ''}`);
  }

  async getAdminComplaint(id) {
    return this.request(`/complaints/admin/${id}`);
  }

  async getAdminComplaintLinkOptions(clientId) {
    return this.request(`/complaints/admin/link-options/${clientId}`);
  }

  async createComplaintOnBehalf(formData) {
    return this.request('/complaints/admin', { method: 'POST', body: formData });
  }

  async assignComplaint(id, userId) {
    return this.request(`/complaints/admin/${id}/assign`, { method: 'PATCH', body: JSON.stringify({ user_id: userId }) });
  }

  async updateComplaint(id, data) {
    return this.request(`/complaints/admin/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
  }

  async addComplaintMessage(id, formData) {
    return this.request(`/complaints/admin/${id}/messages`, { method: 'POST', body: formData });
  }

  async escalateComplaint(id, toUserId, reason) {
    return this.request(`/complaints/admin/${id}/escalate`, { method: 'POST', body: JSON.stringify({ to_user_id: toUserId, reason }) });
  }

  async resolveComplaint(id, data) {
    return this.request(`/complaints/admin/${id}/resolve`, { method: 'POST', body: JSON.stringify(data) });
  }

  async rejectComplaint(id, data) {
    return this.request(`/complaints/admin/${id}/reject`, { method: 'POST', body: JSON.stringify(data) });
  }

  async addComplaintAction(id, data) {
    return this.request(`/complaints/admin/${id}/actions`, { method: 'POST', body: JSON.stringify(data) });
  }

  async giveGoodwillCredit(id, amount, note) {
    return this.request(`/complaints/admin/${id}/goodwill-credit`, { method: 'POST', body: JSON.stringify({ amount, note }) });
  }

  // kind: 'care' | 'internal'
  async getStaffComplaints(kind, staffId) {
    return this.request(`/complaints/admin/staff/${kind}/${staffId}`);
  }

  async issueStaffWarning(kind, staffId, data) {
    return this.request(`/complaints/admin/staff/${kind}/${staffId}/warnings`, { method: 'POST', body: JSON.stringify(data) });
  }

  async getComplaintSettings() {
    return this.request('/complaints/admin/settings');
  }

  async updateComplaintSettings(data) {
    return this.request('/complaints/admin/settings', { method: 'PUT', body: JSON.stringify(data) });
  }
}

// Create and export a singleton instance
const apiClient = new ApiClient();
export default apiClient;
export { ApiClient };