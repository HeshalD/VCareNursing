const db = require('../config/db');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const sendEmail = require('../utils/email');
const { sendOtp: sendWhatsAppOtp } = require('../utils/metaWhatsapp');
const { sendSmsOtp, sendSms } = require('../utils/sms');
const { sendStaffWelcomeNew, sendStaffWelcomeExisting, sendStaffApplicationRejected, sendStaffAgreement } = require('../utils/metaWhatsapp');
const { logActivity } = require('../utils/activityLogger');
const { creditRecruiterForStaff, assertRecruiter, RecruiterError } = require('../services/recruiterService');
const { toE164, toE164ListWithNames, isValidPhone } = require('../utils/phone');
const { isValidNic, normalizeNic, NIC_FORMAT_MESSAGE } = require('../utils/nic');
const { resolveCity } = require('../utils/cityHelper');
const { linkApplicationToProfile } = require('../services/complianceDocs');
const { linkApplicationBankToProfile } = require('../services/onboardingBank');

const getUploadedFileUrl = (files, fieldName) => (files && files[fieldName] && files[fieldName][0]) ? files[fieldName][0].location : null;

function extractActorRole(role) {
  const raw = Array.isArray(role) ? role[0] : role;
  return typeof raw === 'string' ? raw.replace(/\{|\}/g, '').split(',')[0].trim() : String(raw);
}

async function getActorName(userId) {
  const result = await db.query('SELECT full_name FROM staff_profiles WHERE user_id = $1', [userId]);
  return result.rows[0]?.full_name || 'Admin';
}

// Multipart form fields arrive as strings ('true'/'false'); JSON bodies carry real booleans.
// `undefined` is preserved (-> null) so callers can treat an absent field as "leave unchanged".
const toBool = (v) => (v === undefined || v === null || v === '' ? null : v === true || v === 'true');

exports.submitApplication = async (req, res) => {
  try {
    const {
      full_name,
      email,
      applied_roles,
      qualifications,
      home_address,
      location,
      latitude,
      longitude,
      nic_number,
      gender,
      date_of_birth,
      experience_level
    } = req.body;

    let languagesArray = [];
    if (req.body.languages) {
      try {
        const parsed = JSON.parse(req.body.languages);
        if (Array.isArray(parsed)) languagesArray = parsed.map(l => String(l).trim()).filter(Boolean);
      } catch { /* ignore malformed payload, keep empty */ }
    }

    if (!isValidPhone(req.body.mobile_number)) {
      return res.status(400).json({ message: 'Enter a valid mobile number.' });
    }
    const mobile_number = toE164(req.body.mobile_number);

    // Optional extra contact numbers, each with an optional name label (e.g. a
    // family member's number). Unparseable entries are dropped rather than
    // rejecting the whole application over a secondary field, and the primary
    // number is filtered out so it is never duplicated in the list.
    const secondaryPhoneNumbers = (toE164ListWithNames(req.body.secondary_phone_numbers) || [])
      .filter(({ number }) => number !== mobile_number);
    
   
    let rolesArray = [];
    console.log('Raw applied_roles:', applied_roles);
    console.log('Type of applied_roles:', typeof applied_roles);
    
    if (applied_roles) {
        if (Array.isArray(applied_roles)) {
            // If it's already an array, clean each element
            rolesArray = applied_roles.map(r => r.replace(/\{|\}/g, '').trim());
        } else if (typeof applied_roles === 'string') {
            // If it's a string, try to parse it as JSON first
            try {
                const parsed = JSON.parse(applied_roles);
                if (Array.isArray(parsed)) {
                    rolesArray = parsed.map(r => r.replace(/\{|\}/g, '').trim());
                } else {
                    rolesArray = [applied_roles.replace(/\{|\}/g, '').trim()];
                }
            } catch (e) {
                // If JSON parsing fails, treat as single role
                rolesArray = [applied_roles.replace(/\{|\}/g, '').trim()];
            }
        } else {
            // Handle other types
            rolesArray = [applied_roles.replace(/\{|\}/g, '').trim()];
        }
    }
    rolesArray = rolesArray.filter(role => role.length > 0);
    console.log('Processed rolesArray:', rolesArray);

    console.log('Files received:', req.files);
    const document_urls = req.files && req.files.documents ? req.files.documents.map(file => file.location) : [];
    const profile_picture_url = req.files && req.files.profile_picture ? req.files.profile_picture[0].location : null;
    const nic_front_url = getUploadedFileUrl(req.files, 'nic_front');
    const nic_back_url = getUploadedFileUrl(req.files, 'nic_back');
    console.log('Document URLs:', document_urls);
    console.log('Profile picture URL:', profile_picture_url);

    if (!nic_number || !nic_front_url || !nic_back_url) {
      return res.status(400).json({
        message: 'NIC number, NIC front photo, and NIC back photo are required.'
      });
    }

    if (!isValidNic(nic_number)) {
      return res.status(400).json({ message: NIC_FORMAT_MESSAGE });
    }
    const normalizedNic = normalizeNic(nic_number);

    // Block if mobile is already registered under any non-CLIENT role
    if (mobile_number) {
      const existingUser = await db.query(
        'SELECT role FROM users WHERE mobile_number = $1',
        [mobile_number]
      );
      if (existingUser.rows.length > 0) {
        const raw = existingUser.rows[0].role;
        const roles = Array.isArray(raw)
          ? raw
          : typeof raw === 'string'
            ? raw.replace(/^\{|\}$/g, '').split(',').map(r => r.trim()).filter(Boolean)
            : [];
        const hasNonClientRole = roles.some(r => r !== 'CLIENT' && r !== '');
        if (hasNonClientRole) {
          return res.status(409).json({
            message: 'This phone number is already registered as a staff member. Please contact support if you believe this is an error.'
          });
        }
      }
    }

    // The city must come from the master list (sl_cities); its name overwrites the
    // free-text `location` so the stored value is always a clean city name.
    const city = await resolveCity(req.body.city_id);
    if (!city) {
      return res.status(400).json({ message: 'Please select your city from the list.' });
    }

    const query = `
      INSERT INTO staff_applications
      (full_name, email, mobile_number, applied_roles, qualifications, document_urls, home_address, location, gps_coordinates, profile_picture_url, nic_number, nic_front_url, nic_back_url, gender, date_of_birth, experience_level, languages, secondary_phone_numbers, city_id, willing_to_live_in, willing_to_stay_at_hospital)
      VALUES ($1, $2, $3, $4::user_role_enum[], $5, $6, $7, $8,
        CASE WHEN $9::float IS NOT NULL AND $10::float IS NOT NULL
             THEN point($10::float, $9::float)
             ELSE NULL
        END, $11, $12, $13, $14, $15::gender_enum, $16, $17, $18, $19::jsonb, $20, $21, $22)
      RETURNING *;
    `;

    const result = await db.query(query, [
      full_name,
      email,
      mobile_number,
      rolesArray,
      qualifications,
      document_urls,
      home_address,
      city.name,
      (latitude && latitude !== "") ? latitude : null,
      (longitude && longitude !== "") ? longitude : null,
      profile_picture_url,
      normalizedNic,
      nic_front_url,
      nic_back_url,
      gender,
      date_of_birth,
      experience_level || null,
      languagesArray,
      JSON.stringify(secondaryPhoneNumbers),
      city.city_id,
      toBool(req.body.willing_to_live_in) === true,
      toBool(req.body.willing_to_stay_at_hospital) === true
    ]);

    const application = result.rows[0];

    // Generate OTP for phone verification
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60000);

    await db.query(
      'INSERT INTO staff_app_otps (application_id, otp_code, expires_at) VALUES ($1, $2, $3)',
      [application.application_id, otp, expiresAt]
    );

    // Send OTP via WhatsApp and SMS in parallel
    const [wpResult, smsResult] = await Promise.allSettled([
      sendWhatsAppOtp(mobile_number, otp, 'otp_staff_applicant'),
      sendSmsOtp(mobile_number, otp, 'otp_staff_applicant')
    ]);

    if (wpResult.status === 'rejected') console.error('WhatsApp OTP failed:', wpResult.reason?.message);
    if (smsResult.status === 'rejected') console.error('SMS OTP failed:', smsResult.reason?.message);

    console.log(`[DEV ONLY] Staff application OTP for ${mobile_number}: ${otp}`);

    res.status(201).json({
      status: 'success',
      data: {
        application_id: application.application_id,
        mobile_number: mobile_number
      }
    });

  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    console.error("Submission Error:", error);
    res.status(500).json({ message: "Error submitting application", error: error.message });
  }
};

exports.verifyStaffApplicationOtp = async (req, res) => {
  const { application_id, otp_code } = req.body;

  if (!application_id || !otp_code) {
    return res.status(400).json({ message: 'Application ID and OTP code are required.' });
  }

  try {
    const result = await db.query(
      `SELECT * FROM staff_app_otps
       WHERE application_id = $1 AND otp_code = $2 AND expires_at > NOW()`,
      [application_id, otp_code]
    );

    if (result.rows.length === 0) {
      return res.status(400).json({ message: 'Invalid or expired OTP.' });
    }

    // Delete OTP so it can't be reused
    await db.query('DELETE FROM staff_app_otps WHERE application_id = $1', [application_id]);

    // Unlocks the applicant's own document upload link (/apply/documents/:applicationId).
    await db.query(
      'UPDATE staff_applications SET phone_verified_at = COALESCE(phone_verified_at, NOW()) WHERE application_id = $1',
      [application_id]
    );

    // Fetch application details for the success response
    const appResult = await db.query(
      'SELECT application_code, full_name, mobile_number, applied_roles FROM staff_applications WHERE application_id = $1',
      [application_id]
    );

    const app = appResult.rows[0];

    res.status(200).json({
      status: 'success',
      message: 'Phone number verified successfully.',
      data: {
        application_id,
        application_code: app.application_code,
        full_name: app.full_name,
        mobile_number: app.mobile_number,
        // user_role_enum[] comes back from node-pg as the string "{A,B}"; send a real array.
        applied_roles: Array.isArray(app.applied_roles)
          ? app.applied_roles
          : String(app.applied_roles || '').replace(/^\{|\}$/g, '').split(',').map(r => r.replace(/"/g, '').trim()).filter(Boolean)
      }
    });

  } catch (error) {
    console.error('Verify Staff OTP Error:', error);
    res.status(500).json({ message: 'Verification failed.' });
  }
};

exports.resendStaffApplicationOtp = async (req, res) => {
  const { application_id } = req.body;

  if (!application_id) {
    return res.status(400).json({ message: 'Application ID is required.' });
  }

  try {
    const appResult = await db.query(
      'SELECT mobile_number FROM staff_applications WHERE application_id = $1',
      [application_id]
    );

    if (appResult.rows.length === 0) {
      return res.status(404).json({ message: 'Application not found.' });
    }

    const { mobile_number } = appResult.rows[0];

    // Rate limiting: 60-second cooldown
    const lastOtp = await db.query(
      'SELECT created_at FROM staff_app_otps WHERE application_id = $1 ORDER BY created_at DESC LIMIT 1',
      [application_id]
    );

    if (lastOtp.rows.length > 0) {
      const secondsAgo = (new Date() - new Date(lastOtp.rows[0].created_at)) / 1000;
      if (secondsAgo < 60) {
        return res.status(429).json({
          message: `Please wait ${Math.round(60 - secondsAgo)} seconds before requesting a new code.`
        });
      }
    }

    const newOtp = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 10 * 60000);

    await db.query('DELETE FROM staff_app_otps WHERE application_id = $1', [application_id]);
    await db.query(
      'INSERT INTO staff_app_otps (application_id, otp_code, expires_at) VALUES ($1, $2, $3)',
      [application_id, newOtp, expiresAt]
    );

    await Promise.allSettled([
      sendWhatsAppOtp(mobile_number, newOtp, 'otp_staff_applicant'),
      sendSmsOtp(mobile_number, newOtp, 'otp_staff_applicant')
    ]);

    console.log(`[DEV ONLY] Resent staff OTP for ${application_id}: ${newOtp}`);

    res.status(200).json({ status: 'success', message: 'A new verification code has been sent.' });

  } catch (error) {
    console.error('Resend Staff OTP Error:', error);
    res.status(500).json({ message: 'Failed to resend OTP.' });
  }
};

// Suggests the next auto-generated Staff ID. Both the "Accept Application" flow and the
// manual "Add Staff" (proxy mode) flow now share the same EMP-2700+ range: the suggestion
// is always one past the highest EMP-N code already in use across all staff, regardless of
// which flow created it, so the two flows can never generate a clashing code.
exports.getNextStaffCode = async (req, res) => {
  const START = parseInt(req.query.start, 10) || 2700;
  try {
    const result = await db.query(`
      SELECT COALESCE(MAX(CAST(SUBSTRING(staff_code FROM 'EMP-([0-9]+)$') AS INTEGER)), 0) AS max_num
      FROM staff_profiles
      WHERE staff_code ~ '^EMP-[0-9]+$'
    `);
    const maxNum = parseInt(result.rows[0].max_num, 10) || 0;
    const next = maxNum >= START ? maxNum + 1 : START;
    res.status(200).json({ staff_id: `EMP-${next}` });
  } catch (error) {
    console.error('Get Next Staff Code Error:', error);
    res.status(500).json({ message: 'Failed to generate a Staff ID', error: error.message });
  }
};

exports.acceptApplication = async (req, res) => {
  const { application_id, custom_staff_id, admin_remarks, recruiter_id } = req.body;

  if (!custom_staff_id || !custom_staff_id.trim()) {
    return res.status(400).json({ message: 'A Staff ID must be assigned before approving.' });
  }

  const client = await db.pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Fetch the Application
    const appResult = await client.query(
      'SELECT * FROM staff_applications WHERE application_id = $1', 
      [application_id]
    );

    if (appResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: "Application not found" });
    }
    const app = appResult.rows[0];

    // 2. Check if User Already Exists (by Email OR Mobile)
    // This lets an existing client (matched by email or mobile) be linked
    // to a staff profile instead of creating a duplicate user.
    // A blank email ('' or whitespace) is "no email", never a match key: otherwise it
    // collides with any user stored with an empty email and the applicant gets
    // merged into that unrelated account instead of getting their own.
    const appEmail = (app.email && app.email.trim()) ? app.email.trim() : null;
    const existingUserResult = appEmail
      ? await client.query(
          'SELECT * FROM users WHERE email = $1 OR mobile_number = $2',
          [appEmail, app.mobile_number]
        )
      : await client.query(
          'SELECT * FROM users WHERE mobile_number = $1',
          [app.mobile_number]
        );

    let userId;
    let tempPassword = null; // Only generated for NEW users
    let isNewUser = false;

    if (existingUserResult.rows.length > 0) {
      // --- SCENARIO A: EXISTING USER (Client applying for Staff) ---
        const existingUser = existingUserResult.rows[0];
      userId = existingUser.user_id;
      isNewUser = false;

        // If the existing user record lacks an email but the application provides one,
        // update the user's email so future logins use the provided email.
        if ((!existingUser.email || existingUser.email.trim() === '') && appEmail) {
          try {
            await client.query('UPDATE users SET email = $1 WHERE user_id = $2', [appEmail, userId]);
          } catch (err) {
            // Ignore update errors here — if the email conflicts with another record
            // the unique constraint will be handled by the outer transaction catch.
            console.warn('Could not update user email while accepting application:', err.message);
          }
        }

      // Merge new roles with existing roles (avoiding duplicates)
      // We use a Set in JS to ensure uniqueness, then convert back to array
      // Note: existingUser.role might be null or an array
      let currentRoles = existingUser.role || [];
      
      // Clean existing roles as well since they might be in PostgreSQL array format
      if (currentRoles && currentRoles.length > 0) {
          console.log("Original currentRoles:", currentRoles, "Type:", typeof currentRoles);
          if (typeof currentRoles === 'string') {
              currentRoles = currentRoles.replace(/^\{|\}$/g, '').split(',').map(r => r.trim()).filter(role => role.length > 0);
          } else if (Array.isArray(currentRoles)) {
              currentRoles = currentRoles.map(r => {
                  if (typeof r === 'string') {
                      return r.replace(/\{|\}/g, '').trim();
                  }
                  return r;
              }).filter(role => role.length > 0);
          }
          console.log("Cleaned currentRoles:", currentRoles);
      }
      
      // Clean applied_roles to remove curly braces before merging
      let cleanedRoles = [];
      if (app.applied_roles) {
          console.log("Original applied_roles:", app.applied_roles, "Type:", typeof app.applied_roles);
          // Handle PostgreSQL array string format like "{NURSE,COORDINATOR}"
          let rolesToProcess = app.applied_roles;
          if (typeof app.applied_roles === 'string') {
              // Remove outer braces and split by comma
              rolesToProcess = app.applied_roles.replace(/^\{|\}$/g, '').split(',');
              console.log("After parsing string:", rolesToProcess);
          }
          
          if (Array.isArray(rolesToProcess)) {
              cleanedRoles = rolesToProcess.map(r => r.replace(/\{|\}/g, '').trim()).filter(role => role.length > 0);
          } else {
              cleanedRoles = [rolesToProcess.replace(/\{|\}/g, '').trim()].filter(role => role.length > 0);
          }
          console.log("Final cleanedRoles:", cleanedRoles);
      }
      
      const newRoles = [...new Set([...currentRoles, ...cleanedRoles])];

      // Update the User's roles in the DB
      await client.query(
        'UPDATE users SET role = $1::user_role_enum[] WHERE user_id = $2',
        [newRoles, userId]
      );

    } else {
      // --- SCENARIO B: NEW USER (Brand new person) ---
      isNewUser = true;
      tempPassword = Math.random().toString(36).slice(-8);
      const hashedPassword = await bcrypt.hash(tempPassword, 12);

      const userInsertQuery = `
        INSERT INTO users (email, password_hash, mobile_number, role, is_email_verified)
        VALUES ($1, $2, $3, $4::user_role_enum[], true) 
        RETURNING user_id;
      `;
      
      // Clean applied_roles to remove curly braces before using in user creation
      let cleanedRoles = [];
      if (app.applied_roles) {
          // Handle PostgreSQL array string format like "{NURSE,COORDINATOR}"
          let rolesToProcess = app.applied_roles;
          if (typeof app.applied_roles === 'string') {
              // Remove outer braces and split by comma
              rolesToProcess = app.applied_roles.replace(/^\{|\}$/g, '').split(',');
          }
          
          if (Array.isArray(rolesToProcess)) {
              cleanedRoles = rolesToProcess.map(r => r.replace(/\{|\}/g, '').trim()).filter(role => role.length > 0);
          } else {
              cleanedRoles = [rolesToProcess.replace(/\{|\}/g, '').trim()].filter(role => role.length > 0);
          }
      }

      const userResult = await client.query(userInsertQuery, [
        appEmail,
        hashedPassword,
        app.mobile_number,
        cleanedRoles
      ]);
      userId = userResult.rows[0].user_id;
    }

    // 3. Create/Ensure Staff Profile Exists
    // We check if a staff profile already exists to prevent unique constraint errors
    // (e.g. if they applied twice)
    const staffProfileCheck = await client.query(
        'SELECT * FROM staff_profiles WHERE user_id = $1',
        [userId]
    );

    let staffProfileId = null;
    // Someone who already has a staff profile is not a new recruit.
    const isNewStaff = staffProfileCheck.rows.length === 0;

    if (isNewStaff) {
        await assertRecruiter(client, recruiter_id);
        // Process applied_roles to create designation string
        let designation = '';
        if (app.applied_roles) {
            let rolesToProcess = app.applied_roles;
            if (typeof app.applied_roles === 'string') {
                // Remove outer braces and split by comma for PostgreSQL array format
                rolesToProcess = app.applied_roles.replace(/^\{|\}$/g, '').split(',');
            }
            
            if (Array.isArray(rolesToProcess)) {
                designation = rolesToProcess.map(r => r.replace(/\{|\}/g, '').trim()).filter(role => role.length > 0).join(', ');
            } else {
                designation = rolesToProcess.replace(/\{|\}/g, '').trim();
            }
        }

        const profileInsertQuery = `
          INSERT INTO staff_profiles (staff_code, user_id, full_name, designation, verification_status, qualifications, document_urls, home_address, location, gps_coordinates, profile_picture_url, nic_number, nic_front_url, nic_back_url, gender, willing_to_live_in, date_of_birth, admin_remarks, experience_level, languages, secondary_phone_numbers, city_id, willing_to_stay_at_hospital)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::gender_enum, $16, $17, $18, $19, $20, $21::jsonb, $22, $23)
          RETURNING staff_profile_id
        `;
        const profileResult = await client.query(profileInsertQuery, [
          custom_staff_id.trim(),
          userId,
          app.full_name,
          designation,
          'VERIFIED',
          app.qualifications,
          app.document_urls,
          app.home_address,
          app.location,
          app.gps_coordinates,
          app.profile_picture_url,
          app.nic_number,
          app.nic_front_url,
          app.nic_back_url,
          app.gender,
          app.willing_to_live_in || false,
          app.date_of_birth,
          admin_remarks || null,
          app.experience_level || null,
          app.languages || [],
          JSON.stringify(app.secondary_phone_numbers || []),
          app.city_id || null,
          app.willing_to_stay_at_hospital || false
        ]);

        // Auto-create staff wallet on approval
        staffProfileId = profileResult.rows[0].staff_profile_id;
        await client.query(
          `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
           VALUES ($1, 0, NOW())
           ON CONFLICT (staff_profile_id) DO NOTHING`,
          [staffProfileId]
        );
    } else {
        // Optional: Update existing profile if needed, or just log it
        console.log(`Staff profile already exists for User ${userId}. Skipping creation.`);
        staffProfileId = staffProfileCheck.rows[0].staff_profile_id;

        if (app.nic_number || app.nic_front_url || app.nic_back_url) {
          await client.query(
            `UPDATE staff_profiles
             SET nic_number = COALESCE(nic_number, $1),
                 nic_front_url = COALESCE(nic_front_url, $2),
                 nic_back_url = COALESCE(nic_back_url, $3)
             WHERE staff_profile_id = $4`,
            [app.nic_number, app.nic_front_url, app.nic_back_url, staffProfileId]
          );
        }

        // Ensure wallet exists for existing staff profile
        await client.query(
          `INSERT INTO staff_wallet (staff_profile_id, balance, updated_at)
           VALUES ($1, 0, NOW())
           ON CONFLICT (staff_profile_id) DO NOTHING`,
          [staffProfileId]
        );
    }

    // 3.5 Hand over any Grama Niladhari / Police report pages the applicant uploaded
    // before acceptance to the staff profile (linked, not copied).
    await linkApplicationToProfile(client, application_id, staffProfileId);
    // Bank details the applicant entered on the upload page become a staff bank account.
    await linkApplicationBankToProfile(client, application_id, staffProfileId);

    // 4. Update Application Status
    await client.query(
      "UPDATE staff_applications SET status = 'ACCEPTED' WHERE application_id = $1",
      [application_id]
    );

    // 4.5 Credit the recruiter (after the status update, so the source is stored as APPLICATION)
    if (isNewStaff) {
      await creditRecruiterForStaff(client, {
        staff_profile_id: staffProfileId,
        recruiter_id,
        assigned_by: req.user.user_id,
      });
    }

    await client.query('COMMIT');

    // 5. Activity log (non-fatal)
    try {
      const actorName = await getActorName(req.user.user_id);
      await logActivity({
        actorUserId: req.user.user_id,
        actorName,
        actorRole: extractActorRole(req.user.role),
        actionType: 'APPLICATION_ACCEPTED',
        entityType: 'STAFF_APPLICATION',
        entityId: String(application_id),
        details: { applicant_name: app.full_name, assigned_staff_id: custom_staff_id.trim(), is_new_user: isNewUser },
      });
    } catch (logErr) {
      console.error('Activity log failed (accept):', logErr.message);
    }

    // 6. Send Appropriate Notification
    let messageBody = '';
    if (isNewUser) {
        messageBody = ` Congratulations ${app.full_name}! Welcome to the VCare Family! \n\nYour staff application has been approved! Here's what you need to do:\n\nSTEP 1: Go to the VCare website\nSTEP 2: Click "Login" \nSTEP 3: Enter your PHONE NUMBER: ${app.mobile_number}\nSTEP 4: Enter your temporary password: ${tempPassword}\nSTEP 5: You'll be automatically prompted to set your own permanent password\n\nWe're excited to have you join our team of dedicated healthcare professionals!\n\nWith love,\nThe VCare Team `;
    } else {
        messageBody = ` Congratulations ${app.full_name}! Welcome to the VCare Staff Team! \n\nGreat news! Your staff application has been approved and your account has been upgraded with staff privileges.\n\nYou can now log in with your existing credentials and access the Staff Dashboard to manage your schedule and services.\n\nWe're thrilled to have you as part of our healthcare team!\n\nWith love,\nThe VCare Team `;
    }

    Promise.allSettled([
        // email notification temporarily disabled
        /* sendEmail({ email: app.email, subject: 'VCare Staff Application Accepted', message: messageBody }), */
        sendSms(app.mobile_number, messageBody, 'staff_application_accepted'),
        isNewUser
            ? sendStaffWelcomeNew(app.mobile_number, app.full_name)
            : sendStaffWelcomeExisting(app.mobile_number, app.full_name)
    ]);

    res.status(200).json({
      status: 'success',
      message: isNewUser ? 'New account created and staff profile added.' : 'Existing account upgraded with staff privileges.',
      recruiter_credited: isNewStaff,
      tempPassword: tempPassword // Will be null for existing users
    });

  } catch (error) {
    await client.query('ROLLBACK');
    if (error instanceof RecruiterError) return res.status(400).json({ message: error.message });
    console.error("Accept Application Error:", error);
    // Handle unique constraint violation just in case race conditions happen
    if (error.code === '23505') { 
        return res.status(409).json({ message: "Data conflict: User or Profile already exists." });
    }
    res.status(500).json({ message: "Internal server error processing application." });
  } finally {
    client.release();
  }
};

// Admin/internal staff manually sends the Independent Contractor Agreement (terms & conditions)
// PDF to an approved applicant via WhatsApp.
exports.sendApplicationAgreement = async (req, res) => {
  const { applicationId } = req.params;
  const language = req.body?.language;
  if (!['en', 'si'].includes(language)) {
    return res.status(400).json({ message: 'Select the agreement language (en or si).' });
  }

  try {
    const appResult = await db.query(
      'SELECT * FROM staff_applications WHERE application_id = $1',
      [applicationId]
    );

    if (appResult.rows.length === 0) {
      return res.status(404).json({ message: 'Application not found' });
    }

    const app = appResult.rows[0];

    if (app.status !== 'ACCEPTED') {
      return res.status(400).json({ message: 'The agreement can only be sent after the application is approved.' });
    }

    if (app.agreement_sent_at) {
      return res.status(409).json({
        message: 'The agreement has already been sent to this applicant.',
        agreement_sent_at: app.agreement_sent_at,
      });
    }

    if (!app.mobile_number) {
      return res.status(400).json({ message: 'This applicant does not have a mobile number on file.' });
    }

    await sendStaffAgreement(app.mobile_number, app.full_name, language);

    const updated = await db.query(
      'UPDATE staff_applications SET agreement_sent_at = CURRENT_TIMESTAMP, agreement_language = $2 WHERE application_id = $1 RETURNING agreement_sent_at',
      [applicationId, language]
    );

    // Activity log (non-fatal)
    try {
      const actorName = await getActorName(req.user.user_id);
      await logActivity({
        actorUserId: req.user.user_id,
        actorName,
        actorRole: extractActorRole(req.user.role),
        actionType: 'APPLICATION_AGREEMENT_SENT',
        entityType: 'STAFF_APPLICATION',
        entityId: String(applicationId),
        details: { applicant_name: app.full_name, mobile_number: app.mobile_number, language },
      });
    } catch (logErr) {
      console.error('Activity log failed (send agreement):', logErr.message);
    }

    res.status(200).json({
      status: 'success',
      message: `Agreement sent to ${app.full_name} on WhatsApp.`,
      agreement_sent_at: updated.rows[0].agreement_sent_at,
    });
  } catch (error) {
    console.error('Send Agreement Error:', error.response?.data || error.message);
    res.status(500).json({ message: 'Failed to send the agreement via WhatsApp.', error: error.message });
  }
};

// Same as sendApplicationAgreement, but looked up by staff_profile_id instead of
// application_id — used from the staff detail page (Documents tab), which only
// has the staff profile, not the originating application, to hand.
exports.sendApplicationAgreementByStaffId = async (req, res) => {
  const { staff_profile_id } = req.params;
  const language = req.body?.language;
  if (!['en', 'si'].includes(language)) {
    return res.status(400).json({ message: 'Select the agreement language (en or si).' });
  }

  try {
    const staffRes = await db.query(
      `SELECT sp.full_name, u.mobile_number
       FROM staff_profiles sp
       JOIN users u ON sp.user_id = u.user_id
       WHERE sp.staff_profile_id = $1`,
      [staff_profile_id]
    );

    if (staffRes.rows.length === 0) {
      return res.status(404).json({ message: 'Staff member not found.' });
    }

    const { full_name, mobile_number } = staffRes.rows[0];

    if (!mobile_number) {
      return res.status(400).json({ message: 'This staff member does not have a mobile number on file.' });
    }

    const appRes = await db.query(
      `SELECT application_id, agreement_sent_at FROM staff_applications
       WHERE mobile_number = $1 AND status = 'ACCEPTED'
       ORDER BY applied_at DESC LIMIT 1`,
      [mobile_number]
    );

    // An accepted application is optional: staff added directly (no application)
    // can still be sent the agreement. When one exists we keep recording the
    // send on it.
    const application = appRes.rows[0] || null;

    if (application?.agreement_sent_at) {
      return res.status(409).json({
        message: 'The agreement has already been sent to this staff member.',
        agreement_sent_at: application.agreement_sent_at,
      });
    }

    await sendStaffAgreement(mobile_number, full_name, language);

    let sentAt = new Date();
    if (application) {
      const updated = await db.query(
        'UPDATE staff_applications SET agreement_sent_at = CURRENT_TIMESTAMP, agreement_language = $2 WHERE application_id = $1 RETURNING agreement_sent_at',
        [application.application_id, language]
      );
      sentAt = updated.rows[0].agreement_sent_at;
    }

    try {
      const actorName = await getActorName(req.user.user_id);
      await logActivity({
        actorUserId: req.user.user_id,
        actorName,
        actorRole: extractActorRole(req.user.role),
        actionType: 'APPLICATION_AGREEMENT_SENT',
        entityType: application ? 'STAFF_APPLICATION' : 'STAFF_PROFILE',
        entityId: String(application ? application.application_id : staff_profile_id),
        details: { applicant_name: full_name, mobile_number, language },
      });
    } catch (logErr) {
      console.error('Activity log failed (send agreement):', logErr.message);
    }

    res.status(200).json({
      status: 'success',
      message: `Agreement sent to ${full_name} on WhatsApp.`,
      agreement_sent_at: sentAt,
    });
  } catch (error) {
    console.error('Send Agreement (by staff id) Error:', error.response?.data || error.message);
    res.status(500).json({ message: 'Failed to send the agreement via WhatsApp.', error: error.message });
  }
};

exports.rejectApplication = async (req, res) => {
  const { application_id, reason } = req.body;

  // Validate input
  if (!reason) {
    return res.status(400).json({ message: "A rejection reason is required." });
  }

  try {
    // 1. Check if Application Exists
    const appResult = await db.query(
      'SELECT * FROM staff_applications WHERE application_id = $1', 
      [application_id]
    );

    if (appResult.rows.length === 0) {
      return res.status(404).json({ message: "Application not found" });
    }

    const app = appResult.rows[0];

    // 2. Update Status and Save Reason
    await db.query(
      "UPDATE staff_applications SET status = 'REJECTED', rejection_reason = $1 WHERE application_id = $2",
      [reason, application_id]
    );

    // 3. Activity log (non-fatal)
    try {
      const actorName = await getActorName(req.user.user_id);
      await logActivity({
        actorUserId: req.user.user_id,
        actorName,
        actorRole: extractActorRole(req.user.role),
        actionType: 'APPLICATION_REJECTED',
        entityType: 'STAFF_APPLICATION',
        entityId: String(application_id),
        details: { applicant_name: app.full_name, reason },
      });
    } catch (logErr) {
      console.error('Activity log failed (reject):', logErr.message);
    }

    // 4. Send Notifications (Parallel)
    const emailSubject = 'Update on your VCare Staff Application';
    const messageBody = `Dear ${app.full_name},\n\nThank you so much for your interest in joining the VCare family! We truly appreciate the time and effort you put into your application.\n\nAfter careful consideration, we regret to inform you that we cannot proceed with your application at this time.\n\nReason: ${reason}\n\nPlease don't be discouraged! We encourage you to apply again in the future when your qualifications or experience may better match our current needs.\n\nWe wish you the very best in your healthcare career journey.\n\nWith warm regards,\nThe VCare Team`;

    Promise.allSettled([
        // email notification temporarily disabled
        /* sendEmail({
            email: app.email,
            subject: emailSubject,
            message: messageBody
        }), */
        sendSms(app.mobile_number, messageBody, 'staff_application_rejected'),
        sendStaffApplicationRejected(app.mobile_number, app.full_name, reason)
    ]);

    res.status(200).json({
      status: 'success',
      message: 'Application rejected and applicant notified.'
    });

  } catch (error) {
    console.error("Reject Application Error:", error);
    res.status(500).json({ message: "Internal server error processing rejection." });
  }
};

exports.updateApplication = async (req, res) => {
  const { applicationId } = req.params;
  const {
    full_name, email, applied_roles, qualifications,
    home_address, location, nic_number, gender, date_of_birth, experience_level
  } = req.body;

  let languagesArray = null;
  if (req.body.languages !== undefined) {
    try {
      const parsed = JSON.parse(req.body.languages);
      languagesArray = Array.isArray(parsed) ? parsed.map(l => String(l).trim()).filter(Boolean) : [];
    } catch {
      languagesArray = [];
    }
  }

  if (req.body.mobile_number && !isValidPhone(req.body.mobile_number)) {
    return res.status(400).json({ message: 'Enter a valid mobile number.' });
  }
  const mobile_number = req.body.mobile_number ? toE164(req.body.mobile_number) : req.body.mobile_number;

  // A blank NIC means "leave unchanged" (it is a required field on an
  // application, so it must never be wiped); a non-blank one must be well formed.
  if (normalizeNic(nic_number) && !isValidNic(nic_number)) {
    return res.status(400).json({ message: NIC_FORMAT_MESSAGE });
  }

  // null (field absent) means "leave unchanged", matching the COALESCE below.
  const secondaryPhonesToSet = toE164ListWithNames(req.body.secondary_phone_numbers);
  const secondaryPhoneNumbers = secondaryPhonesToSet
    ? secondaryPhonesToSet.filter(({ number }) => number !== mobile_number)
    : null;

  try {
    const appResult = await db.query(
      'SELECT * FROM staff_applications WHERE application_id = $1',
      [applicationId]
    );

    if (appResult.rows.length === 0) {
      return res.status(404).json({ message: 'Application not found' });
    }

    const current = appResult.rows[0];

    if (current.status !== 'PENDING') {
      return res.status(400).json({ message: 'Only PENDING applications can be edited' });
    }

    let rolesArray = [];
    if (applied_roles) {
      if (Array.isArray(applied_roles)) {
        rolesArray = applied_roles.map(r => r.replace(/\{|\}/g, '').trim());
      } else if (typeof applied_roles === 'string') {
        try {
          const parsed = JSON.parse(applied_roles);
          rolesArray = Array.isArray(parsed)
            ? parsed.map(r => r.replace(/\{|\}/g, '').trim())
            : [applied_roles.replace(/\{|\}/g, '').trim()];
        } catch {
          rolesArray = applied_roles.split(',').map(r => r.replace(/\{|\}/g, '').trim());
        }
      }
      rolesArray = rolesArray.filter(r => r.length > 0);
    }

    // If a new profile picture was uploaded, use its S3 URL; otherwise keep the existing one
    const newProfilePicture = req.files?.profile_picture?.[0];
    const profilePictureUrl = newProfilePicture ? newProfilePicture.location : current.profile_picture_url;

    const nicToStore = normalizeNic(nic_number) || current.nic_number;

    // A city picked from the master list wins over the free-text `location`; when
    // none is sent the city_id is left as it was.
    const city = await resolveCity(req.body.city_id);
    const locationToStore = city ? city.name : location;

    await db.query(
      `UPDATE staff_applications
       SET full_name = $1, email = $2, mobile_number = $3,
           applied_roles = $4::user_role_enum[], qualifications = $5,
           home_address = $6, location = $7, nic_number = $8,
           gender = $9::gender_enum, date_of_birth = $10,
           profile_picture_url = $11, experience_level = $12,
           languages = COALESCE($14, languages),
           secondary_phone_numbers = COALESCE($15::jsonb, secondary_phone_numbers),
           city_id = COALESCE($16, city_id),
           willing_to_live_in = COALESCE($17, willing_to_live_in),
           willing_to_stay_at_hospital = COALESCE($18, willing_to_stay_at_hospital)
       WHERE application_id = $13`,
      [full_name, email, mobile_number, rolesArray, qualifications,
       home_address, locationToStore, nicToStore, gender, date_of_birth,
       profilePictureUrl, experience_level || null, applicationId, languagesArray,
       secondaryPhoneNumbers === null ? null : JSON.stringify(secondaryPhoneNumbers),
       city ? city.city_id : null,
       toBool(req.body.willing_to_live_in), toBool(req.body.willing_to_stay_at_hospital)]
    );

    const updated = await db.query(
      'SELECT * FROM staff_applications WHERE application_id = $1', [applicationId]
    );

    // Build a diff of only changed fields
    const changes = {};
    const diff = (field, oldVal, newVal) => {
      const o = oldVal ?? null;
      const n = newVal ?? null;
      if ((o ?? '') !== (n ?? '')) changes[field] = { from: o, to: n };
    };

    diff('full_name',        current.full_name,        full_name);
    diff('email',            current.email,             email);
    diff('mobile_number',    current.mobile_number,     mobile_number);
    diff('qualifications',   current.qualifications,    qualifications);
    diff('home_address',     current.home_address,      home_address);
    diff('location',         current.location,          locationToStore);
    diff('nic_number',       current.nic_number,        nicToStore);
    diff('gender',           current.gender,            gender);
    diff('experience_level', current.experience_level,  experience_level || null);

    const newLiveIn = toBool(req.body.willing_to_live_in);
    if (newLiveIn !== null) diff('willing_to_live_in', !!current.willing_to_live_in, newLiveIn);
    const newHospital = toBool(req.body.willing_to_stay_at_hospital);
    if (newHospital !== null) diff('willing_to_stay_at_hospital', !!current.willing_to_stay_at_hospital, newHospital);

    if (newProfilePicture && current.profile_picture_url !== profilePictureUrl) {
      changes['profile_picture'] = { from: current.profile_picture_url, to: profilePictureUrl };
    }

    const oldDob = current.date_of_birth ? new Date(current.date_of_birth).toISOString().substring(0, 10) : null;
    const newDob = date_of_birth || null;
    if (oldDob !== newDob) changes['date_of_birth'] = { from: oldDob, to: newDob };

    const oldRoles = (Array.isArray(current.applied_roles) ? current.applied_roles : [])
      .map(r => r.replace(/\{|\}/g, '').trim()).filter(Boolean).sort();
    const newRoles = [...rolesArray].sort();
    if (oldRoles.join(',') !== newRoles.join(',')) {
      changes['applied_roles'] = { from: oldRoles, to: newRoles };
    }

    if (secondaryPhoneNumbers) {
      const oldSecondary = Array.isArray(current.secondary_phone_numbers) ? current.secondary_phone_numbers : [];
      if (oldSecondary.join(',') !== secondaryPhoneNumbers.join(',')) {
        changes['secondary_phone_numbers'] = { from: oldSecondary, to: secondaryPhoneNumbers };
      }
    }

    if (Object.keys(changes).length > 0) {
      try {
        const actorName = await getActorName(req.user.user_id);
        await logActivity({
          actorUserId: req.user.user_id,
          actorName,
          actorRole: extractActorRole(req.user.role),
          actionType: 'APPLICATION_UPDATED',
          entityType: 'STAFF_APPLICATION',
          entityId: String(applicationId),
          details: { applicant_name: current.full_name, changes },
        });
      } catch (logErr) {
        console.error('Activity log failed (update):', logErr.message);
      }
    }

    res.status(200).json({ status: 'success', data: updated.rows[0] });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ message: error.message });
    console.error('Update Application Error:', error);
    res.status(500).json({ message: 'Error updating application', error: error.message });
  }
};

exports.getAvailableStaffByRole = async (req, res) => {
    const { role } = req.query; // ?role=CAREGIVER or ?role=NURSE

    try {
        // We join users table to check the role, and staff_profiles for the status
        const query = `
            SELECT 
                s.staff_profile_id as staff_id, 
                s.full_name, 
                s.profile_picture_url,
                s.gender,
                s.willing_to_live_in,
                u.mobile_number
            FROM staff_profiles s
            JOIN users u ON s.user_id = u.user_id
            WHERE s.current_status = 'AVAILABLE' 
            AND u.role @> ARRAY[$1]::user_role_enum[] -- Checks if the role array contains the requested role
        `;

        const result = await db.query(query, [role]);

        res.status(200).json({
            status: 'success',
            results: result.rows.length,
            data: result.rows
        });

    } catch (error) {
        console.error("Fetch Staff Error:", error);
        res.status(500).json({ message: "Error fetching available staff" });
    }
};

// Staff login with temporary password handling
exports.staffLogin = async (req, res) => {
    const { email, password } = req.body;

    try {
        // 1. Find User by Email (staff login uses email, not mobile)
        const userResult = await db.query(
            'SELECT user_id, password_hash, role, is_active, is_email_verified FROM users WHERE email = $1',
            [email]
        );

        if (userResult.rows.length === 0) {
            return res.status(401).json({ message: "Invalid credentials" });
        }

        const user = userResult.rows[0];

        // 2. Security Checks
        if (!user.is_active) {
            return res.status(403).json({ message: "Account is deactivated. Contact admin." });
        }

        if (!user.is_email_verified) {
            return res.status(403).json({ message: "Please verify your email first." });
        }

        const isMatch = await bcrypt.compare(password, user.password_hash);
        if (!isMatch) {
            return res.status(401).json({ message: "Invalid credentials" });
        }

        // 3. Check if user has staff profile
        const staffProfileResult = await db.query(
            'SELECT staff_profile_id, full_name, verification_status, portal_access_disabled FROM staff_profiles WHERE user_id = $1',
            [user.user_id]
        );

        if (staffProfileResult.rows.length === 0) {
            return res.status(403).json({ message: "No staff profile found. Please complete your application first." });
        }

        if (staffProfileResult.rows[0].portal_access_disabled) {
            return res.status(403).json({ code: 'STAFF_PORTAL_DISABLED', message: "Your staff dashboard access has been disabled. Please contact admin." });
        }

        // 4. Check if this is a temporary password
        // We use a more robust approach to detect temp passwords:
        // 1. Check if the password matches our temp password pattern (8 chars, lowercase letters and numbers only)
        // 2. Temp passwords are only generated for new users during application acceptance
        const isTempPassword = /^[a-z0-9]{8}$/.test(password) && 
                               password.length === 8 && 
                               !/[A-Z]/.test(password) && // No uppercase letters
                               !/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(password); // No special characters
        
        // 5. Generate JWT Token
        const staffProfile = staffProfileResult.rows[0];
        const token = jwt.sign(
            { 
                id: user.user_id, 
                role: user.role,
                full_name: staffProfile.full_name,
                mobile_number: null // Staff login uses email, so mobile_number is not available here
            },
            process.env.JWT_SECRET,
            { expiresIn: process.env.JWT_EXPIRES_IN }
        );

        // 6. Send Response
        res.status(200).json({
            status: 'success',
            token,
            requires_password_change: isTempPassword,
            data: {
                user_id: user.user_id,
                email: email,
                staff_info: {
                    staff_id: staffProfileResult.rows[0].staff_profile_id,
                    name: staffProfileResult.rows[0].full_name,
                    status: staffProfileResult.rows[0].verification_status
                }
            }
        });

    } catch (error) {
        console.error("Staff Login Error:", error);
        res.status(500).json({ message: "Server error during login" });
    }
};

// Change password for staff members (first-time or subsequent)
exports.changeStaffPassword = async (req, res) => {
    const { current_password, new_password } = req.body;
    const userId = req.user.user_id; // Get user ID from JWT token

    try {
        // 1. Validate input
        if (!current_password || !new_password) {
            return res.status(400).json({ message: "Current password and new password are required." });
        }

        if (new_password.length < 6) {
            return res.status(400).json({ message: "New password must be at least 6 characters long." });
        }

        // 2. Get current user password
        const userResult = await db.query(
            'SELECT password_hash FROM users WHERE user_id = $1',
            [userId]
        );

        if (userResult.rows.length === 0) {
            return res.status(404).json({ message: "User not found." });
        }

        // 3. Verify current password
        const isCurrentPasswordValid = await bcrypt.compare(current_password, userResult.rows[0].password_hash);
        if (!isCurrentPasswordValid) {
            return res.status(401).json({ message: "Current password is incorrect." });
        }

        // 4. Hash new password
        const salt = await bcrypt.genSalt(12);
        const hashedNewPassword = await bcrypt.hash(new_password, salt);

        // 5. Update password
        await db.query(
            'UPDATE users SET password_hash = $1 WHERE user_id = $2',
            [hashedNewPassword, userId]
        );

        // 6. Generate new token (optional, but good practice)
        // Get user details for token payload
        const userDetailsResult = await db.query(
            'SELECT mobile_number FROM users WHERE user_id = $1',
            [userId]
        );
        
        const staffProfileResult = await db.query(
            'SELECT full_name FROM staff_profiles WHERE user_id = $1',
            [userId]
        );
        
        const userMobile = userDetailsResult.rows[0]?.mobile_number || null;
        const userFullName = staffProfileResult.rows[0]?.full_name || null;
        
        const token = jwt.sign(
            { 
                id: userId, 
                role: req.user.role,
                full_name: userFullName,
                mobile_number: userMobile
            },
            process.env.JWT_SECRET,
            { expiresIn: process.env.JWT_EXPIRES_IN }
        );

        res.status(200).json({
            status: 'success',
            message: 'Password changed successfully.',
            token,
            requires_password_change: false
        });

    } catch (error) {
        console.error("Change Password Error:", error);
        res.status(500).json({ message: "Server error during password change." });
    }
};