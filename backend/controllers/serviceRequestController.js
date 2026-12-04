const db = require('../config/db');
const { logActivity } = require('../utils/activityLogger');
const { sendSms } = require('../utils/sms');
const { sendServiceRequestConfirmed, sendCandidateProfile } = require('../utils/metaWhatsapp');
const { toE164, isValidPhone } = require('../utils/phone');
const { notifyNewServiceRequest } = require('../services/serviceRequestEmail');
const { sendOtp: sendWhatsAppOtp } = require('../utils/metaWhatsapp');
const { sendSmsOtp } = require('../utils/sms');
const identity = require('../services/serviceRequestIdentity');
const { userHasPermission } = require('../middleware/authMiddleware');
const shiftConversion = require('../services/shiftConversion');

const formatServiceType = (type) => {
    if (!type) return 'our services';
    return type.charAt(0).toUpperCase() + type.slice(1).toLowerCase();
};

const formatDate = (dateStr) => {
    if (!dateStr) return 'the requested date';
    return new Date(dateStr).toLocaleDateString('en-LK', { day: 'numeric', month: 'long', year: 'numeric' });
};

const sendServiceRequestNotifications = async (mobileNumber, payerName, serviceType, startDate) => {
    const formattedType = formatServiceType(serviceType);
    const formattedDate = formatDate(startDate);
    const smsBody = `Hi ${payerName},\n\nWe have received your service request for ${formattedType} on ${formattedDate}.\n\nOur team is reviewing your request and will get back to you with a quote shortly.\n\nThank you for choosing VCare Nursing.`;

    const [smsRes, waRes] = await Promise.allSettled([
        sendSms(mobileNumber, smsBody, 'service_request_confirmed'),
        sendServiceRequestConfirmed(mobileNumber, payerName, formattedType, formattedDate),
    ]);

    if (smsRes.status === 'rejected') console.error('[ServiceRequest] SMS failed:', smsRes.reason?.message);
    if (waRes.status === 'rejected')  console.error('[ServiceRequest] WhatsApp failed:', waRes.reason?.message);
};

// Staff may enter a request whose care already started, but not further back than this.
const MAX_BACKDATE_DAYS = 14;

// Returns an error message when `startDate` is more than MAX_BACKDATE_DAYS before today
// (Colombo date), otherwise null. An empty or malformed date is left to the existing checks.
async function startDateTooOldMessage(startDate) {
    const value = String(startDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const r = await db.query(
        `SELECT ($1::date < (NOW() AT TIME ZONE 'Asia/Colombo')::date - $2::int) AS too_old`,
        [value, MAX_BACKDATE_DAYS]
    );
    return r.rows[0].too_old
        ? `The start date can be at most ${MAX_BACKDATE_DAYS} days in the past.`
        : null;
}

function extractActorRole(role) {
    const raw = Array.isArray(role) ? role[0] : role;
    return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

async function getActorName(userId) {
    const result = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [userId]);
    return result.rows[0]?.full_name || 'Admin';
}

exports.submitServiceRequest = async (req, res) => {
    try {
        const {
            payer_name,
            patient_name,
            patient_age,
            patient_gender, // Care profile's own gender (MALE/FEMALE/OTHER)
            relationship, // This maps to relationship_to_client
            patient_condition,
            service_type,
            service_model, // New field: LIVE_IN, SHIFT_BASED, VISITING
            home_address,
            latitude,
            longitude,
            start_date,
            remarks,
            preferred_gender,
            preferred_staff_id,
            hospital_name,
            end_date
        } = req.body;

        if (end_date && start_date && String(end_date) <= String(start_date)) {
            return res.status(400).json({ message: 'The end date must be after the start date.' });
        }

        if (!isValidPhone(req.body.payer_mobile)) {
            return res.status(400).json({ message: 'Enter a valid mobile number.' });
        }
        const payer_mobile = toE164(req.body.payer_mobile);

        // 1. Which client does this request belong to?
        //  - Logged-in client: their own account, taken from the token (the typed number is ignored for identity).
        //  - Guest typing a number that already belongs to a client: only attached after the number is
        //    verified by OTP, so a returning client is never duplicated and nobody can file requests
        //    against someone else's account by typing their number.
        //  - Guest with an unknown number: a genuinely new client (client_id stays NULL).
        let clientId = null;
        const ownClient = await identity.findClientByUserId(req.user?.user_id);
        if (ownClient) {
            clientId = ownClient.client_profile_id;
        } else {
            const existing = await identity.findClientByMobile(payer_mobile);
            if (existing) {
                if (!identity.isVerifiedToken(req.body.verification_token, payer_mobile)) {
                    return res.status(409).json({
                        code: 'OTP_REQUIRED',
                        message: 'This mobile number is already registered with VCare. Please verify it with a code we send you, or log in, to continue.',
                    });
                }
                clientId = existing.client_profile_id;
            }
        }

        // 2. Insert into service_requests table
        const query = `
            INSERT INTO service_requests (
                client_id, 
                payer_name, 
                payer_mobile, 
                patient_name, 
                patient_age, 
                relationship_to_client, 
                patient_condition, 
                service_type, 
                service_model,
                location_address, 
                gps_coordinates, 
                start_date,
                remarks,
                preferred_gender,
                preferred_staff_id,
                gender,
                hospital_name,
                requested_end_date
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9::service_model_enum, $10,
                CASE WHEN $11::double precision IS NOT NULL AND $12::double precision IS NOT NULL
                     THEN point($12::double precision, $11::double precision)
                     ELSE NULL
                END,
                $13, $14, $15::gender_preference_enum, $16, $17::gender_enum, $18, $19
            )
            RETURNING *;
        `;

        const values = [
            clientId,           // $1
            payer_name,         // $2
            payer_mobile,       // $3
            patient_name,       // $4
            patient_age,        // $5
            relationship,       // $6
            patient_condition,  // $7
            service_type,       // $8
            service_model || 'SHIFT_BASED', // $9 (default to SHIFT_BASED if not provided)
            home_address,       // $10
            latitude ? parseFloat(latitude) : null,           // $11 - ensure numeric or null
            longitude ? parseFloat(longitude) : null,          // $12 - ensure numeric or null
            start_date,         // $13
            remarks,            // $14
            preferred_gender || 'ANY', // $15 (default to ANY if not provided)
            preferred_staff_id || null,  // $16 (optional preferred staff)
            patient_gender || null,  // $17 (care profile's own gender, optional)
            (hospital_name || '').trim() || null,  // $18 (Hospital Care: hospital the patient is admitted at)
            end_date || null  // $19 (optional requested end date)
        ];

        const result = await db.query(query, values);

        // Log the public submission as the first entry in the request's history (non-fatal)
        try {
            await logActivity({
                actorUserId: null,
                actorName: payer_name || 'Client',
                actorRole: 'CLIENT',
                actionType: 'SERVICE_REQUEST_CREATED',
                entityType: 'SERVICE_REQUEST',
                entityId: result.rows[0].request_id,
                details: {
                    service_request_code: result.rows[0].service_request_code,
                    payer_name,
                    payer_mobile,
                    patient_name,
                    service_type,
                    client_id: clientId,
                    proxy: false,
                    source: 'public_form',
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (public submit):', logErr.message);
        }

        // 3. Send SMS + WhatsApp confirmation (non-fatal)
        sendServiceRequestNotifications(payer_mobile, payer_name, service_type, start_date).catch(() => {});

        // 4. Email the configured team (non-fatal, never blocks the response)
        notifyNewServiceRequest(result.rows[0].request_id).catch(() => {});

        res.status(201).json({
            status: 'success',
            message: 'Service request submitted successfully',
            data: result.rows[0]
        });

    } catch (error) {
        console.error("Service Request Error:", error);
        res.status(500).json({ message: "Internal server error", error: error.message });
    }
};

// POST /api/service-requests/otp/send   { mobile_number }
// Only numbers that already belong to a client need a code, so this can't be used to text arbitrary numbers.
exports.sendRequestOtp = async (req, res) => {
    try {
        if (!isValidPhone(req.body.mobile_number)) {
            return res.status(400).json({ message: 'Enter a valid mobile number.' });
        }
        const mobile = toE164(req.body.mobile_number);
        if (!(await identity.findClientByMobile(mobile))) {
            return res.status(400).json({ message: 'This number does not need verification.' });
        }
        const issued = await identity.issueOtp(mobile);
        if (issued.retryAfter) {
            return res.status(429).json({ message: `Please wait ${issued.retryAfter} seconds before requesting a new code.` });
        }
        await Promise.allSettled([
            sendWhatsAppOtp(mobile, issued.code, 'otp_service_request'),
            sendSmsOtp(mobile, issued.code, 'otp_service_request'),
        ]);
        if (process.env.NODE_ENV !== 'production') console.log(`[DEV ONLY] Service request OTP for ${mobile}: ${issued.code}`);
        res.status(200).json({ status: 'success', message: 'A verification code has been sent to your mobile number.' });
    } catch (error) {
        console.error('Service request sendOtp error:', error);
        res.status(500).json({ message: 'Could not send the verification code. Please try again.' });
    }
};

// POST /api/service-requests/otp/verify   { mobile_number, otp_code }  ->  { verification_token }
exports.verifyRequestOtp = async (req, res) => {
    try {
        if (!isValidPhone(req.body.mobile_number)) {
            return res.status(400).json({ message: 'Enter a valid mobile number.' });
        }
        const result = await identity.checkOtp(toE164(req.body.mobile_number), req.body.otp_code);
        if (!result.ok) return res.status(result.status).json({ message: result.message });
        res.status(200).json({ status: 'success', verification_token: result.token });
    } catch (error) {
        console.error('Service request verifyOtp error:', error);
        res.status(500).json({ message: 'Could not verify the code. Please try again.' });
    }
};

// Admin Method to get all leads for the [🏠 HOME] tab
exports.getAllLeads = async (req, res) => {
    try {
        const result = await db.query(`
            SELECT sr.*,
                   CASE
                     WHEN EXISTS (
                       SELECT 1 FROM booking_staff_assignments bsa
                       WHERE bsa.booking_id = b.booking_id AND bsa.status <> 'CANCELLED'
                     ) THEN 'ACTIVE'
                     ELSE b.status
                   END AS booking_status,
                   b.booking_id,
                   q.total_amount AS quote_total_amount,
                   (SELECT COALESCE(SUM(amount_received), 0) FROM payment_tracking
                    WHERE quote_id = sr.active_quote_id AND status = 'VERIFIED') AS quote_total_paid,
                   coord.full_name AS coordinator_name,
                   entered_by.full_name AS entered_by_name,
                   cp.honorific AS client_honorific
            FROM service_requests sr
            LEFT JOIN internal_staff entered_by ON entered_by.id = sr.entered_by_staff_id
            LEFT JOIN client_profiles cp ON cp.client_profile_id = sr.client_id
            LEFT JOIN bookings b ON b.request_id = sr.request_id
            LEFT JOIN quotations q ON q.quote_id = sr.active_quote_id
            LEFT JOIN internal_staff coord ON coord.id = sr.coordinator_staff_id
            ORDER BY sr.created_at DESC
        `);
        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        res.status(500).json({ message: "Error fetching leads" });
    }
};

// Admin Method to get all requests with NEW_LEAD status
exports.getNewLeads = async (req, res) => {
    try {
        const result = await db.query(
            'SELECT * FROM service_requests WHERE status = $1 ORDER BY created_at DESC',
            ['NEW_LEAD']
        );
        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        res.status(500).json({ message: "Error fetching new leads" });
    }
};

// Admin Method to get service request by ID
exports.getServiceRequestById = async (req, res) => {
    try {
        const { id } = req.params;
        const result = await db.query(
            `SELECT sr.*, cp.client_code, cp.honorific AS client_honorific,
                    coord.full_name AS coordinator_name,
                    entered_by.full_name AS entered_by_name,
                    city.name AS city_name
             FROM service_requests sr
             LEFT JOIN internal_staff entered_by ON entered_by.id = sr.entered_by_staff_id
             LEFT JOIN client_profiles cp ON sr.client_id = cp.client_profile_id
             LEFT JOIN internal_staff coord ON coord.id = sr.coordinator_staff_id
             LEFT JOIN sl_cities city ON city.city_id = sr.city_id
             WHERE sr.request_id = $1`,
            [id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: "Service request not found" });
        }

        res.status(200).json({ status: 'success', data: result.rows[0] });
    } catch (error) {
        console.error("Error fetching service request:", error);
        res.status(500).json({ message: "Error fetching service request" });
    }
};

// Staff selectable as a request's salesperson: active internal staff holding a sales or coordinator role.
exports.getAssignableCoordinators = async (req, res) => {
    try {
        const result = await db.query(
            `SELECT s.id, s.full_name
             FROM internal_staff s
             WHERE s.status = 'Active'
               AND EXISTS (SELECT 1 FROM internal_staff_roles r WHERE r.staff_id = s.id AND (r.role = 'COORDINATOR' OR r.role ILIKE '%sales%'))
             ORDER BY s.full_name`
        );
        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        console.error('Error fetching coordinators:', error);
        res.status(500).json({ message: 'Error fetching coordinators' });
    }
};

// Admin: assign / change / clear the coordinator on a service request.
// Body: { coordinator_staff_id: <internal_staff.id> | null }. Only the request's own
// coordinator_staff_id changes - the client/patient profiles and any booking already created
// from the request keep their own coordinator.
exports.assignCoordinator = async (req, res) => {
    try {
        const { id } = req.params;
        const raw = req.body?.coordinator_staff_id;
        const newId = raw === undefined || raw === null || raw === '' ? null : String(raw);
        if (newId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(newId)) {
            return res.status(400).json({ message: 'Invalid salesperson.' });
        }

        const current = await db.query(
            `SELECT sr.request_id, sr.service_request_code, sr.coordinator_staff_id, cur.full_name AS current_name
             FROM service_requests sr
             LEFT JOIN internal_staff cur ON cur.id = sr.coordinator_staff_id
             WHERE sr.request_id = $1`,
            [id]
        );
        if (current.rows.length === 0) return res.status(404).json({ message: 'Service request not found' });
        const before = current.rows[0];

        let newName = null;
        if (newId) {
            const staff = await db.query(
                `SELECT s.id, s.full_name, s.status,
                        EXISTS (SELECT 1 FROM internal_staff_roles r WHERE r.staff_id = s.id AND (r.role = 'COORDINATOR' OR r.role ILIKE '%sales%')) AS is_coordinator
                 FROM internal_staff s WHERE s.id = $1`,
                [newId]
            );
            const row = staff.rows[0];
            if (!row) return res.status(404).json({ message: 'Salesperson not found.' });
            if (row.status !== 'Active') return res.status(400).json({ message: 'That staff member is not active.' });
            if (!row.is_coordinator) return res.status(400).json({ message: 'That staff member does not have a sales or coordinator role.' });
            newName = row.full_name;
        }

        if ((before.coordinator_staff_id || null) === newId) {
            return res.status(200).json({ status: 'success', message: 'No change.', data: { coordinator_staff_id: newId, coordinator_name: newName } });
        }

        // Once a salesperson is selected it is locked: changing or removing it needs the reassign permission.
        if (before.coordinator_staff_id && !(await userHasPermission(req.user, 'SERVICE_REQUEST_REASSIGN_SALESPERSON'))) {
            return res.status(403).json({ message: 'The salesperson is already selected and can only be reassigned by a super admin.' });
        }
        if (!before.coordinator_staff_id && !newId) {
            return res.status(400).json({ message: 'Select a salesperson.' });
        }

        await db.query('UPDATE service_requests SET coordinator_staff_id = $1 WHERE request_id = $2', [newId, id]);

        try {
            const actorName = await getActorName(req.user.user_id);
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: extractActorRole(req.user.role),
                actionType: 'SERVICE_REQUEST_COORDINATOR_CHANGED',
                entityType: 'SERVICE_REQUEST',
                entityId: id,
                details: {
                    service_request_code: before.service_request_code,
                    from: before.current_name || null,
                    to: newName,
                },
            });
        } catch (logErr) {
            console.error('Activity log failed (coordinator change):', logErr.message);
        }

        res.status(200).json({
            status: 'success',
            message: newName ? `Salesperson set to ${newName}.` : 'Salesperson removed.',
            data: { coordinator_staff_id: newId, coordinator_name: newName },
        });
    } catch (error) {
        console.error('Error assigning salesperson:', error);
        res.status(500).json({ message: 'Error assigning salesperson' });
    }
};

exports.getPendingLeads = async (req, res) => {
    try {
        const result = await db.query(
            'SELECT * FROM service_requests WHERE status = $1 ORDER BY created_at DESC',
            ['PENDING']
        );
        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        res.status(500).json({ message: "Error fetching new leads" });
    }
};

// Admin Method to update service request status
exports.updateServiceRequestStatus = async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body;

        const prev = await db.query('SELECT status FROM service_requests WHERE request_id = $1', [id]);

        const result = await db.query(
            'UPDATE service_requests SET status = $1 WHERE request_id = $2 RETURNING *',
            [status, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: "Service request not found" });
        }

        if ((prev.rows[0]?.status || null) !== status) {
            try {
                const actorName = await getActorName(req.user.user_id);
                await logActivity({
                    actorUserId: req.user.user_id,
                    actorName,
                    actorRole: extractActorRole(req.user.role),
                    actionType: 'SERVICE_REQUEST_STATUS_CHANGED',
                    entityType: 'SERVICE_REQUEST',
                    entityId: id,
                    details: {
                        service_request_code: result.rows[0].service_request_code,
                        from: prev.rows[0]?.status || null,
                        to: status,
                    },
                });
            } catch (logErr) {
                console.error('Activity log failed (status change):', logErr.message);
            }
        }

        res.status(200).json({ 
            status: 'success', 
            message: `Service request status updated to ${status}`,
            data: result.rows[0] 
        });
    } catch (error) {
        console.error("Error updating service request status:", error);
        res.status(500).json({ message: "Error updating service request status" });
    }
};

// Admin Method to manually create a service request
exports.createServiceRequest = async (req, res) => {
    const {
        client_id,
        patient_id,
        payer_name,
        payer_email, // New-client mode only: client's own email
        payer_gender, // New-client mode only: client's own gender (MALE/FEMALE/OTHER)
        client_type, // New-client mode only: INDIVIDUAL/FAMILY/CORPORATE_PROXY
        company_name, // New-client mode only: required when client_type is CORPORATE_PROXY
        honorific, // New-client mode only: Mr./Mrs./Dr./etc.
        patient_name,
        patient_honorific, // Care profile's optional honorific (Mr./Mrs./Dr./etc.)
        patient_age,
        patient_gender, // Care profile's own gender (MALE/FEMALE/OTHER)
        relationship_to_client,
        patient_condition,
        emergency_contact_name, // Care profile's emergency contact(s); multiple contacts " | "-joined
        emergency_contact_number,
        service_type,
        service_model,
        location_address,
        latitude,
        longitude,
        start_date,
        remarks,
        preferred_gender,
        preferred_staff_id,
        status,
        // 'REASSIGN' | 'KEEP' — only meaningful when client_id already has a
        // different coordinator_staff_id than the caller (see the coordinator-
        // lock warning in the proxy service request drawer). Defaults to
        // REASSIGN when omitted (e.g. brand-new client, no conflict possible).
        coordinator_action
    } = req.body;
    const rawPayerMobile = req.body.payer_mobile;

    try {
        // Validate required fields
        if (!payer_name || !rawPayerMobile || !patient_name || !patient_age || !service_type) {
            return res.status(400).json({
                status: 'error',
                message: 'Missing required fields: payer_name, payer_mobile, patient_name, patient_age, service_type'
            });
        }
        if (!isValidPhone(rawPayerMobile)) {
            return res.status(400).json({
                status: 'error',
                message: 'Enter a valid mobile number.'
            });
        }
        const payer_mobile = toE164(rawPayerMobile);

        // Validate service_model
        const validServiceModels = ['LIVE_IN', 'SHIFT_BASED', 'VISITING'];
        const finalServiceModel = service_model || 'SHIFT_BASED';
        
        if (!validServiceModels.includes(finalServiceModel)) {
            return res.status(400).json({
                status: 'error',
                message: 'Invalid service model. Must be one of: LIVE_IN, SHIFT_BASED, VISITING'
            });
        }

        // A backdated start is allowed (care that began before the request was entered),
        // but only a short way back.
        const startDateError = await startDateTooOldMessage(start_date);
        if (startDateError) {
            return res.status(400).json({ status: 'error', message: startDateError });
        }

        // Validate preferred_gender
        const validGenders = ['MALE', 'FEMALE', 'ANY'];
        const finalPreferredGender = preferred_gender || 'ANY';
        
        if (!validGenders.includes(finalPreferredGender.toUpperCase())) {
            return res.status(400).json({
                status: 'error',
                message: 'Invalid preferred gender. Must be MALE, FEMALE, or ANY'
            });
        }

        // Validate status
        const validStatuses = ['NEW_LEAD', 'PENDING', 'CONFIRMED', 'ASSIGNED', 'COMPLETED', 'CANCELLED'];
        const finalStatus = status || 'NEW_LEAD';
        
        if (!validStatuses.includes(finalStatus)) {
            return res.status(400).json({
                status: 'error',
                message: 'Invalid status. Must be one of: NEW_LEAD, PENDING, CONFIRMED, ASSIGNED, COMPLETED, CANCELLED'
            });
        }

        // Validate patient age
        if (isNaN(patient_age) || patient_age <= 0) {
            return res.status(400).json({
                status: 'error',
                message: 'Patient age must be a positive number'
            });
        }

        // Care profile honorific (optional): normalise, and reject one that contradicts the gender.
        const { normalizeHonorific, genderForHonorific, HONORIFICS } = require('../utils/honorific');
        const patientHonorificCheck = normalizeHonorific(patient_honorific);
        if (!patientHonorificCheck.valid) {
            return res.status(400).json({
                status: 'error',
                message: `Care profile honorific must be one of: ${HONORIFICS.join(', ')}.`
            });
        }
        const finalPatientHonorific = patientHonorificCheck.value;
        const impliedPatientGender = genderForHonorific(finalPatientHonorific);
        if (impliedPatientGender && patient_gender && patient_gender !== impliedPatientGender) {
            return res.status(400).json({
                status: 'error',
                message: `${finalPatientHonorific} does not match the selected care profile gender.`
            });
        }

        // Validate coordinates if provided
        let finalLatitude = null;
        let finalLongitude = null;
        
        if (latitude && longitude) {
            finalLatitude = parseFloat(latitude);
            finalLongitude = parseFloat(longitude);
            
            if (isNaN(finalLatitude) || isNaN(finalLongitude)) {
                return res.status(400).json({
                    status: 'error',
                    message: 'Latitude and longitude must be valid numbers'
                });
            }
        }

        // Validate client_type (only meaningful when registering a brand-new client, i.e. no client_id)
        const validClientTypes = ['INDIVIDUAL', 'FAMILY', 'CORPORATE_PROXY'];
        const finalClientType = client_type || 'INDIVIDUAL';
        if (!validClientTypes.includes(finalClientType)) {
            return res.status(400).json({
                status: 'error',
                message: 'Invalid client type. Must be one of: INDIVIDUAL, FAMILY, CORPORATE_PROXY'
            });
        }

        // Coordinator locking (proxy mode only — see requireOwnCoordinatorRecord
        // in middleware/authMiddleware.js): whoever's creating this request
        // becomes its sole coordinator. If it's for an existing client who
        // already has a different coordinator, the frontend must have already
        // asked the admin to choose REASSIGN (take over as coordinator) or
        // KEEP (leave the existing coordinator as owner of both the client and
        // this new request).
        let coordinatorStaffId = null;
        const callerStaffRes = await db.query(`SELECT id FROM internal_staff WHERE user_id = $1`, [req.user.user_id]);
        const callerStaffId = callerStaffRes.rows[0]?.id || null;

        if (callerStaffId && client_id) {
            const clientRes = await db.query(`SELECT coordinator_staff_id FROM client_profiles WHERE client_profile_id = $1`, [client_id]);
            const existingCoordinatorId = clientRes.rows[0]?.coordinator_staff_id || null;

            if (!existingCoordinatorId) {
                // First time this client gets a coordinator — no conflict.
                await db.query(`UPDATE client_profiles SET coordinator_staff_id = $1 WHERE client_profile_id = $2`, [callerStaffId, client_id]);
                await db.query(`UPDATE patient_profiles SET coordinator_staff_id = $1 WHERE client_id = $2 AND coordinator_staff_id IS NULL`, [callerStaffId, client_id]);
                coordinatorStaffId = callerStaffId;
            } else if (existingCoordinatorId === callerStaffId) {
                coordinatorStaffId = callerStaffId;
            } else if (coordinator_action !== 'REASSIGN' || !(await userHasPermission(req.user, 'SERVICE_REQUEST_REASSIGN_SALESPERSON'))) {
                // The client's salesperson stays; taking over needs the reassign permission.
                coordinatorStaffId = existingCoordinatorId;
            } else {
                // REASSIGN (or unspecified, defaulting to reassign for safety —
                // frontend always presents the choice on a real mismatch).
                await db.query(`UPDATE client_profiles SET coordinator_staff_id = $1 WHERE client_profile_id = $2`, [callerStaffId, client_id]);
                await db.query(`UPDATE patient_profiles SET coordinator_staff_id = $1 WHERE client_id = $2`, [callerStaffId, client_id]);
                coordinatorStaffId = callerStaffId;
            }
        } else if (callerStaffId) {
            // Brand-new client registered in this same request — no conflict possible.
            coordinatorStaffId = callerStaffId;
        }

        // Insert new service request
        const insertQuery = `
            INSERT INTO service_requests (
                client_id,
                patient_id,
                payer_name,
                payer_mobile,
                payer_email,
                payer_gender,
                client_type,
                company_name,
                honorific,
                patient_name,
                patient_age,
                relationship_to_client,
                patient_condition,
                emergency_contact_name,
                emergency_contact_number,
                service_type,
                service_model,
                location_address,
                gps_coordinates,
                start_date,
                remarks,
                preferred_gender,
                preferred_staff_id,
                status,
                gender,
                coordinator_staff_id,
                patient_honorific,
                entered_by_staff_id,
                entered_via,
                created_at
            ) VALUES (
                $1, $2, $3, $4, $5, $6::gender_enum, $7::client_type_enum, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::service_model_enum, $18,
                CASE WHEN $19::double precision IS NOT NULL AND $20::double precision IS NOT NULL
                     THEN point($20::double precision, $19::double precision)
                     ELSE NULL
                END,
                $21, $22, $23::gender_preference_enum, $24, $25, $26::gender_enum, $27, $28, $29, 'PROXY', NOW()
            )
            RETURNING
                request_id,
                client_id,
                patient_id,
                payer_name,
                payer_mobile,
                payer_email,
                payer_gender,
                client_type,
                company_name,
                honorific,
                patient_name,
                patient_age,
                relationship_to_client,
                patient_condition,
                emergency_contact_name,
                emergency_contact_number,
                service_type,
                service_model,
                location_address,
                gps_coordinates,
                start_date,
                remarks,
                preferred_gender,
                preferred_staff_id,
                status,
                gender,
                coordinator_staff_id,
                patient_honorific,
                created_at
        `;

        const insertValues = [
            client_id || null,
            patient_id || null,
            payer_name,
            payer_mobile,
            payer_email || null,
            payer_gender || null,
            finalClientType,
            company_name || null,
            honorific || null,
            patient_name,
            parseInt(patient_age),
            relationship_to_client || null,
            patient_condition || null,
            emergency_contact_name || null,
            emergency_contact_number || null,
            service_type,
            finalServiceModel,
            location_address || null,
            finalLatitude,
            finalLongitude,
            start_date || null,
            remarks || null,
            finalPreferredGender.toUpperCase(),
            preferred_staff_id || null,
            finalStatus,
            patient_gender || null,
            coordinatorStaffId,
            finalPatientHonorific,
            callerStaffId
        ];

        const result = await db.query(insertQuery, insertValues);
        const newRequest = result.rows[0];

        // An existing care profile may have no honorific on file (or a different one): record what
        // the admin entered on it now. Left untouched when the admin entered none.
        if (patient_id && finalPatientHonorific) {
            await db.query(
                `UPDATE patient_profiles SET honorific = $1, gender = COALESCE($2::gender_enum, gender) WHERE patient_id = $3`,
                [finalPatientHonorific, impliedPatientGender, patient_id]
            );
        }

        if (coordinatorStaffId && patient_id) {
            await db.query(`UPDATE patient_profiles SET coordinator_staff_id = COALESCE(coordinator_staff_id, $1) WHERE patient_id = $2`, [coordinatorStaffId, patient_id]);
        }

        // Log activity (non-fatal)
        try {
            const actorName = await getActorName(req.user.user_id);
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: extractActorRole(req.user.role),
                actionType: 'SERVICE_REQUEST_CREATED',
                entityType: 'SERVICE_REQUEST',
                entityId: newRequest.request_id,
                details: {
                    payer_name,
                    payer_mobile,
                    patient_name,
                    service_type,
                    client_id: client_id || null,
                    proxy: true
                }
            });
        } catch (logErr) {
            console.error('Activity log error (non-fatal):', logErr);
        }

        // Send SMS + WhatsApp confirmation (non-fatal)
        sendServiceRequestNotifications(payer_mobile, payer_name, service_type, start_date).catch(() => {});

        // Email the configured team, naming the internal member who created it (non-fatal)
        (async () => {
            let creatorName = null;
            if (callerStaffId) {
                const r = await db.query(`SELECT full_name FROM internal_staff WHERE id = $1`, [callerStaffId]);
                creatorName = r.rows[0]?.full_name || null;
            }
            if (!creatorName) creatorName = await getActorName(req.user.user_id);
            await notifyNewServiceRequest(newRequest.request_id, { type: 'STAFF', name: creatorName });
        })().catch(() => {});

        res.status(201).json({
            status: 'success',
            message: 'Service request created successfully',
            data: newRequest
        });

    } catch (error) {
        console.error('Create Service Request Error:', error);
        
        // Handle specific database errors
        if (error.code === '23503') {
            return res.status(400).json({
                status: 'error',
                message: 'Foreign key violation: client_id or preferred_staff_id does not exist'
            });
        }

        if (error.code === '23505') {
            return res.status(400).json({
                status: 'error',
                message: 'Duplicate entry: service request already exists'
            });
        }

        if (error.code === '23514') {
            return res.status(400).json({
                status: 'error',
                message: 'Check constraint violation: Invalid value for enum field'
            });
        }

        res.status(500).json({
            status: 'error',
            message: 'Server error while creating service request'
        });
    }
};

// Client-specific methods

exports.getClientServiceRequests = async (req, res) => {
    try {
        const { client_id } = req.params;
        
        const result = await db.query(`
            SELECT sr.*, 
                   NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
                   u.mobile_number as client_mobile,
                   coord.full_name AS coordinator_name,
                   entered_by.full_name AS entered_by_name,
                   b.booking_id, b.booking_code
            FROM service_requests sr
            LEFT JOIN client_profiles cp ON sr.client_id = cp.client_profile_id
            LEFT JOIN users u ON cp.user_id = u.user_id
            LEFT JOIN internal_staff coord ON coord.id = sr.coordinator_staff_id
            LEFT JOIN internal_staff entered_by ON entered_by.id = sr.entered_by_staff_id
            LEFT JOIN bookings b ON b.request_id = sr.request_id
            WHERE sr.client_id = $1
            ORDER BY sr.created_at DESC
        `, [client_id]);

        res.status(200).json({
            status: 'success',
            data: result.rows
        });
    } catch (error) {
        console.error('Error fetching client service requests:', error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to fetch service requests'
        });
    }
};

exports.getClientServiceRequestsWithQuotes = async (req, res) => {
    try {
        const { client_id } = req.params;
        
        const result = await db.query(`
            SELECT sr.*, 
                   NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
                   u.mobile_number as client_mobile,
                   q.estimate_number,
                   q.daily_rate,
                   q.qty_days,
                   q.transport_fee,
                   q.registration_fee,
                   q.sub_total,
                   q.total_amount,
                   q.created_at as quote_created_at,
                   q.status as quote_status
            FROM service_requests sr
            LEFT JOIN client_profiles cp ON sr.client_id = cp.client_profile_id
            LEFT JOIN users u ON cp.user_id = u.user_id
            LEFT JOIN quotations q ON sr.request_id = q.request_id
            WHERE sr.client_id = $1
            ORDER BY sr.created_at DESC
        `, [client_id]);

        res.status(200).json({
            status: 'success',
            data: result.rows
        });
    } catch (error) {
        console.error('Error fetching client service requests with quotes:', error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to fetch service requests with quotes'
        });
    }
};

// Data for the "set up shifts" popup shown when converting a staffed booking.
exports.getShiftSetup = async (req, res) => {
    try {
        const bookingRes = await db.query(
            'SELECT booking_id, booking_code, status, daily_rate, shift_rate FROM bookings WHERE request_id = $1 LIMIT 1',
            [req.params.id]
        );
        const booking = bookingRes.rows[0];
        if (!booking) return res.status(404).json({ status: 'error', message: 'No booking found for this request' });
        const current_staff = await shiftConversion.getCurrentAssignments(db, booking.booking_id);
        res.status(200).json({ status: 'success', data: { booking, current_staff } });
    } catch (error) {
        console.error('Get Shift Setup Error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to load shift setup' });
    }
};

exports.updateServiceRequest = async (req, res) => {
    const { id } = req.params;
    const {
        payer_name,
        patient_name,
        patient_age,
        relationship_to_client,
        patient_condition,
        service_type,
        service_model,
        location_address,
        start_date,
        remarks,
        preferred_gender,
        hospital_name,
        status
    } = req.body;

    if (req.body.payer_mobile && !isValidPhone(req.body.payer_mobile)) {
        return res.status(400).json({ status: 'error', message: 'Enter a valid mobile number.' });
    }
    const payer_mobile = req.body.payer_mobile ? toE164(req.body.payer_mobile) : undefined;

    try {
        const existing = await db.query('SELECT * FROM service_requests WHERE request_id = $1', [id]);
        if (existing.rows.length === 0) {
            return res.status(404).json({ status: 'error', message: 'Service request not found' });
        }
        const old = existing.rows[0];

        // ── Client / care-profile fields that may not have come in with the request ──
        // Absent = unchanged, empty = cleared. The client-identity fields (honorific, gender,
        // type, company, email, city) belong to the client's profile once the request is linked
        // to an existing client, so they are ignored then.
        const has = (k) => req.body[k] !== undefined;
        const clean = (k) => (has(k) ? (String(req.body[k] ?? '').trim() || null) : old[k]);
        const linkedClient = !!old.client_id;
        const GENDERS = ['MALE', 'FEMALE', 'OTHER'];
        const bad = (message) => { const e = new Error(message); e.statusCode = 400; return e; };
        const enumOrNull = (k) => {
            const v = clean(k);
            if (v === null) return null;
            const up = String(v).toUpperCase();
            if (!GENDERS.includes(up)) throw bad('Gender must be Male, Female or Other.');
            return up;
        };
        let identity;
        try {
            const clientType = !linkedClient && has('client_type') ? String(req.body.client_type || 'INDIVIDUAL') : (old.client_type || 'INDIVIDUAL');
            if (!['INDIVIDUAL', 'FAMILY', 'CORPORATE_PROXY'].includes(clientType)) throw bad('Invalid client type.');
            const company = linkedClient ? old.company_name : (clientType === 'CORPORATE_PROXY' ? clean('company_name') : null);
            if (!linkedClient && clientType === 'CORPORATE_PROXY' && !company) throw bad('Company name is required for a corporate client.');
            const email = linkedClient ? old.payer_email : clean('payer_email');
            if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Enter a valid email address.');
            let cityId = old.city_id;
            if (!linkedClient && has('city_id')) {
                cityId = req.body.city_id === '' || req.body.city_id === null ? null : parseInt(req.body.city_id, 10);
                if (cityId !== null) {
                    const c = Number.isNaN(cityId) ? { rows: [] } : await db.query('SELECT 1 FROM sl_cities WHERE city_id = $1', [cityId]);
                    if (c.rows.length === 0) throw bad('Select a valid city.');
                }
            }
            const newStart = has('start_date') ? (req.body.start_date || null) : old.start_date;
            const newEnd = has('requested_end_date') ? (req.body.requested_end_date || null) : old.requested_end_date;
            // pg returns DATE columns as local-midnight Dates; compare calendar days, not strings of Dates.
            const day = (v) => (v instanceof Date
                ? [v.getFullYear(), String(v.getMonth() + 1).padStart(2, '0'), String(v.getDate()).padStart(2, '0')].join('-')
                : String(v).slice(0, 10));
            if (newStart && newEnd && day(newEnd) <= day(newStart)) throw bad('The end date must be after the start date.');
            // Only checked when the start date is actually being changed, so an older
            // request can still be edited without touching its date.
            if (has('start_date') && newStart && (!old.start_date || day(newStart) !== day(old.start_date))) {
                const startDateError = await startDateTooOldMessage(newStart);
                if (startDateError) throw bad(startDateError);
            }
            identity = {
                honorific: linkedClient ? old.honorific : clean('honorific'),
                payer_gender: linkedClient ? old.payer_gender : enumOrNull('payer_gender'),
                client_type: clientType,
                company_name: company,
                payer_email: email,
                city_id: cityId,
                gender: enumOrNull('gender'),
                emergency_contact_name: clean('emergency_contact_name'),
                emergency_contact_number: clean('emergency_contact_number'),
                requested_end_date: newEnd,
            };
        } catch (validationErr) {
            if (validationErr.statusCode) {
                return res.status(validationErr.statusCode).json({ status: 'error', message: validationErr.message });
            }
            throw validationErr;
        }

        // ── Service model change on a request that already has a booking ──
        let conversionBooking = null;
        if (service_model && service_model !== old.service_model) {
            const linked = await db.query('SELECT booking_id, service_model FROM bookings WHERE request_id = $1', [id]);
            for (const b of linked.rows) {
                if (b.service_model === service_model) continue;
                if (!(await shiftConversion.needsShiftSetup(db, b.booking_id))) continue;
                const toLiveIn = b.service_model === 'SHIFT_BASED';
                if (toLiveIn && service_model !== 'LIVE_IN') {
                    return res.status(409).json({ status: 'error', message: 'A staffed or invoiced Shift-based booking can only be changed to Live-in.' });
                }
                if (!toLiveIn && service_model !== 'SHIFT_BASED') continue;
                if (toLiveIn ? !req.body.live_in_setup : !req.body.shift_setup) {
                    return res.status(409).json({
                        status: 'error',
                        code: toLiveIn ? 'LIVE_IN_SETUP_REQUIRED' : 'SHIFT_SETUP_REQUIRED',
                        message: toLiveIn ? 'This conversion requires Live-in details.' : 'This conversion requires shifts to be made.',
                    });
                }
                if (!(await userHasPermission(req.user, 'ASSIGNMENT_ASSIGN'))) {
                    return res.status(403).json({ status: 'error', message: 'Permission Denied: you need the staff assignment permission to convert this booking.' });
                }
                conversionBooking = b;
            }
        }

        // The request, the booking and its shifts change together or not at all.
        const client = await db.pool.connect();
        let result;
        try {
        await client.query('BEGIN');
        if (conversionBooking) {
            if (conversionBooking.service_model === 'SHIFT_BASED') {
                await shiftConversion.convertToLiveIn(client, {
                    booking_id: conversionBooking.booking_id,
                    setup: req.body.live_in_setup,
                });
            } else {
                await shiftConversion.convertToShiftBased(client, {
                    booking_id: conversionBooking.booking_id,
                    setup: req.body.shift_setup,
                    userId: req.user.user_id,
                });
            }
        }

        result = await client.query(
            `UPDATE service_requests SET
                payer_name = COALESCE($1, payer_name),
                payer_mobile = COALESCE($2, payer_mobile),
                patient_name = COALESCE($3, patient_name),
                patient_age = COALESCE($4, patient_age),
                relationship_to_client = $5,
                patient_condition = $6,
                service_type = COALESCE($7, service_type),
                service_model = COALESCE($8::service_model_enum, service_model),
                location_address = $9,
                start_date = $10,
                remarks = $11,
                preferred_gender = COALESCE($12::gender_preference_enum, preferred_gender),
                status = COALESCE($13, status),
                hospital_name = $14,
                honorific = $16,
                payer_gender = $17::gender_enum,
                client_type = $18::client_type_enum,
                company_name = $19,
                payer_email = $20,
                city_id = $21,
                gender = $22::gender_enum,
                emergency_contact_name = $23,
                emergency_contact_number = $24,
                requested_end_date = $25
             WHERE request_id = $15
             RETURNING *`,
            [
                payer_name || null,
                payer_mobile || null,
                patient_name || null,
                // An empty age field arrives as '' — parseInt('') is NaN, which Postgres rejects.
                Number.isFinite(parseInt(patient_age, 10)) ? parseInt(patient_age, 10) : null,
                relationship_to_client !== undefined ? relationship_to_client : old.relationship_to_client,
                patient_condition !== undefined ? patient_condition : old.patient_condition,
                service_type || null,
                service_model || null,
                location_address !== undefined ? location_address : old.location_address,
                start_date !== undefined ? (start_date || null) : old.start_date,
                remarks !== undefined ? remarks : old.remarks,
                preferred_gender || null,
                status || null,
                hospital_name !== undefined ? ((hospital_name || '').trim() || null) : old.hospital_name,
                id,
                identity.honorific,
                identity.payer_gender,
                identity.client_type,
                identity.company_name,
                identity.payer_email,
                identity.city_id,
                identity.gender,
                identity.emergency_contact_name,
                identity.emergency_contact_number,
                identity.requested_end_date
            ]
        );

        const newServiceModel = result.rows[0].service_model;
        if (newServiceModel && newServiceModel !== old.service_model) {
            await client.query(
                `UPDATE bookings SET service_model = $1::service_model_enum WHERE request_id = $2`,
                [newServiceModel, id]
            );
        }
        await client.query('COMMIT');
        } catch (txErr) {
            await client.query('ROLLBACK');
            if (txErr.statusCode) {
                return res.status(txErr.statusCode).json({ status: 'error', message: txErr.message });
            }
            throw txErr;
        } finally {
            client.release();
        }

        const changes = {};
        const fields = [
            'payer_name', 'payer_mobile', 'patient_name', 'patient_age',
            'relationship_to_client', 'patient_condition', 'service_type',
            'service_model', 'location_address', 'start_date', 'remarks',
            'preferred_gender', 'hospital_name', 'status',
            'honorific', 'payer_gender', 'client_type', 'company_name', 'payer_email', 'city_id',
            'gender', 'emergency_contact_name', 'emergency_contact_number', 'requested_end_date'
        ];
        for (const field of fields) {
            const oldVal = String(old[field] ?? '');
            const newVal = String(result.rows[0][field] ?? '');
            if (oldVal !== newVal) {
                changes[field] = { from: old[field], to: result.rows[0][field] };
            }
        }

        try {
            const actorName = await getActorName(req.user.user_id);
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: extractActorRole(req.user.role),
                actionType: 'SERVICE_REQUEST_UPDATED',
                entityType: 'SERVICE_REQUEST',
                entityId: id,
                details: {
                    request_id: id,
                    payer_name: result.rows[0].payer_name,
                    changes
                }
            });
        } catch (logErr) {
            console.error('Activity log error:', logErr);
        }

        res.status(200).json({ status: 'success', data: result.rows[0] });
    } catch (error) {
        console.error('Update Service Request Error:', error);
        res.status(500).json({ status: 'error', message: 'Failed to update service request' });
    }
};

exports.getClientServiceRequestsWithPayments = async (req, res) => {
    try {
        const { client_id } = req.params;
        
        const result = await db.query(`
            SELECT sr.*, 
                   NULLIF(CONCAT_WS(' ', NULLIF(cp.honorific, ''), cp.full_name), '') AS client_name,
                   u.mobile_number as client_mobile,
                   ps.slip_id,
                   ps.slip_url,
                   ps.verified_at,
                   ps.created_at as payment_uploaded_at,
                   q.estimate_number,
                   q.total_amount
            FROM service_requests sr
            LEFT JOIN client_profiles cp ON sr.client_id = cp.client_profile_id
            LEFT JOIN users u ON cp.user_id = u.user_id
            LEFT JOIN quotations q ON sr.request_id = q.request_id
            LEFT JOIN payment_slips ps ON q.quote_id = ps.quote_id
            WHERE sr.client_id = $1
            ORDER BY sr.created_at DESC
        `, [client_id]);

        res.status(200).json({
            status: 'success',
            data: result.rows
        });
    } catch (error) {
        console.error('Error fetching client service requests with payments:', error);
        res.status(500).json({
            status: 'error',
            message: 'Failed to fetch service requests with payments'
        });
    }
};

// List staff profiles already sent to the client as candidates for a service request.
exports.getSentCandidates = async (req, res) => {
    const { id } = req.params;
    try {
        const result = await db.query(
            `SELECT staff_profile_id, sent_at FROM service_request_sent_candidates WHERE request_id = $1`,
            [id]
        );
        res.status(200).json({ status: 'success', data: result.rows });
    } catch (error) {
        console.error('Error fetching sent candidates:', error);
        res.status(500).json({ status: 'error', message: 'Failed to fetch sent candidates' });
    }
};

// Send a staff member's profile to the client as a candidate for a service request, via WhatsApp.
// A given staff profile can be sent only once per service request (enforced by a UNIQUE constraint).
exports.sendCandidateProfile = async (req, res) => {
    const { id } = req.params; // service request id
    const { staff_profile_id } = req.body;

    if (!staff_profile_id) {
        return res.status(400).json({ status: 'error', message: 'staff_profile_id is required' });
    }

    try {
        const srRes = await db.query(
            `SELECT request_id, payer_name, payer_mobile, patient_name FROM service_requests WHERE request_id = $1`,
            [id]
        );
        if (!srRes.rows.length) {
            return res.status(404).json({ status: 'error', message: 'Service request not found' });
        }
        const sr = srRes.rows[0];

        if (!sr.payer_mobile) {
            return res.status(400).json({ status: 'error', message: 'This service request has no client mobile number on file.' });
        }

        const staffRes = await db.query(
            `SELECT staff_profile_id, full_name, designation, profile_picture_url FROM staff_profiles WHERE staff_profile_id = $1`,
            [staff_profile_id]
        );
        if (!staffRes.rows.length) {
            return res.status(404).json({ status: 'error', message: 'Staff profile not found' });
        }
        const staff = staffRes.rows[0];

        // Enforce one-time send per (service request, staff) before hitting WhatsApp.
        const dup = await db.query(
            `SELECT 1 FROM service_request_sent_candidates WHERE request_id = $1 AND staff_profile_id = $2`,
            [id, staff_profile_id]
        );
        if (dup.rows.length) {
            return res.status(409).json({ status: 'error', message: `${staff.full_name}'s profile has already been sent to this client for this request.` });
        }

        // The template's "View Profile" button is a dynamic URL: it needs the candidate's profile id.
        await sendCandidateProfile(
            sr.payer_mobile,
            sr.payer_name || 'there',
            sr.patient_name || 'your patient',
            staff.full_name,
            staff.designation,
            staff.staff_profile_id
        );

        // Record the send only after WhatsApp succeeds.
        const inserted = await db.query(
            `INSERT INTO service_request_sent_candidates (request_id, staff_profile_id, sent_by)
             VALUES ($1, $2, $3)
             ON CONFLICT (request_id, staff_profile_id) DO NOTHING
             RETURNING staff_profile_id, sent_at`,
            [id, staff_profile_id, req.user.user_id]
        );

        try {
            const actorName = await getActorName(req.user.user_id);
            await logActivity({
                actorUserId: req.user.user_id,
                actorName,
                actorRole: extractActorRole(req.user.role),
                actionType: 'CANDIDATE_PROFILE_SENT',
                entityType: 'SERVICE_REQUEST',
                entityId: String(id),
                details: { staff_name: staff.full_name, staff_profile_id, client_name: sr.payer_name },
            });
        } catch (logErr) {
            console.error('Activity log failed (send candidate):', logErr.message);
        }

        res.status(200).json({
            status: 'success',
            message: `${staff.full_name}'s profile sent to ${sr.payer_name || 'the client'} on WhatsApp.`,
            data: inserted.rows[0] || { staff_profile_id, sent_at: new Date().toISOString() },
        });
    } catch (error) {
        console.error('Send Candidate Profile Error:', error.response?.data || error.message);
        res.status(500).json({ status: 'error', message: 'Failed to send the candidate profile via WhatsApp.' });
    }
};