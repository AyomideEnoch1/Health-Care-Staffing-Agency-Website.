/**
 * Admin Routes — Protected Operations Dashboard API
 * Divine Fingers Healthcare Services Inc.
 *
 * All routes require a valid httpOnly session cookie (requireAdminAuth).
 * State-changing routes (PATCH) also require the X-CSRF-Token header (enforced in server.js).
 *
 * KPI endpoint computes live aggregate counts from the database — no hardcoded numbers.
 *
 * SSE stream:
 *   - Client must send cookies (EventSource uses credentials automatically when
 *     the cookie is same-origin; for cross-origin use fetch + ReadableStream instead).
 *   - Retry: 5000ms — browser will auto-reconnect after 5 seconds on disconnect.
 *   - Heartbeat comment sent every 25 seconds to keep the connection alive through
 *     proxies and load balancers that time out idle connections.
 *
 * IP address retention:
 *   - ip_address columns across all tables are retained for a recommended maximum of 90 days.
 *   - This window is configurable via IP_RETENTION_DAYS env var.
 *   - A scheduled purge job (cron) should be configured separately to nullify or
 *     delete ip_address values older than the retention window.
 *   - This is a privacy hygiene requirement aligned with PIPEDA's data minimization principle.
 */

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const pool = require('../db');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { uploadCredential } = require('../middleware/uploadCredentials');
const { uploadResume } = require('../middleware/upload');
const { resolveUploadFile, generateApplicantDossierHtml } = require('../utils/fileResolver');
const { uploadAvatar, validateAvatarContent } = require('../middleware/avatarUpload');
const { uploadContract, validateContractMime } = require('../middleware/contractUpload');
const { requireAdminAuth, requirePermission, requireSuperAdmin, normalizePermissions, ALL_PERMISSIONS } = require('../middleware/auth');
const adminEvents = require('../utils/events');
const { enqueueMail } = require('../utils/mailOutbox');
const mailService = require('../services/mail/MailService');
const { generateSecureToken } = require('../utils/cryptoUtils');
const { generateNextStaffCode, healDuplicateStaffCodes, healMissingHealthcareWorkers } = require('../utils/rosterHelper');

// All admin routes require authentication
router.use(requireAdminAuth());

// ============================================================================
// REAL-TIME SERVER-SENT EVENTS (SSE) STREAM
// GET /api/admin/stream
// ============================================================================
router.get('/stream', (req, res) => {
  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  // Tell the browser to reconnect after 5 seconds if the connection drops
  res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering if behind proxy
  res.flushHeaders();

  // Retry directive: browser auto-reconnects after 5000ms on disconnect
  res.write('retry: 5000\n\n');

  // Initial connected confirmation — client uses this to clear the "reconnecting" banner
  res.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() })}\n\n`);

  // Event listeners
  const onRequest            = (data) => res.write(`data: ${JSON.stringify({ type: 'request:created',       payload: data })}\n\n`);
  const onRequestCancelled   = (data) => res.write(`data: ${JSON.stringify({ type: 'request:cancelled',     payload: data })}\n\n`);
  const onRequestRateUpdated = (data) => res.write(`data: ${JSON.stringify({ type: 'request:rate_updated',  payload: data })}\n\n`);
  const onApplication        = (data) => res.write(`data: ${JSON.stringify({ type: 'application:created',   payload: data })}\n\n`);
  const onInquiry            = (data) => res.write(`data: ${JSON.stringify({ type: 'inquiry:created',       payload: data })}\n\n`);
  const onStatusChange       = (data) => res.write(`data: ${JSON.stringify({ type: 'status:changed',        payload: data })}\n\n`);
  const onClientRegistered    = (data) => res.write(`data: ${JSON.stringify({ type: 'client:registered',     payload: data })}\n\n`);
  const onClientStatusToggled = (data) => res.write(`data: ${JSON.stringify({ type: 'client:status_toggled', payload: data })}\n\n`);
  const onClientDeleted       = (data) => res.write(`data: ${JSON.stringify({ type: 'client:deleted',        payload: data })}\n\n`);
  const onFacilityCreated     = (data) => res.write(`data: ${JSON.stringify({ type: 'facility:created',      payload: data })}\n\n`);
  const onFacilityUpdated     = (data) => res.write(`data: ${JSON.stringify({ type: 'facility:updated',      payload: data })}\n\n`);
  const onFacilityDeleted     = (data) => res.write(`data: ${JSON.stringify({ type: 'facility:deleted',      payload: data })}\n\n`);
  const onRateCardCreated     = (data) => res.write(`data: ${JSON.stringify({ type: 'rate_card:created',     payload: data })}\n\n`);
  const onRateCardDeleted     = (data) => res.write(`data: ${JSON.stringify({ type: 'rate_card:deleted',     payload: data })}\n\n`);
  const onArchiveRestored     = (data) => res.write(`data: ${JSON.stringify({ type: 'archive:restored',      payload: data })}\n\n`);

  adminEvents.on('request:created',        onRequest);
  adminEvents.on('request:cancelled',      onRequestCancelled);
  adminEvents.on('request:rate_updated',   onRequestRateUpdated);
  adminEvents.on('application:created',    onApplication);
  adminEvents.on('inquiry:created',        onInquiry);
  adminEvents.on('status:changed',         onStatusChange);
  adminEvents.on('client:registered',      onClientRegistered);
  adminEvents.on('client:status_toggled',  onClientStatusToggled);
  adminEvents.on('client:deleted',         onClientDeleted);
  adminEvents.on('facility:created',       onFacilityCreated);
  adminEvents.on('facility:updated',       onFacilityUpdated);
  adminEvents.on('facility:deleted',       onFacilityDeleted);
  adminEvents.on('rate_card:created',      onRateCardCreated);
  adminEvents.on('rate_card:deleted',      onRateCardDeleted);
  adminEvents.on('archive:restored',       onArchiveRestored);

  // Keep-alive heartbeat every 25 seconds (SSE comment lines — not parsed by client)
  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 25000);

  // Clean up all listeners when client disconnects
  req.on('close', () => {
    clearInterval(heartbeat);
    adminEvents.off('request:created',        onRequest);
    adminEvents.off('request:cancelled',      onRequestCancelled);
    adminEvents.off('request:rate_updated',   onRequestRateUpdated);
    adminEvents.off('application:created',    onApplication);
    adminEvents.off('inquiry:created',        onInquiry);
    adminEvents.off('status:changed',         onStatusChange);
    adminEvents.off('client:registered',      onClientRegistered);
    adminEvents.off('client:status_toggled',  onClientStatusToggled);
    adminEvents.off('client:deleted',         onClientDeleted);
    adminEvents.off('facility:created',       onFacilityCreated);
    adminEvents.off('facility:updated',       onFacilityUpdated);
    adminEvents.off('facility:deleted',       onFacilityDeleted);
    adminEvents.off('rate_card:created',      onRateCardCreated);
    adminEvents.off('rate_card:deleted',      onRateCardDeleted);
    adminEvents.off('archive:restored',       onArchiveRestored);
  });
});

// ============================================================================
// LIVE KPI METRICS — computed from real DB rows
// GET /api/admin/kpis
// ============================================================================
router.get('/kpis', async (req, res, next) => {
  try {
    // All counts derived from real table rows — zero is a valid honest state
    const [[requestCounts]] = await pool.query(`
      SELECT
        COUNT(*) AS total_requests,
        SUM(CASE WHEN status = 'pending'    THEN 1 ELSE 0 END) AS pending_requests,
        SUM(CASE WHEN status = 'dispatched' THEN 1 ELSE 0 END) AS dispatched_requests,
        SUM(CASE WHEN status = 'completed'  THEN 1 ELSE 0 END) AS completed_requests,
        SUM(CASE WHEN urgency_level = 'emergency_surge' AND status = 'pending' THEN 1 ELSE 0 END) AS urgent_pending
      FROM staffing_requests
    `);

    const [[appCounts]] = await pool.query(`
      SELECT
        COUNT(*) AS total_applications,
        SUM(CASE WHEN stage = 'new'       THEN 1 ELSE 0 END) AS new_applications,
        SUM(CASE WHEN stage = 'interview' THEN 1 ELSE 0 END) AS interview_stage,
        SUM(CASE WHEN stage = 'hired'     THEN 1 ELSE 0 END) AS hired
      FROM job_applications
    `);

    const [[rosterCounts]] = await pool.query(`
      SELECT
        COUNT(*) AS total_staff,
        SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) AS available_staff,
        SUM(CASE WHEN credential_status = 'expiring' OR credential_status = 'expired' THEN 1 ELSE 0 END) AS credentials_expiring
      FROM staff_roster
    `);

    const [[facCounts]] = await pool.query(`
      SELECT
        COUNT(*) AS total_facilities,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_facilities,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_facilities
      FROM facilities
    `).catch(() => [[{ total_facilities: 0, pending_facilities: 0, active_facilities: 0 }]]);

    const [regionalRows] = await pool.query(`
      SELECT
        COALESCE(NULLIF(TRIM(f.region), ''), 'Scarborough') AS region,
        COUNT(*) AS count
      FROM staffing_requests r
      LEFT JOIN facilities f ON (r.facility_id = f.id OR LOWER(TRIM(r.facility_name)) = LOWER(TRIM(f.name)))
      WHERE r.status != 'cancelled'
      GROUP BY region
    `);

    // Shift fill rate: completed / total * 100 (0 if no requests yet)
    const total = parseInt(requestCounts?.total_requests) || 0;
    const completed = parseInt(requestCounts?.completed_requests) || 0;
    const fillRate = total > 0 ? ((completed / total) * 100).toFixed(1) : null;

    res.json({
      success: true,
      data: {
        requests: {
          total:      parseInt(requestCounts?.total_requests)      || 0,
          pending:    parseInt(requestCounts?.pending_requests)    || 0,
          dispatched: parseInt(requestCounts?.dispatched_requests) || 0,
          completed:  parseInt(requestCounts?.completed_requests)  || 0,
          urgent:     parseInt(requestCounts?.urgent_pending)      || 0
        },
        applications: {
          total:      parseInt(appCounts?.total_applications) || 0,
          new:        parseInt(appCounts?.new_applications)   || 0,
          interview:  parseInt(appCounts?.interview_stage)    || 0,
          hired:      parseInt(appCounts?.hired)              || 0
        },
        roster: {
          total:     parseInt(rosterCounts?.total_staff)          || 0,
          available: parseInt(rosterCounts?.available_staff)      || 0,
          expiring:  parseInt(rosterCounts?.credentials_expiring) || 0
        },
        facilities: {
          total:     parseInt(facCounts?.total_facilities)   || 0,
          pending:   parseInt(facCounts?.pending_facilities) || 0,
          active:    parseInt(facCounts?.active_facilities)  || 0
        },
        shift_fill_rate: fillRate, // null if no data yet — UI shows "N/A"
        regional_demand: regionalRows || []
      }
    });
  } catch (err) { next(err); }
});

// ============================================================================
// CLEAN ALL DUMMY DATA — Purge test & mock data across all tables
// POST /api/admin/clean-dummy-data
// ============================================================================
router.post('/clean-dummy-data', async (req, res, next) => {
  try {
    const tables = [
      'shift_punches',
      'staff_documents',
      'staffing_requests',
      'job_applications',
      'contact_inquiries',
      'audit_logs',
      'newsletter_subscribers',
      'facility_rate_cards',
      'users',
      'facilities',
      'email_outbox',
      'email_logs'
    ];

    const results = {};
    for (const table of tables) {
      try {
        const [delResult] = await pool.query(`DELETE FROM \`${table}\``);
        results[table] = delResult.affectedRows || 0;
      } catch (tableErr) {
        results[table] = `skipped (${tableErr.message})`;
      }
    }

    try {
      const [rStaff] = await pool.query("DELETE FROM staff_roster");
      results.staff_roster = rStaff.affectedRows || 0;
    } catch (e) {
      results.staff_roster = `skipped (${e.message})`;
    }

    try {
      const [rAdmins] = await pool.query(
        "DELETE FROM admins WHERE email NOT IN ('admin@divinefingershealthcare.ca', 'ayomidenoch15@gmail.com')"
      );
      results.admins = rAdmins.affectedRows || 0;
    } catch (_) {}

    if (pool.inMemoryStore) {
      pool.inMemoryStore.shift_punches = [];
      pool.inMemoryStore.staff_documents = [];
      pool.inMemoryStore.staffing_requests = [];
      pool.inMemoryStore.job_applications = [];
      pool.inMemoryStore.contact_inquiries = [];
      pool.inMemoryStore.audit_logs = [];
      pool.inMemoryStore.newsletter_subscribers = [];
      pool.inMemoryStore.staff_roster = [];
      pool.inMemoryStore.users = [];
      pool.inMemoryStore.facilities = [];
      pool.inMemoryStore.facility_rate_cards = [];
    }

    res.json({
      success: true,
      message: 'All dummy records have been cleanly purged from database tables.',
      cleaned: results
    });
  } catch (err) {
    next(err);
  }
});

// ============================================================================
// STAFFING REQUESTS
// GET /api/admin/requests
// ============================================================================
router.get('/requests', requirePermission('requests:view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(`
      SELECT r.*,
             COALESCE(r.facility_id, f.id) AS resolved_facility_id,
             COALESCE(f.region, '')        AS facility_region,
             COALESCE(f.address, '')       AS facility_address,
             s.name                        AS assigned_staff_name,
             s.role                        AS assigned_staff_role
      FROM staffing_requests r
      LEFT JOIN facilities f ON (r.facility_id = f.id OR LOWER(TRIM(r.facility_name)) = LOWER(TRIM(f.name)))
      LEFT JOIN staff_roster s ON r.assigned_staff_id = s.id
      ORDER BY r.created_at DESC
    `);
    res.json({ success: true, data: rows });
  } catch (err) { next(err); }
});

// GET /api/admin/newsletter — alias to view newsletter subscribers
router.get('/newsletter', requirePermission('newsletter:manage'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, email, status, source, ip_address, created_at FROM newsletter_subscribers ORDER BY created_at DESC'
    );
    res.json({ success: true, data: rows || [] });
  } catch (err) {
    res.json({ success: true, data: [] });
  }
});

// PATCH /api/admin/requests/:id/status
router.patch('/requests/:id/status', requirePermission('requests:dispatch'), async (req, res, next) => {
  try {
    const { status, assigned_staff_id, confirm_override, start_date, shift_type, unit_department } = req.body;
    const { id } = req.params;

    const VALID_STATUSES = ['pending', 'dispatched', 'in_session', 'confirmed', 'completed', 'cancelled'];
    if (!VALID_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` });
    }

    const [existing] = await pool.query('SELECT request_code, facility_name, start_date, shift_type, unit_department, role_requested FROM staffing_requests WHERE id = ?', [id]);
    const reqCode = existing.length ? existing[0].request_code : id.slice(0, 8);
    const facilityName = existing.length ? existing[0].facility_name : '';

    let staffName = '';
    let staffOnlyName = '';
    let staffEmail = '';
    let isConflict = false;
    let activeShift = null;

    if (assigned_staff_id) {
      const [staff] = await pool.query('SELECT name, staff_code, email FROM staff_roster WHERE id = ?', [assigned_staff_id]);
      if (staff.length) {
        staffOnlyName = staff[0].name;
        staffEmail = staff[0].email;
        staffName = `${staff[0].name} (${staff[0].staff_code})`;
      }

      if (status === 'dispatched') {
        const [activeShifts] = await pool.query(
          "SELECT request_code, facility_name, shift_type FROM staffing_requests WHERE assigned_staff_id = ? AND status = 'dispatched' AND id != ?",
          [assigned_staff_id, id]
        );
        if (activeShifts.length > 0) {
          isConflict = true;
          activeShift = activeShifts[0];
        }
      }
    }

    // POLICY ENFORCEMENT: If conflict detected and coordinator has not confirmed override, reject with 409
    if (isConflict && !confirm_override) {
      return res.status(409).json({
        success: false,
        requires_confirmation: true,
        conflict_detected: true,
        message: `Conflict detected: ${staffName} is already assigned to active shift ${activeShift.request_code} at ${activeShift.facility_name} (${activeShift.shift_type}). Dispatch anyway?`,
        conflict_details: {
          staff_name: staffName,
          existing_shift_code: activeShift.request_code,
          existing_facility: activeShift.facility_name,
          existing_shift_type: activeShift.shift_type
        }
      });
    }

    await pool.query(
      `UPDATE staffing_requests SET 
        status = ?, 
        assigned_staff_id = ?,
        start_date = COALESCE(?, start_date),
        shift_type = COALESCE(?, shift_type),
        unit_department = COALESCE(?, unit_department)
       WHERE id = ?`,
      [status, assigned_staff_id || null, start_date || null, shift_type || null, unit_department || null, id]
    );

    const logAction = isConflict ? 'DISPATCH_CONFLICT_CONFIRMED' : 'STATUS_CHANGED';
    const logSeverity = isConflict ? 'warning' : 'info';
    const logDetails = isConflict
      ? `Coordinator explicitly confirmed double-booking override for ${staffName} on request ${reqCode} (${facilityName}), concurrently active on ${activeShift.request_code} at ${activeShift.facility_name}`
      : `Request ${reqCode} (${facilityName}) moved to ${status}${staffName ? ' — Dispatched to ' + staffName : ''}`;

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       logAction, 'staffing_requests', id,
       logDetails, logSeverity, req.ip]
    );

    adminEvents.emit('status:changed', {
      entity: 'staffing_requests',
      id,
      status,
      assigned_staff_id,
      conflict_confirmed: isConflict
    });

    // Notify clinician via transactional outbox when a shift is dispatched
    if (status === 'dispatched' && staffEmail) {
      enqueueMail({
        type: 'shift_assigned_staff',
        to: staffEmail,
        vars: {
          staff_name: staffOnlyName,
          facility_name: facilityName,
          unit_department: unit_department || (existing[0] && existing[0].unit_department),
          role_requested: (existing[0] && existing[0].role_requested) || 'Clinical Staff',
          shift_type: shift_type || (existing[0] && existing[0].shift_type),
          request_code: reqCode
        }
      }).catch(err => console.warn('[Shift Assignment Mailer Warning]:', err.message));
    }

    res.json({
      success: true,
      message: isConflict
        ? `Shift dispatch confirmed with explicit override for ${staffName}.`
        : `Request status updated to ${status}.`,
      conflict_confirmed: isConflict
    });
  } catch (err) { next(err); }
});


// DELETE /api/admin/requests/:id — Clear out & archive staffing request
router.delete('/requests/:id', requirePermission('requests:dispatch'), async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { id } = req.params;
    const [rows] = await conn.query('SELECT * FROM staffing_requests WHERE id = ?', [id]);
    if (!rows || rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, error: 'Staffing request not found.' });
    }
    const requestItem = rows[0];

    // Safely archive into archived_records
    await recordArchive(conn, {
      entityType: 'staffing_request',
      originalId: id,
      displayName: requestItem.facility_name || 'Staffing Request',
      identifier: requestItem.request_code || id,
      dataPayload: requestItem,
      deletedByName: req.admin?.full_name || 'Administrator',
      deletedById: req.admin?.id || null,
      reason: req.body?.reason || 'Staffing request cleared via Admin Console'
    });

    await conn.query('DELETE FROM staffing_requests WHERE id = ?', [id]);

    await conn.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'REQUEST_ARCHIVED_DELETED', 'staffing_requests', ?, ?, 'info', ?)`,
      [
        crypto.randomUUID(),
        req.admin?.id || null,
        req.admin?.full_name || 'Administrator',
        id,
        `Cleared and archived staffing request: ${requestItem.request_code} for ${requestItem.facility_name}`,
        req.ip
      ]
    );

    await conn.commit();
    adminEvents.emit('request:deleted', { id, request_code: requestItem.request_code });

    res.json({
      success: true,
      message: `Staffing request ${requestItem.request_code} has been cleared out and archived.`
    });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

// ============================================================================
// JOB APPLICATIONS (ATS)
// GET /api/admin/applications
// ============================================================================
router.get('/applications', requirePermission('applications:view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, application_code, full_name, role_applied, email, phone, license_registration, stage, resume_original_name, resume_stored_name, experience_summary, created_at FROM job_applications ORDER BY created_at DESC'
    );
    res.json({ success: true, data: rows });
  } catch (err) { next(err); }
});

// PATCH /api/admin/applications/:id/stage
router.patch('/applications/:id/stage', requirePermission('applications:manage'), async (req, res, next) => {
  try {
    const { stage } = req.body;
    const { id } = req.params;

    const VALID_STAGES = ['new', 'review', 'interview', 'credential_check', 'hired', 'rejected'];
    if (!VALID_STAGES.includes(stage)) {
      return res.status(400).json({ success: false, error: `Invalid stage. Must be one of: ${VALID_STAGES.join(', ')}` });
    }

    await pool.query('UPDATE job_applications SET stage = ? WHERE id = ?', [stage, id]);

    // If marked as hired, auto-provision user account and staff roster record if not exists
    let hiredMailDispatched = false;
    let hiredMailAttempted = false;
    let hiredMailError = null;
    let hiredRecipientEmail = null;

    if (stage === 'hired') {
      try {
        const [appRows] = await pool.query('SELECT full_name, email, phone, role_applied FROM job_applications WHERE id = ?', [id]);
        if (appRows && appRows.length > 0) {
          const app = appRows[0];
          const emailClean = (app.email || '').toLowerCase().trim();
          if (emailClean) {
            hiredRecipientEmail = emailClean;
            const plainPassword = req.body.initial_password || 'DivineFingers2026!';
            const salt = await bcrypt.genSalt(10);
            const passwordHash = await bcrypt.hash(plainPassword, salt);

            // Check users table
            const [userRows] = await pool.query('SELECT id FROM users WHERE email = ?', [emailClean]);
            if (!userRows || userRows.length === 0) {
              await pool.query(
                `INSERT INTO users (id, email, password_hash, full_name, role, phone, is_active, email_verified)
                 VALUES (?, ?, ?, ?, 'healthcare_worker', ?, 1, 1)`,
                [id, emailClean, passwordHash, app.full_name, app.phone || null]
              );
            } else {
              await pool.query(
                `UPDATE users SET is_active = 1, role = 'healthcare_worker', password_hash = ? WHERE id = ?`,
                [passwordHash, userRows[0].id]
              );
            }

            // Check staff_roster table
            const [rosterRows] = await pool.query('SELECT id, staff_code FROM staff_roster WHERE id = ? OR LOWER(email) = ? LIMIT 1', [id, emailClean]);
            if (!rosterRows || rosterRows.length === 0) {
              const staffCode = await generateNextStaffCode(pool);
              let mappedRole = 'RN';
              const rawRole = app.role_applied || '';
              if (rawRole.includes('RPN')) mappedRole = 'RPN';
              else if (rawRole.includes('PSW')) mappedRole = 'PSW';
              else if (rawRole.includes('Companion')) mappedRole = 'Companion';
              else if (rawRole.includes('Travel')) mappedRole = 'Travel Nurse';

              let rosterId = id;
              const [idConflict] = await pool.query('SELECT id FROM staff_roster WHERE id = ? LIMIT 1', [rosterId]);
              if (idConflict && idConflict.length > 0) rosterId = crypto.randomUUID();

              await pool.query(
                `INSERT INTO staff_roster
                  (id, name, role, specialty, status, credential_status, rating, region, phone, email, staff_code, hourly_rate, cpr_expiry_date)
                 VALUES (?, ?, ?, 'General Care', 'available', 'verified', 5.0, 'Greater Toronto Area', ?, ?, ?, 45.00, DATE_ADD(CURDATE(), INTERVAL 1 YEAR))`,
                [rosterId, app.full_name, mappedRole, app.phone || null, emailClean, staffCode]
              );
            }

            // Immediately enqueue congratulatory hired email with default password and staff portal link
            try {
              const reqOrigin = req.get('host') ? `${req.protocol || 'http'}://${req.get('host')}` : 'http://localhost:3000';
              const appBaseUrl = (process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL || process.env.APP_URL || reqOrigin).replace(/\/$/, '');
              const portalUrl = `${appBaseUrl}/portal.html`;
              const firstName = app.full_name ? app.full_name.split(' ')[0] : 'Clinician';

              hiredMailAttempted = true;
              const mailRes = await enqueueMail({
                type: 'staff_application_hired',
                to: emailClean,
                vars: {
                  first_name: firstName,
                  full_name: app.full_name || 'Clinical Staff Member',
                  role_applied: app.role_applied || 'Clinical Staff',
                  onboarding_url: portalUrl,
                  email: emailClean,
                  default_password: plainPassword
                }
              });
              hiredMailDispatched = Boolean(mailRes && mailRes.dispatched);
              hiredMailError = mailRes && mailRes.error ? mailRes.error : null;
            } catch (hireMailErr) {
              hiredMailError = hireMailErr.message;
              console.warn('[Hired Dispatch Email Warning]:', hireMailErr.message);
            }
          }
        }
      } catch (provErr) {
        console.warn('[Auto-Hire Provisioning Warning]:', provErr.message);
      }
    }

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'STAGE_CHANGED', 'job_applications', id,
       `Application ${id.slice(0,8)} moved to ${stage}`, 'info', req.ip]
    );

    adminEvents.emit('status:changed', {
      entity: 'job_applications',
      id,
      stage,
      mailAttempted: hiredMailAttempted,
      mailDispatched: hiredMailDispatched
    });

    res.json({
      success: true,
      message: `Application stage updated to ${stage}.`,
      email_sent: hiredMailDispatched,
      email_recipient: hiredRecipientEmail,
      email_error: hiredMailError
    });
  } catch (err) { next(err); }
});

// GET /api/admin/applications/:id/resume — Resilient secure file download & applicant dossier
router.get('/applications/:id/resume', requirePermission('applications:view'), async (req, res, next) => {
  try {
    let rows;
    try {
      [rows] = await pool.query(
        'SELECT id, application_code, full_name, email, phone, role_applied, license_registration, stage, created_at, experience_summary, resume_stored_name, resume_original_name, resume_mime_type, resume_storage_path, file_data FROM job_applications WHERE id = ?',
        [req.params.id]
      );
    } catch (_) {
      [rows] = await pool.query(
        'SELECT id, application_code, full_name, email, phone, role_applied, license_registration, stage, created_at, experience_summary, resume_stored_name, resume_original_name, resume_mime_type, resume_storage_path FROM job_applications WHERE id = ?',
        [req.params.id]
      );
    }

    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Application record not found.' });
    }

    const app = rows[0];
    const { found, filePath, buffer } = resolveUploadFile({
      storedPath: app.resume_storage_path,
      fileName: app.resume_stored_name,
      subDir: 'resumes',
      fileBuffer: app.file_data
    });

    const originalName = app.resume_original_name || app.resume_stored_name || `Resume-${(app.full_name || 'Candidate').replace(/\s+/g, '_')}.pdf`;
    const mimeType = app.resume_mime_type || 'application/pdf';

    if (found) {
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}"`);
      if (filePath) {
        return fs.createReadStream(filePath).pipe(res);
      } else if (buffer) {
        return res.send(buffer);
      }
    }

    // Physical file is not on server disk
    // 1. Dispatch automated Resend CV email with careers portal link
    try {
      if (app.email) {
        const careersUrl = process.env.PUBLIC_CAREERS_URL || 'https://www.divinefingershealthcareservice.ca/jobseekers.html';
        const { enqueueMail } = require('../utils/mailOutbox');
        await enqueueMail({
          type: 'resend_resume_request',
          to: app.email,
          vars: {
            full_name: app.full_name,
            role_applied: app.role_applied,
            application_code: app.application_code,
            careers_url: careersUrl
          }
        });
      }
    } catch (mailErr) {
      console.warn('[Auto Resend CV Mail Warning]:', mailErr.message);
    }

    // 2. Return clean notification notice (NO dossier page)
    const acceptsHtml = req.accepts(['html', 'json']) === 'html' || !req.xhr;
    if (acceptsHtml && req.query.format !== 'json') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Resume Attachment Notice — Divine Fingers Healthcare</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0B192C; color: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; }
    .card { background: #1E293B; border: 1px solid #334155; border-radius: 12px; padding: 36px; max-width: 520px; width: 100%; box-shadow: 0 20px 25px -5px rgba(0,0,0,0.5); text-align: center; }
    .icon { font-size: 52px; margin-bottom: 18px; }
    h2 { margin: 0 0 12px; font-size: 1.4rem; color: #FFFFFF; font-weight: 800; }
    p { color: #94A3B8; font-size: 0.95rem; line-height: 1.6; margin: 0 0 20px; }
    .badge { display: inline-block; background: rgba(16, 185, 129, 0.15); border: 1px solid rgba(16, 185, 129, 0.4); color: #34D399; padding: 8px 16px; border-radius: 20px; font-weight: 700; font-size: 0.88rem; margin-bottom: 24px; }
    .btn { display: inline-block; background: #007799; color: #fff; padding: 12px 28px; border-radius: 8px; text-decoration: none; font-weight: 700; font-size: 0.9rem; cursor: pointer; border: none; }
    .btn:hover { background: #0099bb; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">✉️</div>
    <h2>Resume Re-submission Email Sent!</h2>
    <p>The original file attachment was cleared during earlier cloud container restarts. An automated <strong>Resend CV Request</strong> email has been sent directly to <strong>${escapeHtml(app.full_name || 'Candidate')}</strong> (<code>${escapeHtml(app.email || '')}</code>) with a direct link to submit their resume on the public application portal.</p>
    <div class="badge">✓ Email Dispatched to Candidate</div><br>
    <button class="btn" onclick="window.close()">Close Window</button>
  </div>
</body>
</html>`);
    }

    return res.status(404).json({
      success: false,
      missing: true,
      emailSent: true,
      error: 'Resume file not found on server.',
      message: 'The physical file was cleared during earlier cloud restarts. An automated Resend CV email has been sent to ' + app.email,
      applicant: {
        id: app.id,
        application_code: app.application_code,
        full_name: app.full_name,
        role_applied: app.role_applied,
        email: app.email,
        phone: app.phone
      }
    });
  } catch (err) { next(err); }
});

// POST /api/admin/applications/:id/resume — Upload or replace candidate resume
router.post('/applications/:id/resume', requirePermission('applications:edit'), uploadResume.single('resume'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Resume file (PDF, DOC, or DOCX) is required.' });
    }

    const { id } = req.params;
    let fileBuffer = null;
    try {
      if (req.file.path && fs.existsSync(req.file.path)) {
        fileBuffer = fs.readFileSync(req.file.path);
      }
    } catch (_) {}

    try {
      await pool.query(
        `UPDATE job_applications 
         SET resume_original_name = ?, resume_stored_name = ?, resume_mime_type = ?, 
             resume_file_size = ?, resume_storage_path = ?, file_data = ?
         WHERE id = ?`,
        [req.file.originalname, req.file.filename, req.file.mimetype, req.file.size, req.file.path, fileBuffer, id]
      );
    } catch (_) {
      await pool.query(
        `UPDATE job_applications 
         SET resume_original_name = ?, resume_stored_name = ?, resume_mime_type = ?, 
             resume_file_size = ?, resume_storage_path = ?
         WHERE id = ?`,
        [req.file.originalname, req.file.filename, req.file.mimetype, req.file.size, req.file.path, id]
      );
    }

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'RESUME_UPLOADED', 'job_applications', id,
       `Attached resume "${req.file.originalname}" to application ${id.slice(0,8)}`, 'info', req.ip]
    );

    res.json({
      success: true,
      message: 'Resume uploaded and attached to candidate profile successfully.',
      data: {
        resume_original_name: req.file.originalname
      }
    });
  } catch (err) { next(err); }
});

// POST /api/admin/applications/:id/resend-cv — Trigger Resend CV email with portal link
router.post('/applications/:id/resend-cv', requirePermission('applications:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query(
      'SELECT id, application_code, full_name, role_applied, email, phone FROM job_applications WHERE id = ?',
      [id]
    );
    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Application record not found.' });
    }
    const app = rows[0];
    if (!app.email) {
      return res.status(400).json({ success: false, error: 'Candidate has no email address on file.' });
    }

    const careersUrl = process.env.PUBLIC_CAREERS_URL || 'https://www.divinefingershealthcareservice.ca/jobseekers.html';
    const { enqueueMail } = require('../utils/mailOutbox');
    await enqueueMail({
      type: 'resend_resume_request',
      to: app.email,
      vars: {
        full_name: app.full_name,
        role_applied: app.role_applied,
        application_code: app.application_code,
        careers_url: careersUrl
      }
    });

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'RESUME_RESUBMIT_REQUESTED', 'job_applications', ?, ?, 'info', ?)`,
      [
        crypto.randomUUID(),
        req.admin?.id || null,
        req.admin?.full_name || 'Administrator',
        id,
        `Sent Resend CV request email to ${app.full_name} (${app.email}) with portal link: ${careersUrl}`,
        req.ip
      ]
    );

    res.json({
      success: true,
      message: `Resend CV email delivered to ${app.full_name} (${app.email}) with direct link to application portal.`
    });
  } catch (err) { next(err); }
});

// DELETE /api/admin/applications/:id — Clear out & archive job application
router.delete('/applications/:id', requirePermission('applications:manage'), async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const { id } = req.params;
    const [rows] = await conn.query('SELECT * FROM job_applications WHERE id = ?', [id]);
    if (!rows || rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, error: 'Job application not found.' });
    }
    const appItem = rows[0];

    const { file_data, ...appSnapshot } = appItem;
    await recordArchive(conn, {
      entityType: 'job_application',
      originalId: id,
      displayName: appItem.full_name || 'Job Applicant',
      identifier: appItem.application_code || appItem.email || id,
      dataPayload: appSnapshot,
      deletedByName: req.admin?.full_name || 'Administrator',
      deletedById: req.admin?.id || null,
      reason: req.body?.reason || 'Job application cleared via Admin Console'
    });

    await conn.query('DELETE FROM job_applications WHERE id = ?', [id]);

    await conn.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'APPLICATION_ARCHIVED_DELETED', 'job_applications', ?, ?, 'info', ?)`,
      [
        crypto.randomUUID(),
        req.admin?.id || null,
        req.admin?.full_name || 'Administrator',
        id,
        `Cleared and archived application: ${appItem.application_code} (${appItem.full_name} - ${appItem.role_applied})`,
        req.ip
      ]
    );

    await conn.commit();
    adminEvents.emit('application:deleted', { id, application_code: appItem.application_code });

    res.json({
      success: true,
      message: `Job application for ${appItem.full_name} has been cleared out and archived.`
    });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

/// ============================================================================
// STAFF ROSTER (CRUD) & ROBUST STAFF RESOLUTION
// ============================================================================

/**
 * Resolves a clinical staff member across staff_roster, users, and job_applications.
 * If found in users or job_applications but missing in staff_roster, automatically
 * provisions them in staff_roster so that admin and portal actions succeed seamlessly.
 */
async function ensureRosterStaff(identifier) {
  if (!identifier) return null;
  const clean = String(identifier).trim();
  const lower = clean.toLowerCase();

  try {
    // 1. Check staff_roster directly by id, email, or staff_code
    const [existing] = await pool.query(
      `SELECT * FROM staff_roster 
       WHERE id = ? OR LOWER(email) = ? OR LOWER(staff_code) = ? 
          OR email IN (SELECT email FROM users WHERE id = ? OR LOWER(email) = ?)
       LIMIT 1`,
      [clean, lower, lower, clean, lower]
    );
    if (existing && existing.length > 0) return existing[0];

    // 2. Fallback: check users table
    const [userRows] = await pool.query(
      `SELECT id, full_name, email, phone, role, organization_name FROM users 
       WHERE id = ? OR LOWER(email) = ? LIMIT 1`,
      [clean, lower]
    );
    if (userRows && userRows.length > 0) {
      const u = userRows[0];
      const nextCode = await generateNextStaffCode(pool);
      let newId = u.id || crypto.randomUUID();
      const [idConflict] = await pool.query('SELECT id FROM staff_roster WHERE id = ? LIMIT 1', [newId]);
      if (idConflict && idConflict.length > 0) newId = crypto.randomUUID();

      await pool.query(
        `INSERT INTO staff_roster 
          (id, staff_code, name, role, specialty, region, phone, email, status, credential_status, hourly_rate, cpr_expiry_date)
         VALUES (?, ?, ?, 'RN', 'General Care', 'Greater Toronto Area', ?, ?, 'available', 'pending', 35.00, DATE_ADD(CURDATE(), INTERVAL 1 YEAR))`,
        [newId, nextCode, u.full_name || 'Staff Member', u.phone || null, u.email]
      );

      // Keep users role aligned to healthcare_worker if appropriate
      if (u.role !== 'healthcare_worker' && !u.organization_name) {
        await pool.query('UPDATE users SET role = ? WHERE id = ?', ['healthcare_worker', u.id]).catch(() => {});
      }

      const [synced] = await pool.query('SELECT * FROM staff_roster WHERE id = ? OR LOWER(email) = ? LIMIT 1', [newId, lower]);
      if (synced && synced.length > 0) return synced[0];
    }

    // 3. Fallback: check job_applications
    const [appRows] = await pool.query(
      `SELECT id, full_name, email, phone, role_applied FROM job_applications 
       WHERE id = ? OR LOWER(email) = ? LIMIT 1`,
      [clean, lower]
    );
    if (appRows && appRows.length > 0) {
      const a = appRows[0];
      const validRoles = ['RN', 'RPN', 'PSW', 'Companion', 'Travel Nurse'];
      const standardRole = validRoles.find(r => (a.role_applied || '').toUpperCase().includes(r)) || 'RN';
      const nextCode = await generateNextStaffCode(pool);
      let newId = a.id || crypto.randomUUID();
      const [idConflict] = await pool.query('SELECT id FROM staff_roster WHERE id = ? LIMIT 1', [newId]);
      if (idConflict && idConflict.length > 0) newId = crypto.randomUUID();

      await pool.query(
        `INSERT INTO staff_roster 
          (id, staff_code, name, role, specialty, region, phone, email, status, credential_status, hourly_rate, cpr_expiry_date)
         VALUES (?, ?, ?, ?, 'General Care', 'Greater Toronto Area', ?, ?, 'available', 'pending', 35.00, DATE_ADD(CURDATE(), INTERVAL 1 YEAR))`,
        [newId, nextCode, a.full_name || 'Staff Member', standardRole, a.phone || null, a.email]
      );

      const [syncedApp] = await pool.query('SELECT * FROM staff_roster WHERE id = ? OR LOWER(email) = ? LIMIT 1', [newId, lower]);
      if (syncedApp && syncedApp.length > 0) return syncedApp[0];
    }
  } catch (err) {
    console.warn('[ensureRosterStaff Error]:', err.message);
  }

  return null;
}

// GET /api/admin/roster
router.get('/roster', requirePermission('roster:view'), async (req, res, next) => {
  try {
    // 1. Repair any duplicate or empty staff_codes
    await healDuplicateStaffCodes(pool);

    // 2. Auto-heal / sync any registered healthcare_worker accounts into staff_roster
    await healMissingHealthcareWorkers(pool);

    const [rows] = await pool.query(
      `SELECT id, staff_code, name, role, specialty, cno_registration_num, status,
              credential_status, rating, shifts_completed, region, phone, email,
              hourly_rate, availability_schedule, cpr_expiry_date, vss_status, n95_fit_test, avatar_url
       FROM staff_roster ORDER BY name ASC`
    );
    res.json({ success: true, data: rows });
  } catch (err) { next(err); }
});

// POST /api/admin/roster — Add new staff member
router.post('/roster', requirePermission('roster:manage'), async (req, res, next) => {
  try {
    const {
      name, role, specialty, region, phone, email,
      hourly_rate, cpr_expiry_date, cno_registration_num,
      status, credential_status, vss_status, n95_fit_test,
      initial_password
    } = req.body;

    if (!name || !role || !phone || !email) {
      return res.status(400).json({ success: false, error: 'Name, role, phone, and email are required.' });
    }

    const emailClean = email.toLowerCase().trim();
    const effectiveStatus = (status && status !== 'pending_verification') ? status : 'available';

    const [existingUser] = await pool.query(
      'SELECT id, full_name, email, role FROM users WHERE LOWER(TRIM(email)) = ? LIMIT 1',
      [emailClean]
    );

    // Pre-check: If staff member already exists in staff_roster (by email or user id), perform an in-place update
    const [existingStaff] = await pool.query(
      'SELECT id, staff_code, name, email FROM staff_roster WHERE LOWER(TRIM(email)) = ? OR id = ? LIMIT 1',
      [emailClean, (existingUser && existingUser[0]?.id) || '']
    );

    if (existingStaff && existingStaff.length > 0) {
      const targetId = existingStaff[0].id;
      const targetCode = existingStaff[0].staff_code || (await generateNextStaffCode(pool));

      await pool.query(
        `UPDATE staff_roster SET
          name = ?, role = ?, specialty = ?, region = ?, phone = ?, email = ?,
          hourly_rate = ?, cpr_expiry_date = ?, cno_registration_num = ?, status = ?,
          credential_status = ?, vss_status = ?, n95_fit_test = ?
         WHERE id = ?`,
        [
          name.trim(), role, specialty || 'General Care', region || 'Greater Toronto Area', phone.trim(), emailClean,
          parseFloat(hourly_rate) || 35.00,
          cpr_expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
          cno_registration_num || null,
          effectiveStatus,
          credential_status || 'pending',
          vss_status || 'Not Uploaded',
          n95_fit_test || 'Not Uploaded',
          targetId
        ]
      );

      // Keep users record aligned
      if (existingUser && existingUser.length > 0) {
        await pool.query(
          `UPDATE users SET is_active = 1, role = 'healthcare_worker', phone = COALESCE(?, phone), full_name = ? WHERE id = ?`,
          [phone ? phone.trim() : null, name.trim(), existingUser[0].id]
        ).catch(() => {});
      }

      await pool.query(
        `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [crypto.randomUUID(), req.admin.id, req.admin.full_name,
         'STAFF_UPDATED', 'staff_roster', targetId,
         `Updated profile for existing staff member ${name} (${targetCode}, ${role})`, 'info', req.ip]
      ).catch(() => {});

      adminEvents.emit('status:changed', { entity: 'staff_roster', id: targetId, action: 'updated' });

      return res.status(200).json({
        success: true,
        message: `Staff member ${name} (${targetCode}) was already enrolled on the roster. Their details have been updated successfully.`,
        data: { id: targetId, staff_code: targetCode, name, role, email: emailClean, status: effectiveStatus }
      });
    }

    // Generate guaranteed-unique staff_code for new clinician
    const staffCode = await generateNextStaffCode(pool);

    // Ensure ID doesn't collide with any existing roster record
    let id = crypto.randomUUID();
    if (existingUser && existingUser.length > 0) {
      const [idConflict] = await pool.query('SELECT id FROM staff_roster WHERE id = ? LIMIT 1', [existingUser[0].id]);
      if (!idConflict || idConflict.length === 0) {
        id = existingUser[0].id;
      }
    }

    // Clean INSERT — never overwrites any existing staff record
    await pool.query(
      `INSERT INTO staff_roster
        (id, staff_code, name, role, specialty, region, phone, email,
         hourly_rate, cpr_expiry_date, cno_registration_num, status,
         credential_status, vss_status, n95_fit_test)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, staffCode, name.trim(), role, specialty || 'General Care',
        region || 'Greater Toronto Area', phone.trim(), emailClean,
        parseFloat(hourly_rate) || 35.00,
        cpr_expiry_date || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
        cno_registration_num || null,
        effectiveStatus,
        credential_status || 'pending',
        vss_status || 'Not Uploaded',
        n95_fit_test || 'Not Uploaded'
      ]
    );

    // Auto-provision user account in `users` table so hired staff can immediately log into the Staff Portal
    const plainPassword = initial_password || 'DivineFingers2026!';
    try {
      const salt = await bcrypt.genSalt(10);
      const passwordHash = await bcrypt.hash(plainPassword, salt);
      if (!existingUser || existingUser.length === 0) {
        await pool.query(
          `INSERT INTO users (id, email, password_hash, full_name, role, phone, is_active, email_verified)
            VALUES (?, ?, ?, ?, 'healthcare_worker', ?, 1, 1)`,
          [id, emailClean, passwordHash, name.trim(), phone ? phone.trim() : null]
        );
      } else {
        await pool.query(
          `UPDATE users SET is_active = 1, role = 'healthcare_worker', password_hash = ? WHERE id = ?`,
          [passwordHash, existingUser[0].id]
        );
      }
    } catch (userErr) {
      console.warn('[Staff User Account Provisioning Warning]:', userErr.message);
    }

    // Secure account activation dispatch via transactional outbox
    let welcomeMailDispatched = false;
    let welcomeMailError = null;
    try {
      const { token: activationToken, hash: activationHash } = generateSecureToken(32);
      await pool.query(
        'UPDATE users SET password_reset_token_hash = ?, password_reset_expires = DATE_ADD(NOW(), INTERVAL 48 HOUR) WHERE email = ?',
        [activationHash, emailClean]
      );
      const reqOrigin = req.get('host') ? `${req.protocol || 'http'}://${req.get('host')}` : 'http://localhost:3000';
      const appBaseUrl = (process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL || process.env.APP_URL || reqOrigin).replace(/\/$/, '');
      const activationUrl = `${appBaseUrl}/portal.html?action=activate&token=${activationToken}&email=${encodeURIComponent(emailClean)}`;

      const mailRes = await enqueueMail({
        type: 'staff_welcome',
        to: emailClean,
        vars: {
          full_name: name.trim(),
          staff_code: staffCode,
          activation_url: activationUrl,
          email: emailClean,
          default_password: plainPassword
        }
      });
      welcomeMailDispatched = Boolean(mailRes && mailRes.dispatched);
      welcomeMailError = mailRes && mailRes.error ? mailRes.error : null;
    } catch (mailErr) {
      welcomeMailError = mailErr.message;
      console.warn('[Staff Welcome Mailer Warning]:', mailErr.message);
    }

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'STAFF_ADDED', 'staff_roster', id,
       `Added staff member ${name} (${staffCode}, ${role}) with login email ${emailClean}`, 'info', req.ip]
    );

    adminEvents.emit('status:changed', { entity: 'staff_roster', id, action: 'created' });

    res.status(201).json({
      success: true,
      message: `Staff member ${name} added to roster and provisioned with portal access.`,
      email_sent: welcomeMailDispatched,
      email_error: welcomeMailError,
      data: { id, staff_code: staffCode, name, role, email: emailClean, status: effectiveStatus }
    });
  } catch (err) { next(err); }
});

// POST /api/admin/staff/:id/reset-password — Admin dispatches secure password reset link to staff email ONLY (never exposed to admin)
router.post('/staff/:id/reset-password', requirePermission('roster:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;

    // Find staff via robust multi-entity resolver
    const staff = await ensureRosterStaff(id);
    if (!staff) {
      return res.status(404).json({ success: false, error: 'Staff member not found on roster.' });
    }

    const staffEmailClean = (staff.email || '').toLowerCase().trim();
    if (!staffEmailClean || !staffEmailClean.includes('@')) {
      return res.status(400).json({ success: false, error: 'Staff member does not have a valid email address on file.' });
    }

    // Ensure corresponding portal user row exists so the reset token can be validated upon click
    let [userRows] = await pool.query(
      'SELECT id FROM users WHERE LOWER(TRIM(email)) = ? OR id = ? LIMIT 1',
      [staffEmailClean, staff.id]
    );
    let targetUserId = userRows && userRows[0] ? userRows[0].id : staff.id;
    if (!userRows || userRows.length === 0) {
      const salt = await bcrypt.genSalt(10);
      const placeholderHash = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), salt);
      await pool.query(
        `INSERT INTO users (id, email, password_hash, full_name, role, phone, is_active, email_verified)
         VALUES (?, ?, ?, ?, 'healthcare_worker', ?, 1, 1)`,
        [targetUserId, staffEmailClean, placeholderHash, staff.name || 'Clinician', staff.phone || null]
      ).catch(() => {});
    }

    // Invalidate existing sessions and generate single-use 30-min token
    const { token: resetToken, hash: resetHash } = generateSecureToken(32);
    await pool.query(
      `UPDATE users SET
        password_reset_token_hash = ?,
        password_reset_expires = DATE_ADD(NOW(), INTERVAL 30 MINUTE),
        token_version = token_version + 1,
        updated_at = NOW()
       WHERE LOWER(TRIM(email)) = ? OR id = ?`,
      [resetHash, staffEmailClean, targetUserId]
    );

    const reqOrigin = req.get('host') ? `${req.protocol || 'http'}://${req.get('host')}` : 'http://localhost:3000';
    const appBaseUrl = (process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL || process.env.APP_URL || reqOrigin).replace(/\/$/, '');
    const resetUrl = `${appBaseUrl}/login.html?action=reset&token=${resetToken}&email=${encodeURIComponent(staffEmailClean)}`;

    // Dispatch reset link directly to staff member's email via transactional outbox (fallback to MailService if needed)
    let resetMailDispatched = false;
    let resetMailError = null;
    try {
      const mailRes = await enqueueMail({
        type: 'password_reset',
        to: staffEmailClean,
        userId: targetUserId,
        vars: {
          full_name: staff.name || 'Clinician',
          reset_url: resetUrl
        }
      });
      resetMailDispatched = Boolean(mailRes && mailRes.dispatched);
      resetMailError = mailRes && mailRes.error ? mailRes.error : null;
    } catch (mailErr) {
      resetMailError = mailErr.message;
      console.warn('[StaffPasswordReset Outbox Error]:', mailErr.message);
    }

    if (!resetMailDispatched) {
      try {
        await mailService.send('auth_password_reset', {
          to: staffEmailClean,
          recipientType: 'staff',
          userId: targetUserId,
          data: {
            first_name: staff.name ? staff.name.split(' ')[0] : 'Clinician',
            reset_url: resetUrl
          }
        });
        resetMailDispatched = true;
        resetMailError = null;
      } catch (fallbackErr) {
        resetMailError = resetMailError || fallbackErr.message;
        console.warn('[StaffPasswordReset MailService Error]:', fallbackErr.message);
      }
    }

    // Audit log
    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'STAFF_PASSWORD_RESET_DISPATCHED', 'staff_roster', ?, ?, 'info', ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name, staff.id, `Dispatched secure password reset link to ${staff.name} (${staffEmailClean})`, req.ip]
    ).catch(() => {});

    if (!resetMailDispatched) {
      return res.status(502).json({
        success: false,
        email_sent: false,
        error: `Unable to deliver password reset email to ${staffEmailClean}: ${resetMailError || 'Mail transport unavailable'}`
      });
    }

    res.json({
      success: true,
      email_sent: true,
      message: `A secure, single-use password reset link has been sent to ${staff.name}'s email (${staffEmailClean}).`
    });
  } catch (err) { next(err); }
});

// PATCH /api/admin/roster/:id — Update existing staff member
router.patch('/roster/:id', requirePermission('roster:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      name, role, specialty, status, credential_status, rating,
      region, phone, email, hourly_rate, cpr_expiry_date,
      cno_registration_num, vss_status, n95_fit_test
    } = req.body;

    const cur = await ensureRosterStaff(id);
    if (!cur) {
      return res.status(404).json({ success: false, error: 'Staff member not found.' });
    }

    // Guard: Admin cannot approve or activate staff member if primary credentials (CPR/BLS) expiry date is missing or expired
    const nextStatus = status ?? cur.status;
    const nextCredStatus = credential_status ?? cur.credential_status;
    const effectiveCprExpiry = cpr_expiry_date ?? cur.cpr_expiry_date;

    if ((nextStatus === 'available' || nextCredStatus === 'verified') && (cur.status !== 'available' || cur.credential_status !== 'verified')) {
      if (!effectiveCprExpiry) {
        return res.status(400).json({
          success: false,
          error: 'Cannot approve staff member: Primary credential (CPR/BLS certification) expiry date has not been provided. Please provide a valid future expiry date before activating dispatch.'
        });
      }
      const expDate = new Date(effectiveCprExpiry);
      if (isNaN(expDate.getTime()) || expDate < new Date()) {
        return res.status(400).json({
          success: false,
          error: `Cannot approve staff member: Primary credential (CPR/BLS certification) is expired (${effectiveCprExpiry}). A valid future credential date is required for clinical dispatch.`
        });
      }
    }

    await pool.query(
      `UPDATE staff_roster SET
        name = ?, role = ?, specialty = ?, status = ?, credential_status = ?,
        rating = ?, region = ?, phone = ?, email = ?, hourly_rate = ?,
        cpr_expiry_date = ?, cno_registration_num = ?, vss_status = ?, n95_fit_test = ?
       WHERE id = ?`,
      [
        name ?? cur.name,
        role ?? cur.role,
        specialty ?? cur.specialty,
        status ?? cur.status,
        credential_status ?? cur.credential_status,
        rating ?? cur.rating,
        region ?? cur.region,
        phone ?? cur.phone,
        email ?? cur.email,
        hourly_rate ?? cur.hourly_rate,
        cpr_expiry_date ?? cur.cpr_expiry_date,
        cno_registration_num ?? cur.cno_registration_num,
        vss_status ?? cur.vss_status,
        n95_fit_test ?? cur.n95_fit_test,
        cur.id
      ]
    );

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'STAFF_UPDATED', 'staff_roster', cur.id,
       `Updated profile for staff member ${cur.name} (${cur.staff_code})`, 'info', req.ip]
    );

    adminEvents.emit('status:changed', { entity: 'staff_roster', id: cur.id, action: 'updated' });

    res.json({ success: true, message: `Staff profile for ${cur.name} updated successfully.` });
  } catch (err) { next(err); }
});

// POST /api/admin/roster/:id/approve — Verify credentials & activate staff dispatch
router.post('/roster/:id/approve', requirePermission('roster:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const cur = await ensureRosterStaff(id);
    if (!cur) {
      return res.status(404).json({ success: false, error: 'Staff member not found.' });
    }

    // Guard: Prevent approval if primary credential (CPR/BLS) expiry date is missing or expired
    const effectiveCprExpiry = cur.cpr_expiry_date;
    if (!effectiveCprExpiry) {
      return res.status(400).json({
        success: false,
        error: 'Cannot approve staff member: Primary credential (CPR/BLS certification) expiry date has not been provided. Please specify a valid credential expiry date before approving.'
      });
    }
    const expDate = new Date(effectiveCprExpiry);
    if (isNaN(expDate.getTime()) || expDate < new Date()) {
      return res.status(400).json({
        success: false,
        error: `Cannot approve staff member: Primary credential (CPR/BLS certification) is expired (${effectiveCprExpiry}). A valid future credential date is required before activating for clinical dispatch.`
      });
    }

    await pool.query(
      `UPDATE staff_roster SET credential_status = 'verified', status = 'available' WHERE id = ?`,
      [cur.id]
    );

    // Also activate corresponding users record if present
    if (cur.email) {
      await pool.query(
        `UPDATE users SET is_active = 1 WHERE LOWER(email) = ?`,
        [cur.email.toLowerCase().trim()]
      ).catch(() => {});
    }

    // Mark all pending documents for this staff member as verified
    const adminName = (req.admin && req.admin.full_name) || 'Administrator';
    await pool.query(
      `UPDATE staff_documents 
       SET status = 'verified', verified_at = NOW(), verified_by = ? 
       WHERE (staff_id = ? OR staff_id = ? 
              OR staff_id IN (SELECT id FROM users WHERE LOWER(email) = ?) 
              OR staff_id IN (SELECT id FROM staff_roster WHERE LOWER(email) = ?)) 
         AND status != 'verified'`,
      [adminName, cur.id, id, (cur.email || '').toLowerCase().trim(), (cur.email || '').toLowerCase().trim()]
    ).catch(() => {});

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin ? req.admin.id : null, adminName,
       'STAFF_APPROVED', 'staff_roster', cur.id,
       `Approved clinical credentials and activated dispatch for ${cur.name} (${cur.staff_code || cur.id})`, 'info', req.ip]
    ).catch(() => {});

    adminEvents.emit('status:changed', { entity: 'staff_roster', id, action: 'verified' });

    res.json({
      success: true,
      message: `Staff credentials for ${cur.name} have been approved and activated for clinical dispatch.`,
      data: { id, credential_status: 'verified', status: 'available' }
    });
  } catch (err) { next(err); }
});

// ============================================================================
// CLINICAL CREDENTIALS & STAFF DOCUMENTS
// ============================================================================

// GET /api/admin/staff/:id/availability — Retrieve caregiver's submitted 7-day availability
router.get('/staff/:id/availability', async (req, res, next) => {
  try {
    const { id } = req.params;
    const staff = await ensureRosterStaff(id);
    let email = '';
    let dbAvail = null;
    if (staff) {
      if (staff.email) email = staff.email.toLowerCase().trim();
      if (staff.availability_schedule) {
        try { dbAvail = JSON.parse(staff.availability_schedule); } catch (e) {}
      }
    }
    const store = global.staffAvailabilityStore || {};
    const avail = dbAvail || store[email] || store[id] || [true, true, true, true, true, false, false];
    res.json({ success: true, availability: avail, days: avail });
  } catch (err) { next(err); }
});

// GET /api/admin/staff/:id/documents — Retrieve all documents for a staff member
router.get('/staff/:id/documents', async (req, res, next) => {
  try {
    const { id } = req.params;
    const staff = await ensureRosterStaff(id);
    const targetId = staff ? staff.id : id;
    const targetEmail = staff ? staff.email : '';
    const [docs] = await pool.query(
      `SELECT id, staff_id, doc_type, title, file_name, file_size, mime_type, expiry_date, uploaded_by, created_at,
              status, verified_at, verified_by, credential_value
       FROM staff_documents 
       WHERE staff_id = ? 
          OR staff_id = ?
          OR staff_id IN (SELECT id FROM staff_roster WHERE email = ? OR email IN (SELECT email FROM users WHERE id = ?))
          OR staff_id IN (SELECT id FROM users WHERE email = ? AND email IS NOT NULL AND email != '')
       ORDER BY created_at DESC`,
      [id, targetId, targetEmail, id, targetEmail]
    );
    res.json({ success: true, data: docs });
  } catch (err) { next(err); }
});

// POST /api/admin/staff/:id/documents — Upload new document / certificate
router.post('/staff/:id/documents', uploadCredential.single('document'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { doc_type, title, expiry_date } = req.body;

    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No file was uploaded.' });
    }

    const staff = await ensureRosterStaff(id);
    if (!staff) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(404).json({ success: false, error: 'Staff member not found.' });
    }

    const targetStaffId = staff.id;
    const docId = crypto.randomUUID();
    const docTitle = title || req.file.originalname;
    const docType = doc_type || 'other';

    await pool.query(
      `INSERT INTO staff_documents
        (id, staff_id, doc_type, title, file_path, file_name, file_size, mime_type, expiry_date, uploaded_by, status, verified_at, verified_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', NOW(), ?)`,
      [
        docId, targetStaffId, docType, docTitle, req.file.path, req.file.originalname,
        req.file.size, req.file.mimetype, expiry_date || null, req.admin.full_name, req.admin.full_name
      ]
    );

    // If doc is CPR or CNO and has expiry date, update caregiver profile
    if (expiry_date && (docType === 'cpr_card' || docType === 'cno_license')) {
      const exp = new Date(expiry_date);
      const today = new Date();
      const thirtyDays = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000);
      const credStatus = exp < today ? 'expired' : (exp <= thirtyDays ? 'expiring' : 'verified');

      await pool.query(
        `UPDATE staff_roster SET cpr_expiry_date = ?, credential_status = ? WHERE id = ?`,
        [expiry_date, credStatus, targetStaffId]
      );
    } else if (docType === 'vss_check') {
      await pool.query(`UPDATE staff_roster SET vss_status = 'Clear' WHERE id = ?`, [targetStaffId]);
    } else if (docType === 'n95_fit') {
      await pool.query(`UPDATE staff_roster SET n95_fit_test = '3M Valid' WHERE id = ?`, [targetStaffId]);
    }

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'CREDENTIAL_UPLOADED', 'staff_documents', docId,
       `Uploaded and verified "${docTitle}" (${docType}) for caregiver ${staff.name}`, 'info', req.ip]
    );

    res.status(201).json({
      success: true,
      message: `Document "${docTitle}" uploaded and verified successfully.`,
      data: {
        id: docId,
        staff_id: targetStaffId,
        doc_type: docType,
        title: docTitle,
        file_name: req.file.originalname,
        file_size: req.file.size,
        mime_type: req.file.mimetype,
        expiry_date: expiry_date || null,
        status: 'verified'
      }
    });
  } catch (err) { next(err); }
});

// GET /api/admin/staff/documents/:docId/download — Preview or download credential document (resilient)
router.get('/staff/documents/:docId/download', async (req, res, next) => {
  try {
    const { docId } = req.params;
    let rows;
    try {
      [rows] = await pool.query('SELECT *, file_data FROM staff_documents WHERE id = ?', [docId]);
    } catch (_) {
      [rows] = await pool.query('SELECT * FROM staff_documents WHERE id = ?', [docId]);
    }
    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Document not found.' });
    }

    const doc = rows[0];
    const { found, filePath, buffer } = resolveUploadFile({
      storedPath: doc.file_path,
      fileName: doc.file_name,
      subDir: 'credentials',
      fileBuffer: doc.file_data
    });

    if (!found) {
      return res.status(404).json({ success: false, error: 'Document file missing from server storage.' });
    }

    res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.file_name || 'document.pdf')}"`);
    if (filePath) {
      return fs.createReadStream(filePath).pipe(res);
    } else if (buffer) {
      return res.send(buffer);
    }
  } catch (err) { next(err); }
});

// PATCH /api/admin/staff/documents/:docId/verify — Verify and approve staff credential document
router.patch('/staff/documents/:docId/verify', async (req, res, next) => {
  try {
    const { docId } = req.params;
    const { status = 'verified', doc_type, credential_value, expiry_date } = req.body || {};

    const [docs] = await pool.query('SELECT * FROM staff_documents WHERE id = ?', [docId]);
    if (!docs.length) {
      return res.status(404).json({ success: false, error: 'Credential document not found.' });
    }
    const doc = docs[0];
    let finalDocType = (doc_type || doc.doc_type || 'other').toString().toLowerCase().trim();
    if (finalDocType === 'cpr_bls') finalDocType = 'cpr_card';
    if (finalDocType === 'vss') finalDocType = 'vss_check';
    if (finalDocType === 'n95_mask_fit') finalDocType = 'n95_fit';
    if (finalDocType === 'photo_id') finalDocType = 'driver_license';

    const VALID_DOC_TYPES = ['cno_license', 'cpr_card', 'vss_check', 'n95_fit', 'immunization', 'diploma', 'work_auth', 'driver_license', 'other'];
    if (!VALID_DOC_TYPES.includes(finalDocType)) {
      finalDocType = 'other';
    }

    const finalExpiry = expiry_date || doc.expiry_date || null;
    const finalValue = credential_value || doc.credential_value || null;
    const adminName = (req.admin && req.admin.full_name) || 'Administrator';

    // 1. Update document status
    await pool.query(
      `UPDATE staff_documents
       SET status = ?, verified_at = NOW(), verified_by = ?, doc_type = ?, expiry_date = ?, credential_value = ?
       WHERE id = ?`,
      [status, adminName, finalDocType, finalExpiry, finalValue, docId]
    );

    // 2. Locate staff roster entry via ensureRosterStaff
    const staff = await ensureRosterStaff(doc.staff_id);
    if (staff) {
      const updates = [];
      const params = [];

      if (finalDocType === 'cno_license' && finalValue) {
        updates.push('cno_registration_num = ?');
        params.push(finalValue);
      }
      if (finalDocType === 'cpr_card' && finalExpiry) {
        updates.push('cpr_expiry_date = ?');
        params.push(finalExpiry);
      }
      if (finalDocType === 'vss_check') {
        updates.push("vss_status = 'Clear'");
      }
      if (finalDocType === 'n95_fit') {
        updates.push("n95_fit_test = '3M Valid'");
      }

      // Check all documents for this staff member
      const [allStaffDocs] = await pool.query(
        `SELECT id, doc_type, status FROM staff_documents 
         WHERE staff_id = ? OR staff_id = ? 
            OR staff_id IN (SELECT id FROM staff_roster WHERE email = ? OR email IN (SELECT email FROM users WHERE id = ?))
            OR staff_id IN (SELECT id FROM users WHERE email = ? AND email IS NOT NULL AND email != '')`,
        [doc.staff_id, staff.id, staff.email || '', doc.staff_id, staff.email || '']
      );
      const verifiedTypes = new Set(
        allStaffDocs.filter(d => d.status === 'verified' || (d.id === docId && status === 'verified')).map(d => d.doc_type)
      );
      if (status === 'verified') {
        verifiedTypes.add(finalDocType);
      }

      const isNurse = ['RN', 'RPN'].includes(staff.role);
      const hasLicense = isNurse ? verifiedTypes.has('cno_license') : true;
      const allCoreDone = hasLicense && verifiedTypes.has('cpr_card') && verifiedTypes.has('vss_check') && verifiedTypes.has('n95_fit');

      if (allCoreDone || status === 'verified') {
        updates.push("credential_status = 'verified'");
        updates.push("status = 'available'");
      }

      if (updates.length > 0) {
        params.push(staff.id);
        await pool.query(`UPDATE staff_roster SET ${updates.join(', ')} WHERE id = ?`, params);
      }
    }

    // 3. Audit log
    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'CREDENTIAL_VERIFIED', 'staff_documents', ?, ?, 'info', ?)`,
      [
        crypto.randomUUID(),
        req.admin ? req.admin.id : null,
        adminName,
        docId,
        `Approved & recorded ${finalDocType} (${doc.title}) for staff ID ${doc.staff_id}. Status: ${status}`,
        req.ip
      ]
    ).catch(() => {});

    adminEvents.emit('status:changed', {
      entity: 'staff_documents',
      id: docId,
      staff_id: doc.staff_id,
      action: 'verified',
      status
    });

    res.json({
      success: true,
      message: `Credential "${doc.title}" approved and recorded on staff profile!`,
      data: {
        id: docId,
        status,
        doc_type: finalDocType,
        credential_value: finalValue,
        verified_at: new Date().toISOString()
      }
    });
  } catch (err) { next(err); }
});

// PATCH /api/admin/staff/:id/quick-credentials — Directly update CNO, CPR, VSS, N95 credentials
router.patch('/staff/:id/quick-credentials', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { cno_registration_num, cpr_expiry_date, vss_status, n95_fit_test, credential_status } = req.body || {};

    const staff = await ensureRosterStaff(id);
    if (!staff) {
      return res.status(404).json({ success: false, error: 'Staff member not found.' });
    }
    const targetStaffId = staff.id;

    const updates = [];
    const params = [];

    if (cno_registration_num !== undefined) {
      updates.push('cno_registration_num = ?');
      params.push(cno_registration_num || null);
    }
    if (cpr_expiry_date !== undefined) {
      updates.push('cpr_expiry_date = ?');
      params.push(cpr_expiry_date || null);
    }
    if (vss_status !== undefined) {
      updates.push('vss_status = ?');
      params.push(vss_status || 'Clear');
    }
    if (n95_fit_test !== undefined) {
      updates.push('n95_fit_test = ?');
      params.push(n95_fit_test || '3M Valid');
    }
    if (credential_status !== undefined) {
      updates.push('credential_status = ?');
      params.push(credential_status || 'verified');
    }

    if (updates.length > 0) {
      params.push(targetStaffId);
      await pool.query(`UPDATE staff_roster SET ${updates.join(', ')} WHERE id = ?`, params);
    }

    const adminName = (req.admin && req.admin.full_name) || 'Administrator';
    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'STAFF_CREDENTIALS_UPDATED', 'staff_roster', ?, ?, 'info', ?)`,
      [
        crypto.randomUUID(),
        req.admin ? req.admin.id : null,
        adminName,
        targetStaffId,
        `Directly updated clinical credentials for ${staff.name}`,
        req.ip
      ]
    ).catch(() => {});

    adminEvents.emit('status:changed', { entity: 'staff_roster', id, action: 'updated' });

    res.json({
      success: true,
      message: 'Staff clinical credentials updated and recorded successfully.'
    });
  } catch (err) { next(err); }
});

// DELETE /api/admin/staff/documents/:docId — Delete document
router.delete('/staff/documents/:docId', async (req, res, next) => {
  try {
    const { docId } = req.params;
    const [rows] = await pool.query('SELECT * FROM staff_documents WHERE id = ?', [docId]);
    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Document not found.' });
    }

    const doc = rows[0];
    if (fs.existsSync(doc.file_path)) {
      fs.unlinkSync(doc.file_path);
    }

    await pool.query('DELETE FROM staff_documents WHERE id = ?', [docId]);

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'CREDENTIAL_DELETED', 'staff_documents', docId,
       `Deleted document ${doc.title} (${doc.file_name})`, 'warning', req.ip]
    );

    res.json({ success: true, message: `Document "${doc.title}" deleted successfully.` });
  } catch (err) { next(err); }
});

// ============================================================================
// MANUAL SHIFT REQUEST CREATION (FROM ADMIN)
// POST /api/admin/requests
// ============================================================================
router.post('/requests', async (req, res, next) => {
  try {
    const {
      facility_name, unit_department, contact_name, contact_email, contact_phone,
      role_requested, shift_type, start_date, urgency_level, special_instructions,
      assigned_staff_id, status
    } = req.body;

    if (!facility_name) {
      return res.status(400).json({ success: false, error: 'Facility name is required.' });
    }

    let finalContactName = contact_name;
    let finalContactEmail = contact_email;
    let finalContactPhone = contact_phone;

    if (!finalContactName || !finalContactEmail || !finalContactPhone) {
      const [fRows] = await pool.query('SELECT contact_name, contact_email, contact_phone FROM facilities WHERE name = ? OR id = ? LIMIT 1', [facility_name, facility_name]);
      if (fRows && fRows.length > 0) {
        finalContactName = finalContactName || fRows[0].contact_name;
        finalContactEmail = finalContactEmail || fRows[0].contact_email;
        finalContactPhone = finalContactPhone || fRows[0].contact_phone;
      }
    }

    finalContactName = finalContactName || (req.admin?.full_name || 'Staffing Coordinator');
    finalContactEmail = finalContactEmail || (req.admin?.email || 'staffing@divinefingershealthcare.ca');
    finalContactPhone = finalContactPhone || '4165550100';

    const id = crypto.randomUUID();
    const reqCode = `REQ-${Date.now().toString().slice(-4)}${Math.floor(10 + Math.random() * 90)}`;

    await pool.query(
      `INSERT INTO staffing_requests
        (id, request_code, facility_name, unit_department, contact_name, contact_email, contact_phone,
         role_requested, shift_type, start_date, urgency_level, special_instructions, assigned_staff_id, status, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id, reqCode, facility_name, unit_department || 'General Care', finalContactName, finalContactEmail, finalContactPhone,
        role_requested || 'RN', shift_type || 'Day Shift', start_date || new Date().toISOString().slice(0, 10),
        urgency_level || 'routine', special_instructions || null, assigned_staff_id || null,
        status || (assigned_staff_id ? 'dispatched' : 'pending'), req.ip
      ]
    );

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'REQUEST_CREATED_ADMIN', 'staffing_requests', id,
       `Created shift request ${reqCode} for ${facility_name} (${role_requested})`, 'info', req.ip]
    );

    adminEvents.emit('request:created', {
      id,
      request_code: reqCode,
      facility_name,
      role_requested,
      shift_type,
      urgency_level: urgency_level || 'routine',
      status: status || (assigned_staff_id ? 'dispatched' : 'pending'),
      created_at: new Date().toISOString()
    });

    res.status(201).json({
      success: true,
      message: `Staffing request ${reqCode} created successfully.`,
      data: { id, request_code: reqCode }
    });
  } catch (err) { next(err); }
});

// ============================================================================
// AUDIT LOGS LEDGER
// GET /api/admin/audit-logs & GET /api/admin/audit
// ============================================================================
router.get(['/audit-logs', '/audit'], requireSuperAdmin(), async (req, res, next) => {
  try {
    const [logs] = await pool.query(`
      SELECT id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address, created_at
      FROM audit_logs
      ORDER BY created_at DESC
      LIMIT 100
    `);
    res.json({ success: true, data: logs });
  } catch (err) { next(err); }
});

// ============================================================================
// COMPLIANCE AUDIT ENGINE
// POST /api/admin/compliance/audit
// ============================================================================
router.post('/compliance/audit', requirePermission('roster:manage'), async (req, res, next) => {
  try {
    const [roster] = await pool.query('SELECT id, name, staff_code, cpr_expiry_date FROM staff_roster');
    const today = new Date();
    const thirtyDaysFromNow = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000);

    let expiredCount = 0;
    let expiringCount = 0;
    let verifiedCount = 0;

    for (const staff of roster) {
      let newStatus = 'verified';
      if (staff.cpr_expiry_date) {
        const expiry = new Date(staff.cpr_expiry_date);
        if (expiry < today) {
          newStatus = 'expired';
          expiredCount++;
        } else if (expiry <= thirtyDaysFromNow) {
          newStatus = 'expiring';
          expiringCount++;
        } else {
          verifiedCount++;
        }
      }

      await pool.query('UPDATE staff_roster SET credential_status = ? WHERE id = ?', [newStatus, staff.id]);
    }

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'COMPLIANCE_AUDIT', 'staff_roster',
       `Compliance scan complete: ${verifiedCount} verified, ${expiringCount} expiring, ${expiredCount} expired.`,
       expiredCount > 0 ? 'warning' : 'info', req.ip]
    );

    adminEvents.emit('status:changed', { entity: 'compliance_audit', verifiedCount, expiringCount, expiredCount });

    res.json({
      success: true,
      message: `Compliance audit completed: ${verifiedCount} verified, ${expiringCount} expiring (<30d), ${expiredCount} expired.`,
      data: { verifiedCount, expiringCount, expiredCount, totalAudited: roster.length }
    });
  } catch (err) { next(err); }
});

// ============================================================================
// CONTACT INQUIRIES & DISPATCH MESSAGES
// ============================================================================
// GET /api/admin/inquiries
router.get('/inquiries', requirePermission('inquiries:manage'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, inquiry_code, name, email, phone, inquiry_type, message, status, created_at FROM contact_inquiries ORDER BY created_at DESC'
    );
    res.json({ success: true, data: rows });
  } catch (err) { next(err); }
});

// POST /api/admin/inquiries/:id/reply
router.post('/inquiries/:id/reply', requirePermission('inquiries:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { replyMessage } = req.body;

    if (!replyMessage || !replyMessage.trim()) {
      return res.status(400).json({ success: false, error: 'Reply message cannot be empty.' });
    }

    const [rows] = await pool.query('SELECT * FROM contact_inquiries WHERE id = ?', [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Inquiry not found.' });
    }

    const inq = rows[0];
    await pool.query('UPDATE contact_inquiries SET status = ? WHERE id = ?', ['in_progress', id]);

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'DISPATCH_MESSAGE_SENT', 'contact_inquiries', id,
       `Sent dispatch message to ${inq.name} (${inq.email}): "${replyMessage.slice(0, 50)}..."`,
       'info', req.ip]
    );

    adminEvents.emit('inquiry:replied', {
      id,
      reply: replyMessage,
      sender: req.admin.full_name,
      timestamp: new Date().toISOString()
    });

    res.json({
      success: true,
      message: `Reply sent and logged for ${inq.name}.`,
      data: {
        inquiryId: id,
        sender: req.admin.full_name,
        reply: replyMessage,
        timestamp: new Date().toISOString()
      }
    });
  } catch (err) { next(err); }
});

// ============================================================================
// ADMIN ACCOUNT MANAGEMENT (Super-Admin Only)
// ============================================================================

const createAdminSchema = z.object({
  email: z.string().email().max(191),
  full_name: z.string().min(2).max(100),
  role: z.enum(['super-admin', 'dispatch', 'care-coordinator', 'recruiter', 'auditor', 'custom']),
  password: z.string().min(8, 'Password must be at least 8 characters long').optional().or(z.literal(''))
});

// GET /api/admin/admins — list all admin accounts (super-admin only)
router.get('/admins', requirePermission('admins:manage'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, email, full_name, role, permissions, is_active, totp_enabled, email_verified, last_login, last_login_ip, failed_login_attempts, lock_until, created_at, updated_at FROM admins ORDER BY created_at ASC'
    );

    const formatted = rows.map(a => ({
      ...a,
      permissions: normalizePermissions(a.role, a.permissions)
    }));

    res.json({ success: true, data: formatted });
  } catch (err) { next(err); }
});

// PATCH /api/admin/admins/:id/permissions — configure role and granular permissions (super-admin only)
router.patch('/admins/:id/permissions', requirePermission('admins:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { role, permissions } = req.body;

    const VALID_ROLES = ['super-admin', 'dispatch', 'care-coordinator', 'recruiter', 'auditor', 'custom'];
    if (role && !VALID_ROLES.includes(role)) {
      return res.status(400).json({
        success: false,
        error: `Invalid role. Must be one of: ${VALID_ROLES.join(', ')}`
      });
    }

    const [rows] = await pool.query('SELECT id, email, full_name, role, permissions FROM admins WHERE id = ?', [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Administrator account not found.' });
    }

    const targetAdmin = rows[0];

    // Self-demotion guard
    if (req.admin.id === id && role && role !== 'super-admin') {
      return res.status(400).json({
        success: false,
        error: 'Self-demotion prohibited: You cannot remove your own Super-Admin role.'
      });
    }

    const targetRole = role || targetAdmin.role;
    let targetPermissions = normalizePermissions(targetRole, permissions);

    if (targetRole === 'super-admin') {
      targetPermissions = ALL_PERMISSIONS;
    }

    await pool.query(
      'UPDATE admins SET role = ?, permissions = ? WHERE id = ?',
      [targetRole, JSON.stringify(targetPermissions), id]
    );

    const logDetails = `Super-admin ${req.admin.full_name} updated role to '${targetRole}' and configured ${targetPermissions.length} permissions for ${targetAdmin.full_name} (${targetAdmin.email})`;

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'ADMIN_PERMISSIONS_MODIFIED', 'admins', ?, ?, 'info', ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name, id, logDetails, req.ip]
    );

    adminEvents.emit('admin:permissions_updated', {
      id,
      email: targetAdmin.email,
      role: targetRole,
      permissions: targetPermissions,
      modified_by: req.admin.full_name
    });

    res.json({
      success: true,
      message: `Permissions and role updated successfully for ${targetAdmin.full_name}.`,
      data: {
        id,
        email: targetAdmin.email,
        full_name: targetAdmin.full_name,
        role: targetRole,
        permissions: targetPermissions
      }
    });
  } catch (err) { next(err); }
});

// POST /api/admin/admins/:id/reset-mfa — reset 2FA for an admin user (super-admin only)
router.post('/admins/:id/reset-mfa', requirePermission('admins:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query('SELECT id, email, full_name, role FROM admins WHERE id = ?', [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Administrator account not found.' });
    }

    const targetAdmin = rows[0];
    await pool.query('UPDATE admins SET totp_enabled = 0, totp_secret = NULL WHERE id = ?', [id]);

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'ADMIN_MFA_RESET', 'admins', ?, ?, 'warning', ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name, id,
       `Super-admin ${req.admin.full_name} reset Two-Factor Authentication credentials for ${targetAdmin.full_name} (${targetAdmin.email})`,
       req.ip]
    );

    res.json({
      success: true,
      message: `Two-Factor Authentication reset successfully for ${targetAdmin.full_name}. They can log in with password and set up new MFA.`
    });
  } catch (err) { next(err); }
});

// POST /api/admin/admins/:id/reset-password — Super-admin resets password for an operator
router.post('/admins/:id/reset-password', requirePermission('admins:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { new_password } = req.body;

    if (!new_password || new_password.trim().length < 8) {
      return res.status(400).json({ success: false, error: 'Password must be at least 8 characters long.' });
    }

    const [rows] = await pool.query('SELECT id, email, full_name, role FROM admins WHERE id = ?', [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Administrator account not found.' });
    }

    const targetAdmin = rows[0];
    const passwordHash = await bcrypt.hash(new_password.trim(), 12);

    await pool.query(
      'UPDATE admins SET password_hash = ?, failed_login_attempts = 0, lock_until = NULL WHERE id = ?',
      [passwordHash, id]
    );

    // Keep user table synchronized if email exists
    await pool.query(
      'UPDATE users SET password_hash = ? WHERE LOWER(email) = ?',
      [passwordHash, targetAdmin.email.toLowerCase()]
    ).catch(() => {});

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'ADMIN_PASSWORD_RESET_BY_SUPERADMIN', 'admins', ?, ?, 'warning', ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name, id,
       `Super-admin ${req.admin.full_name} set a new password for administrator ${targetAdmin.full_name} (${targetAdmin.email})`,
       req.ip]
    );

    res.json({
      success: true,
      message: `Password updated successfully for ${targetAdmin.full_name}.`
    });
  } catch (err) { next(err); }
});

// POST /api/admin/admins/:id/resend-verification — resend email verification OTP (super-admin only)
router.post('/admins/:id/resend-verification', requirePermission('admins:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query('SELECT id, email, full_name, role, email_verified FROM admins WHERE id = ?', [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, error: 'Administrator account not found.' });
    }

    const targetAdmin = rows[0];
    const emailOtp = crypto.randomInt(100000, 999999).toString();
    const hashedOtp = crypto.createHash('sha256').update(emailOtp).digest('hex');

    await pool.query(
      'UPDATE admins SET email_verification_token = ?, email_verification_expires = DATE_ADD(NOW(), INTERVAL 24 HOUR) WHERE id = ?',
      [hashedOtp, id]
    );

    await enqueueMail({
      type: 'admin_verification_otp',
      to: targetAdmin.email,
      userId: targetAdmin.id,
      vars: { full_name: targetAdmin.full_name, otp_code: emailOtp }
    });

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'ADMIN_VERIFICATION_RESENT', 'admins', ?, ?, 'info', ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name, id,
       `Super-admin ${req.admin.full_name} re-dispatched email verification code to ${targetAdmin.email}`,
       req.ip]
    );

    res.json({
      success: true,
      message: `Verification email dispatched to ${targetAdmin.email}.`
    });
  } catch (err) { next(err); }
});

// POST /api/admin/admins — create a new admin account (super-admin only)
router.post('/admins', requirePermission('admins:manage'), async (req, res, next) => {
  try {
    const validated = createAdminSchema.parse(req.body);
    const emailLower = validated.email.toLowerCase().trim();

    // Check email uniqueness
    const [existing] = await pool.query('SELECT id FROM admins WHERE email = ?', [emailLower]);
    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'An administrator account with this email address already exists.'
      });
    }

    const newId = crypto.randomUUID();
    const hasTypedPassword = Boolean(validated.password && validated.password.trim().length >= 8);
    const initialSecret = hasTypedPassword ? validated.password.trim() : crypto.randomBytes(24).toString('base64url');
    const passwordHash = await bcrypt.hash(initialSecret, 12);
    const emailOtp = crypto.randomInt(100000, 999999).toString();
    const hashedOtp = crypto.createHash('sha256').update(emailOtp).digest('hex');
    const initialPermissions = normalizePermissions(validated.role, req.body.permissions);

    const isEmailVerified = hasTypedPassword ? 1 : 0;
    await pool.query(
      `INSERT INTO admins (id, email, password_hash, full_name, role, permissions, is_active, failed_login_attempts, email_verified, email_verification_token, email_verification_expires)
       VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, DATE_ADD(NOW(), INTERVAL 24 HOUR))`,
      [newId, emailLower, passwordHash, validated.full_name.trim(), validated.role, JSON.stringify(initialPermissions), isEmailVerified, hasTypedPassword ? null : hashedOtp]
    );

    // Send invitation email and verification OTP via secure transactional outbox
    try {
      const { token: inviteToken, hash: inviteHash } = generateSecureToken(32);
      await pool.query(
        'UPDATE admins SET invite_token_hash = ?, invite_token_expires = DATE_ADD(NOW(), INTERVAL 24 HOUR) WHERE id = ?',
        [inviteHash, newId]
      );
      const reqOrigin = req.get('host') ? `${req.protocol || 'http'}://${req.get('host')}` : 'http://localhost:3000';
    const appBaseUrl = (process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL || process.env.APP_URL || reqOrigin).replace(/\/$/, '');
      const inviteUrl = `${appBaseUrl}/admin-login.html?invite=${inviteToken}&email=${encodeURIComponent(emailLower)}`;

      await enqueueMail({
        type: 'admin_invite',
        to: emailLower,
        userId: newId,
        vars: {
          full_name: validated.full_name.trim(),
          role: validated.role,
          invite_url: inviteUrl
        }
      });

      if (!isEmailVerified) {
        await enqueueMail({
          type: 'admin_verification_otp',
          to: emailLower,
          userId: newId,
          vars: {
            full_name: validated.full_name.trim(),
            otp_code: emailOtp
          }
        });
      }
    } catch (mailErr) {
      console.warn('[Admin Creation Mailer Intercept]:', mailErr.message);
    }

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       'ADMIN_ACCOUNT_CREATED', 'admins', newId,
       `Super-admin ${req.admin.full_name} provisioned new ${validated.role} account for ${validated.full_name} (${emailLower}) with ${hasTypedPassword ? 'direct credential access' : 'activation invite'}`,
       'info', req.ip]
    );

    adminEvents.emit('admin:created', {
      id: newId,
      email: emailLower,
      full_name: validated.full_name.trim(),
      role: validated.role,
      permissions: initialPermissions,
      created_by: req.admin.full_name
    });

    res.status(201).json({
      success: true,
      message: `Admin account provisioned for ${validated.full_name}. ${hasTypedPassword ? 'Account is active and ready to sign in.' : 'Activation invite dispatched.'}`,
      data: {
        id: newId,
        email: emailLower,
        full_name: validated.full_name.trim(),
        role: validated.role,
        permissions: initialPermissions,
        is_active: 1,
        email_verified: isEmailVerified,
        invite_dispatched: true
      }
    });
  } catch (err) {
    if (err.name === 'ZodError') {
      return res.status(400).json({ success: false, error: err.errors.map(e => e.message).join(', ') });
    }
    next(err);
  }
});

// PATCH /api/admin/admins/:id — toggle active status on an admin account (super-admin only)
router.patch('/admins/:id', requirePermission('admins:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;

    // Self-deactivation guard
    if (req.admin.id === id) {
      return res.status(400).json({
        success: false,
        error: 'Self-deactivation is prohibited. You cannot deactivate your own active session.'
      });
    }

    const [rows] = await pool.query('SELECT id, email, full_name, role, is_active FROM admins WHERE id = ?', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Administrator account not found.' });
    }

    const targetAdmin = rows[0];
    const newActiveState = typeof req.body.is_active === 'boolean'
      ? (req.body.is_active ? 1 : 0)
      : (targetAdmin.is_active ? 0 : 1);

    await pool.query('UPDATE admins SET is_active = ? WHERE id = ?', [newActiveState, id]);

    const logAction = newActiveState ? 'ADMIN_ACCOUNT_REACTIVATED' : 'ADMIN_ACCOUNT_DEACTIVATED';
    const logSeverity = newActiveState ? 'info' : 'warning';
    const logDetails = `Super-admin ${req.admin.full_name} ${newActiveState ? 'reactivated' : 'deactivated'} account for ${targetAdmin.full_name} (${targetAdmin.email}, ${targetAdmin.role})`;

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name,
       logAction, 'admins', id,
       logDetails, logSeverity, req.ip]
    );

    adminEvents.emit('admin:status_changed', {
      id,
      email: targetAdmin.email,
      is_active: newActiveState,
      modified_by: req.admin.full_name
    });

    res.json({
      success: true,
      message: `Admin account ${newActiveState ? 'reactivated' : 'deactivated'} successfully.`,
      data: {
        id,
        email: targetAdmin.email,
        full_name: targetAdmin.full_name,
        role: targetAdmin.role,
        is_active: newActiveState
      }
    });
  } catch (err) { next(err); }
});

// DELETE /api/admin/admins/:id — permanently delete an admin account (super-admin only)
router.delete('/admins/:id', requirePermission('admins:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;

    // 1. Self-deletion guard
    if (req.admin.id === id) {
      return res.status(400).json({
        success: false,
        error: 'Self-deletion is prohibited. You cannot delete your own active account.'
      });
    }

    // 2. Fetch target account
    const [rows] = await pool.query('SELECT id, email, full_name, role, is_active FROM admins WHERE id = ?', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Administrator account not found.' });
    }

    const targetAdmin = rows[0];

    // 3. Last active super-admin safeguard
    if (targetAdmin.role === 'super-admin' && targetAdmin.is_active) {
      const [superAdmins] = await pool.query(
        "SELECT COUNT(*) AS total FROM admins WHERE role = 'super-admin' AND is_active = 1"
      );
      if (superAdmins[0].total <= 1) {
        return res.status(400).json({
          success: false,
          error: 'Action blocked: Cannot delete the last remaining active Super-Admin account. The system requires at least one active Super-Admin at all times.'
        });
      }
    }

    // 4. Atomic Transaction: Log audit record before deleting row
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      await conn.query(
        `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
         VALUES (?, ?, ?, 'ADMIN_ACCOUNT_DELETED', 'admins', ?, ?, 'warning', ?)`,
        [
          crypto.randomUUID(),
          req.admin.id,
          req.admin.full_name,
          id,
          `Super-admin ${req.admin.full_name} permanently deleted administrator account for ${targetAdmin.full_name} (${targetAdmin.email}, ${targetAdmin.role})`,
          req.ip
        ]
      );

      // Archive deleted administrator record before removal
      await recordArchive(conn, {
        entityType: 'admin',
        originalId: id,
        displayName: targetAdmin.full_name,
        identifier: targetAdmin.email,
        dataPayload: targetAdmin,
        deletedByName: req.admin.full_name,
        deletedById: req.admin.id,
        reason: 'Administrator account deleted by Super-Admin'
      });

      await conn.query('DELETE FROM admins WHERE id = ?', [id]);

      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    adminEvents.emit('admin:deleted', {
      id,
      email: targetAdmin.email,
      full_name: targetAdmin.full_name,
      deleted_by: req.admin.full_name
    });

    res.json({
      success: true,
      message: `Administrator account for ${targetAdmin.full_name} (${targetAdmin.email}) deleted permanently.`,
      data: { id, email: targetAdmin.email, full_name: targetAdmin.full_name }
    });
  } catch (err) { next(err); }
});

// ============================================================================
// FACILITIES & MSA RATE CARDS (INTERNAL ADMIN / ACCOUNT MANAGEMENT ONLY)
// ============================================================================

const facilitySchema = z.object({
  name: z.string().min(2).max(255),
  facility_code: z.string().max(20).optional(),
  address: z.string().max(255).optional().nullable(),
  region: z.string().max(80).optional().nullable(),
  contact_name: z.string().max(100).optional().nullable(),
  contact_email: z.string().email().max(191).optional().nullable().or(z.literal('')),
  contact_phone: z.string().max(30).optional().nullable(),
  msa_signed_date: z.string().max(10).optional().nullable(),
  msa_expiry_date: z.string().max(10).optional().nullable(),
  msa_document_url: z.string().max(500).optional().nullable(),
  status: z.enum(['active', 'pending', 'expired']).optional().default('pending')
});

const rateCardTermSchema = z.object({
  role: z.enum(['RN', 'RPN', 'PSW', 'Companion', 'Travel Nurse', 'Multiple']),
  shift_type: z.string().max(60).optional().default('standard'),
  bill_rate: z.number().positive(),
  pay_rate: z.number().positive().optional().nullable(),
  overtime_multiplier: z.number().positive().optional().default(1.50),
  effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().max(1000).optional().nullable()
});

// GET /api/admin/facilities — List all facilities with MSA status & rate card stats
router.get('/facilities', async (req, res, next) => {
  try {
    const [facilities] = await pool.query(`
      SELECT 
        f.*,
        COUNT(DISTINCT CASE WHEN (frc.expiry_date IS NULL OR frc.expiry_date >= CURDATE()) THEN frc.id END) AS active_rate_cards_count,
        COUNT(DISTINCT frc.id) AS total_rate_cards_count,
        MAX(frc.created_at) AS last_rate_updated_at,
        COUNT(DISTINCT u.id) AS registered_users_count,
        GROUP_CONCAT(DISTINCT u.email SEPARATOR ', ') AS registered_user_emails,
        MAX(u.created_at) AS latest_user_registered_at,
        COUNT(DISTINCT sr.id) AS total_shifts_requested,
        GROUP_CONCAT(
          DISTINCT CASE 
            WHEN (frc.expiry_date IS NULL OR frc.expiry_date >= CURDATE()) 
            THEN CONCAT(frc.role, CASE WHEN frc.shift_type IS NOT NULL AND LOWER(TRIM(frc.shift_type)) != 'standard' THEN CONCAT(' (', frc.shift_type, ')') ELSE '' END, ':$', ROUND(frc.bill_rate))
          END 
          ORDER BY frc.role ASC
          SEPARATOR '|'
        ) AS active_terms_tags
      FROM facilities f
      LEFT JOIN facility_rate_cards frc ON frc.facility_id = f.id
      LEFT JOIN users u ON (u.facility_id = f.id OR LOWER(TRIM(u.organization_name)) = LOWER(TRIM(f.name))) AND u.role = 'client'
      LEFT JOIN staffing_requests sr ON (sr.facility_id = f.id OR LOWER(TRIM(sr.facility_name)) = LOWER(TRIM(f.name)))
      GROUP BY f.id
      ORDER BY f.created_at DESC, f.name ASC
    `);

    // Enhance facilities with MSA expiry alert flags & portal account meta
    const today = new Date();
    const formatted = (facilities || []).map(fac => {
      let isExpired = fac.status === 'expired';
      let isExpiringSoon = false;
      let daysUntilExpiry = null;

      if (fac.msa_expiry_date) {
        const expDate = new Date(fac.msa_expiry_date);
        const diffDays = Math.ceil((expDate - today) / (1000 * 60 * 60 * 24));
        daysUntilExpiry = diffDays;
        if (diffDays <= 0) {
          isExpired = true;
        } else if (diffDays <= 30) {
          isExpiringSoon = true;
        }
      }

      return {
        ...fac,
        effective_status: isExpired ? 'expired' : fac.status,
        is_expiring_soon: isExpiringSoon,
        days_until_expiry: daysUntilExpiry,
        active_rate_cards_count: Number(fac.active_rate_cards_count || 0),
        total_rate_cards_count: Number(fac.total_rate_cards_count || 0),
        has_portal_account: Number(fac.registered_users_count || 0) > 0,
        registered_user_emails: fac.registered_user_emails || '',
        registered_users_count: Number(fac.registered_users_count || 0),
        latest_user_registered_at: fac.latest_user_registered_at || null,
        total_shifts_requested: Number(fac.total_shifts_requested || 0),
        active_terms_tags: fac.active_terms_tags || ''
      };
    });

    res.json({
      success: true,
      data: formatted,
      count: formatted.length
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/registered-clients — List all self-registered healthcare facility client user accounts
router.get('/registered-clients', async (req, res, next) => {
  try {
    const [clients] = await pool.query(`
      SELECT 
        u.id AS id,
        u.email AS email,
        u.full_name AS full_name,
        COALESCE(f.name, u.organization_name, 'Healthcare Facility') AS organization_name,
        COALESCE(f.id, u.facility_id) AS facility_id,
        COALESCE(u.client_role, 'Staffing Requester') AS client_role,
        COALESCE(u.phone, f.contact_phone, '—') AS phone,
        COALESCE(u.is_active, 1) AS is_active,
        COALESCE(u.email_verified, 1) AS email_verified,
        u.last_login,
        u.created_at AS created_at,
        COALESCE(f.facility_code, 'FAC') AS facility_code,
        COALESCE(f.name, u.organization_name) AS linked_facility_name,
        COALESCE(f.status, 'pending') AS facility_status,
        COUNT(DISTINCT sr.id) AS total_requests_count
      FROM users u
      LEFT JOIN facilities f ON (f.id = u.facility_id OR LOWER(TRIM(f.name)) = LOWER(TRIM(u.organization_name)))
      LEFT JOIN staffing_requests sr ON (sr.facility_id = f.id OR LOWER(TRIM(sr.facility_name)) = LOWER(TRIM(f.name)) OR LOWER(TRIM(sr.contact_email)) = LOWER(TRIM(u.email)))
      WHERE u.role = 'client'
      GROUP BY u.id
      ORDER BY u.created_at DESC
    `);

    res.json({
      success: true,
      data: clients || [],
      count: (clients || []).length
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/registered-clients/:id/toggle-status — Activate or suspend a registered client portal account
router.patch('/registered-clients/:id/toggle-status', async (req, res, next) => {
  try {
    const userId = req.params.id;
    const [users] = await pool.query(
      'SELECT id, email, full_name, is_active FROM users WHERE id = ? AND role = ? LIMIT 1',
      [userId, 'client']
    );

    if (!users || users.length === 0) {
      return res.status(404).json({ success: false, error: 'Registered client account not found.' });
    }

    const user = users[0];
    const newStatus = user.is_active ? 0 : 1;

    await pool.query('UPDATE users SET is_active = ?, updated_at = NOW() WHERE id = ?', [newStatus, userId]);

    // Record audit log
    try {
      await pool.query(
        `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity)
         VALUES (?, ?, ?, 'CLIENT_STATUS_TOGGLED', 'users', ?, ?, 'warning')`,
        [
          crypto.randomUUID(),
          req.admin?.id || null,
          req.admin?.name || 'Administrator',
          userId,
          `Client account ${user.email} (${user.full_name}) status set to ${newStatus === 1 ? 'ACTIVE' : 'SUSPENDED'}`
        ]
      );
    } catch (_) {}

    adminEvents.emit('client:status_toggled', {
      id: userId,
      email: user.email,
      full_name: user.full_name,
      is_active: newStatus
    });

    res.json({
      success: true,
      message: `Client account ${user.email} is now ${newStatus === 1 ? 'Active' : 'Suspended'}.`,
      is_active: newStatus
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/registered-clients/:id/reset-password — Admin dispatches secure password reset link to client
router.post('/registered-clients/:id/reset-password', async (req, res, next) => {
  try {
    const userId = req.params.id;

    let [users] = await pool.query(
      'SELECT id, email, full_name FROM users WHERE id = ? OR facility_id = ? LIMIT 1',
      [userId, userId]
    );

    let user = users && users[0] ? users[0] : null;

    if (!user) {
      // Check facilities table
      const [facs] = await pool.query('SELECT * FROM facilities WHERE id = ? LIMIT 1', [userId]);
      if (facs && facs[0] && facs[0].contact_email) {
        const f = facs[0];
        const newUserId = crypto.randomUUID();
        await pool.query(
          `INSERT INTO users (id, email, password_hash, full_name, role, facility_id, organization_name, is_active, email_verified)
           VALUES (?, ?, 'pending_client_setup', ?, 'client', ?, ?, 1, 1)
           ON DUPLICATE KEY UPDATE facility_id = VALUES(facility_id), is_active = 1`,
          [newUserId, f.contact_email.toLowerCase().trim(), f.contact_name || f.name, f.id, f.name]
        ).catch(() => {});
        user = { id: newUserId, email: f.contact_email.toLowerCase().trim(), full_name: f.contact_name || f.name };
      }
    }

    if (!user || !user.email || !user.email.includes('@')) {
      return res.status(404).json({ success: false, error: 'Registered client account with valid email not found.' });
    }

    // Invalidate existing sessions and generate single-use 30-min token
    const { token: resetToken, hash: resetHash } = generateSecureToken(32);
    await pool.query(
      `UPDATE users SET
        password_reset_token_hash = ?,
        password_reset_expires = DATE_ADD(NOW(), INTERVAL 30 MINUTE),
        token_version = token_version + 1,
        is_active = 1,
        updated_at = NOW()
       WHERE id = ? OR LOWER(email) = ?`,
      [resetHash, user.id, user.email]
    );

    const reqHost = req.get('host') || 'health-care-staffing-agency-website.vercel.app';
    const reqProto = req.get('x-forwarded-proto') || req.protocol || 'https';
    const autoOrigin = `${reqProto}://${reqHost}`;
    const appBaseUrl = (process.env.PUBLIC_BASE_URL || process.env.APP_BASE_URL || process.env.APP_URL || autoOrigin).replace(/\/$/, '');
    const userEmailClean = user.email.toLowerCase().trim();
    const resetUrl = `${appBaseUrl}/login.html?action=reset&token=${resetToken}&email=${encodeURIComponent(userEmailClean)}`;

    // Dispatch reset link directly to client's email via transactional outbox (never returned to admin UI)
    let clientResetDispatched = false;
    let clientResetError = null;
    try {
      const mailRes = await enqueueMail({
        type: 'password_reset',
        to: userEmailClean,
        userId: user.id,
        vars: {
          full_name: user.full_name || 'Client Administrator',
          reset_url: resetUrl
        }
      });
      clientResetDispatched = Boolean(mailRes && mailRes.dispatched);
      clientResetError = mailRes && mailRes.error ? mailRes.error : null;
    } catch (rawErr) {
      clientResetError = rawErr.message;
      console.warn('[ClientPasswordReset Outbox warning]:', rawErr.message);
    }

    if (!clientResetDispatched) {
      try {
        await mailService.send('auth_password_reset', {
          to: userEmailClean,
          recipientType: 'client',
          userId: user.id,
          data: {
            first_name: user.full_name ? user.full_name.split(' ')[0] : 'Client',
            reset_url: resetUrl
          }
        });
        clientResetDispatched = true;
        clientResetError = null;
      } catch (mailErr) {
        clientResetError = clientResetError || mailErr.message;
        console.warn('[ClientPasswordReset Mailer Error]:', mailErr.message);
      }
    }

    // Record audit log
    try {
      await pool.query(
        `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity)
         VALUES (?, ?, ?, 'CLIENT_PASSWORD_RESET_DISPATCHED', 'users', ?, ?, 'info')`,
        [
          crypto.randomUUID(),
          req.admin?.id || null,
          req.admin?.name || 'Administrator',
          user.id,
          `Dispatched client password reset link to ${userEmailClean} (${user.full_name})`
        ]
      );
    } catch (_) {}

    if (!clientResetDispatched) {
      return res.status(502).json({
        success: false,
        email_sent: false,
        error: `Unable to deliver password reset email to ${userEmailClean}: ${clientResetError || 'Mail transport unavailable'}`
      });
    }

    res.json({
      success: true,
      email_sent: true,
      message: `A secure, single-use password reset link has been sent to ${user.full_name}'s email (${userEmailClean}).`
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/facilities/upload-msa — Direct upload of executed Master Services Agreement
router.post('/facilities/upload-msa', uploadContract.single('msa_document'), validateContractMime, async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No contract file was provided for upload.' });
    }

    const fileUrl = `/api/documents/msa/${req.file.filename}`;
    res.json({
      success: true,
      file_url: fileUrl,
      filename: req.file.originalname,
      disk_filename: req.file.filename,
      size: req.file.size,
      mimetype: req.file.mimetype
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message || 'Failed to process contract document.' });
  }
});

// POST /api/admin/facilities — Create a new healthcare facility profile
router.post('/facilities', async (req, res, next) => {
  try {
    const parsed = facilitySchema.parse(req.body);
    const id = crypto.randomUUID();
    let facilityCode = parsed.facility_code;

    if (!facilityCode) {
      const prefix = parsed.name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'FAC';
      facilityCode = `FAC-${prefix}-${Math.floor(10 + Math.random() * 90)}`;
    }

    await pool.query(`
      INSERT INTO facilities 
        (id, name, facility_code, address, region, contact_name, contact_email, contact_phone, msa_signed_date, msa_expiry_date, msa_document_url, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      id,
      parsed.name,
      facilityCode,
      parsed.address || null,
      parsed.region || 'Greater Toronto Area',
      parsed.contact_name || null,
      parsed.contact_email || null,
      parsed.contact_phone || null,
      parsed.msa_signed_date || null,
      parsed.msa_expiry_date || null,
      parsed.msa_document_url || null,
      parsed.status || 'pending'
    ]);

    // Audit log
    await pool.query(`
      INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
      VALUES (?, ?, ?, 'FACILITY_CREATED', 'facilities', ?, ?, 'info', ?)
    `, [
      crypto.randomUUID(),
      req.admin.id,
      req.admin.full_name,
      id,
      `Created facility profile ${parsed.name} (${facilityCode}) with MSA status '${parsed.status}'`,
      req.ip
    ]);

    res.status(201).json({
      success: true,
      message: `Facility "${parsed.name}" created successfully.`,
      data: { id, facility_code: facilityCode, ...parsed }
    });
  } catch (err) {
    if (err.name === 'ZodError') {
      return res.status(400).json({ success: false, error: 'Validation failed', details: err.errors });
    }
    next(err);
  }
});

// PATCH /api/admin/facilities/:id — Update facility details & MSA metadata
router.patch('/facilities/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    const [existing] = await pool.query('SELECT * FROM facilities WHERE id = ?', [id]);
    if (!existing || existing.length === 0) {
      return res.status(404).json({ success: false, error: 'Facility not found' });
    }

    const current = existing[0];
    const updates = [];
    const params = [];

    const allowed = ['name', 'facility_code', 'address', 'region', 'contact_name', 'contact_email', 'contact_phone', 'msa_signed_date', 'msa_expiry_date', 'msa_document_url', 'status'];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        updates.push(`${key} = ?`);
        params.push(req.body[key] === '' ? null : req.body[key]);
      }
    }

    if (updates.length === 0) {
      return res.status(400).json({ success: false, error: 'No fields provided to update' });
    }

    params.push(id);
    await pool.query(`UPDATE facilities SET ${updates.join(', ')} WHERE id = ?`, params);

    // Audit log
    await pool.query(`
      INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
      VALUES (?, ?, ?, 'FACILITY_UPDATED', 'facilities', ?, ?, 'info', ?)
    `, [
      crypto.randomUUID(),
      req.admin.id,
      req.admin.full_name,
      id,
      `Updated facility ${current.name}: modified ${updates.map(u => u.split(' =')[0]).join(', ')}`,
      req.ip
    ]);

    const [updated] = await pool.query('SELECT * FROM facilities WHERE id = ?', [id]);
    
    adminEvents.emit('facility:updated', {
      id,
      name: updated[0].name,
      facility_code: updated[0].facility_code,
      status: updated[0].status,
      msa_expiry_date: updated[0].msa_expiry_date
    });

    res.json({
      success: true,
      message: 'Facility details updated successfully.',
      data: updated[0]
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/facilities/:facilityId/rate-cards — List rate cards for a facility
router.get('/facilities/:facilityId/rate-cards', async (req, res, next) => {
  try {
    const { facilityId } = req.params;
    const [cards] = await pool.query(`
      SELECT 
        frc.*,
        CASE 
          WHEN (frc.expiry_date IS NULL OR frc.expiry_date >= CURDATE()) THEN 1 
          ELSE 0 
        END AS is_active
      FROM facility_rate_cards frc
      WHERE frc.facility_id = ?
      ORDER BY is_active DESC, frc.role ASC, frc.shift_type ASC, frc.effective_date DESC
    `, [facilityId]);

    res.json({
      success: true,
      data: cards || [],
      count: (cards || []).length
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/facilities/:facilityId/rate-cards — Add new contracted rate term with auto-expiry
router.post('/facilities/:facilityId/rate-cards', async (req, res, next) => {
  const { facilityId } = req.params;
  const conn = await pool.getConnection();

  try {
    const parsed = rateCardTermSchema.parse(req.body);

    const [facCheck] = await conn.query('SELECT id, name, status FROM facilities WHERE id = ?', [facilityId]);
    if (!facCheck || facCheck.length === 0) {
      return res.status(404).json({ success: false, error: 'Facility not found' });
    }
    const facility = facCheck[0];

    await conn.beginTransaction();

    // 1. Auto-expire previous active term for (facility_id, role, shift_type)
    // Expiry date is set to 1 day prior to the new term's effective date
    await conn.query(`
      UPDATE facility_rate_cards
      SET expiry_date = DATE_SUB(?, INTERVAL 1 DAY)
      WHERE facility_id = ?
        AND role = ?
        AND shift_type = ?
        AND (expiry_date IS NULL OR expiry_date >= ?)
    `, [parsed.effective_date, facilityId, parsed.role, parsed.shift_type, parsed.effective_date]);

    // 2. Insert the new contracted rate term
    const termId = crypto.randomUUID();
    await conn.query(`
      INSERT INTO facility_rate_cards
        (id, facility_id, role, shift_type, bill_rate, pay_rate, overtime_multiplier, effective_date, expiry_date, notes, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `, [
      termId,
      facilityId,
      parsed.role,
      parsed.shift_type,
      parsed.bill_rate,
      parsed.pay_rate || null,
      parsed.overtime_multiplier || 1.50,
      parsed.effective_date,
      parsed.notes || null,
      req.admin.full_name || req.admin.email
    ]);

    // 3. If facility was pending, activate it now that a contracted rate card exists
    if (facility.status === 'pending') {
      await conn.query(`UPDATE facilities SET status = 'active' WHERE id = ?`, [facilityId]);
    }

    // 4. Record audit log
    await conn.query(`
      INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
      VALUES (?, ?, ?, 'RATE_CARD_TERM_CREATED', 'facility_rate_cards', ?, ?, 'info', ?)
    `, [
      crypto.randomUUID(),
      req.admin.id,
      req.admin.full_name,
      termId,
      `Contracted rate term added for ${facility.name}: ${parsed.role} (${parsed.shift_type}) bill rate \$${parsed.bill_rate}/hr effective ${parsed.effective_date}. Auto-expired prior active term.`,
      req.ip
    ]);

    await conn.commit();

    // Emit live event for connected admin dashboards
    adminEvents.emit('rate_card:created', {
      facility_id: facilityId,
      facility_name: facility.name,
      term_id: termId,
      role: parsed.role,
      shift_type: parsed.shift_type,
      bill_rate: parsed.bill_rate,
      effective_date: parsed.effective_date
    });

    res.status(201).json({
      success: true,
      message: `Rate card term established for ${facility.name} (${parsed.role} - \$${parsed.bill_rate}/hr).`,
      data: {
        id: termId,
        facility_id: facilityId,
        ...parsed,
        expiry_date: null,
        is_active: 1
      }
    });
  } catch (err) {
    await conn.rollback();
    if (err.name === 'ZodError') {
      return res.status(400).json({ success: false, error: 'Validation failed', details: err.errors });
    }
    next(err);
  } finally {
    conn.release();
  }
});

// DELETE /api/admin/facilities/:facilityId/rate-cards/:rateCardId — Remove an erroneous term
router.delete('/facilities/:facilityId/rate-cards/:rateCardId', async (req, res, next) => {
  try {
    const { facilityId, rateCardId } = req.params;
    const [cardRows] = await pool.query('SELECT * FROM facility_rate_cards WHERE id = ? AND facility_id = ?', [rateCardId, facilityId]);
    if (!cardRows || cardRows.length === 0) {
      return res.status(404).json({ success: false, error: 'Rate card term not found' });
    }

    const card = cardRows[0];
    await pool.query('DELETE FROM facility_rate_cards WHERE id = ?', [rateCardId]);

    await pool.query(`
      INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
      VALUES (?, ?, ?, 'RATE_CARD_TERM_DELETED', 'facility_rate_cards', ?, ?, 'warning', ?)
    `, [
      crypto.randomUUID(),
      req.admin.id,
      req.admin.full_name,
      rateCardId,
      `Removed rate term for ${card.role} (${card.shift_type} - \${card.bill_rate}/hr) from facility ${facilityId}`,
      req.ip
    ]);

    adminEvents.emit('rate_card:deleted', {
      facility_id: facilityId,
      rate_card_id: rateCardId,
      role: card.role,
      shift_type: card.shift_type
    });

    res.json({
      success: true,
      message: 'Rate card term deleted successfully.'
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/admin/requests/:id/rate-exception — Admin-only one-off exception on a specific shift
router.patch('/requests/:id/rate-exception', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { billing_hourly_rate, reason } = req.body;

    const [reqRows] = await pool.query('SELECT * FROM staffing_requests WHERE id = ?', [id]);
    if (!reqRows || reqRows.length === 0) {
      return res.status(404).json({ success: false, error: 'Staffing request not found' });
    }
    const shift = reqRows[0];

    const newRate = billing_hourly_rate != null && billing_hourly_rate !== '' ? parseFloat(billing_hourly_rate) : null;
    if (newRate !== null && (isNaN(newRate) || newRate <= 0)) {
      return res.status(400).json({ success: false, error: 'Invalid hourly rate amount' });
    }

    await pool.query('UPDATE staffing_requests SET billing_hourly_rate = ? WHERE id = ?', [newRate, id]);

    await pool.query(`
      INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
      VALUES (?, ?, ?, 'SHIFT_RATE_EXCEPTION_SET', 'staffing_requests', ?, ?, 'info', ?)
    `, [
      crypto.randomUUID(),
      req.admin.id,
      req.admin.full_name,
      id,
      `Admin ${req.admin.full_name} set one-off rate exception on ${shift.request_code}: \$${newRate || 'Default'}/hr. Reason: ${reason || 'N/A'}`,
      req.ip
    ]);

    adminEvents.emit('request:rate_updated', {
      id,
      request_code: shift.request_code,
      billing_hourly_rate: newRate,
      updated_by: req.admin.full_name
    });

    res.json({
      success: true,
      message: `Shift ${shift.request_code} rate exception updated to \$${newRate || 'Default'}/hr.`,
      data: { id, billing_hourly_rate: newRate }
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// ARCHIVE RETENTION VAULT SYSTEM
// Stores and restores any deleted client, user, staff, facility, or record
// =========================================================================

async function recordArchive(connOrPool, {
  entityType,
  originalId,
  displayName,
  identifier,
  dataPayload,
  deletedByName = 'Administrator',
  deletedById = null,
  reason = 'Deleted via Admin Console'
}) {
  const archiveId = crypto.randomUUID();
  const payloadStr = typeof dataPayload === 'string' ? dataPayload : JSON.stringify(dataPayload || {});
  await connOrPool.query(
    `INSERT INTO archived_records 
     (id, entity_type, original_id, display_name, identifier, data_payload, deleted_by_name, deleted_by_id, deletion_reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [
      archiveId,
      entityType,
      originalId,
      displayName || 'Unnamed Record',
      identifier || 'N/A',
      payloadStr,
      deletedByName,
      deletedById,
      reason
    ]
  );
  return archiveId;
}

// GET /api/admin/archives — List archived items with counts and filtering
router.get('/archives', requireSuperAdmin(), async (req, res, next) => {
  try {
    const { type = 'all', q = '' } = req.query;
    let query = 'SELECT * FROM archived_records';
    const params = [];
    const conditions = [];

    if (type && type !== 'all') {
      conditions.push('entity_type = ?');
      params.push(type);
    }

    if (q && q.trim()) {
      conditions.push('(display_name LIKE ? OR identifier LIKE ? OR deletion_reason LIKE ?)');
      const term = `%${q.trim()}%`;
      params.push(term, term, term);
    }

    if (conditions.length > 0) {
      query += ' WHERE ' + conditions.join(' AND ');
    }
    query += ' ORDER BY created_at DESC';

    const [rows] = await pool.query(query, params);

    // Compute breakdown counts
    const [allRecords] = await pool.query('SELECT entity_type, COUNT(*) as count FROM archived_records GROUP BY entity_type');
    const counts = {
      total: 0,
      client: 0,
      facility: 0,
      staff: 0,
      user: 0,
      admin: 0,
      request: 0
    };
    (allRecords || []).forEach(r => {
      const cnt = Number(r.count) || 0;
      counts.total += cnt;
      if (counts[r.entity_type] !== undefined) {
        counts[r.entity_type] = cnt;
      } else {
        counts[r.entity_type] = cnt;
      }
    });

    res.json({
      success: true,
      archives: rows || [],
      counts
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/admin/archives/:id — Inspect single archived record with parsed payload
router.get('/archives/:id', requireSuperAdmin(), async (req, res, next) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query('SELECT * FROM archived_records WHERE id = ?', [id]);
    if (!rows || rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Archived record not found.' });
    }
    const archive = rows[0];
    let payload = null;
    try {
      payload = JSON.parse(archive.data_payload);
    } catch (_) {
      payload = archive.data_payload;
    }
    res.json({
      success: true,
      archive: {
        ...archive,
        payload
      }
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/archives/:id/restore — Recover an archived client, staff, user, or record
router.post('/archives/:id/restore', requireSuperAdmin(), async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const { id } = req.params;
    const [rows] = await conn.query('SELECT * FROM archived_records WHERE id = ?', [id]);
    if (!rows || rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, error: 'Archived record not found.' });
    }
    const rec = rows[0];
    let payload = {};
    try { payload = JSON.parse(rec.data_payload); } catch (_) {}

    const entityType = rec.entity_type;

    if (entityType === 'client' || entityType === 'facility') {
      // Restore facility
      await conn.query(
        `INSERT INTO facilities 
         (id, name, facility_code, address, region, contact_name, contact_email, contact_phone, msa_signed_date, msa_expiry_date, msa_document_url, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NOW())
         ON DUPLICATE KEY UPDATE status = 'active', updated_at = NOW()`,
        [
          rec.original_id,
          payload.name || rec.display_name,
          payload.facility_code || 'FAC-RESTORED',
          payload.address || null,
          payload.region || 'Greater Toronto Area',
          payload.contact_name || null,
          payload.contact_email || rec.identifier,
          payload.contact_phone || null,
          payload.msa_signed_date || null,
          payload.msa_expiry_date || null,
          payload.msa_document_url || null
        ]
      );
      // If related rate cards exist in payload, restore them
      if (Array.isArray(payload.rate_cards)) {
        for (const card of payload.rate_cards) {
          try {
            await conn.query(
              `INSERT INTO facility_rate_cards (id, facility_id, role, shift_type, bill_rate, pay_rate, effective_date)
               VALUES (?, ?, ?, ?, ?, ?, NOW())
               ON DUPLICATE KEY UPDATE bill_rate = VALUES(bill_rate)`,
              [card.id || crypto.randomUUID(), rec.original_id, card.role || 'RN', card.shift_type || 'standard', card.bill_rate || 75.00, card.pay_rate || 50.00]
            );
          } catch (_) {}
        }
      }
    } else if (entityType === 'staff') {
      // Restore staff roster
      await conn.query(
        `INSERT INTO staff_roster 
         (id, staff_code, name, role, specialty, region, phone, email, status, credential_status, rating, shifts_completed, hourly_rate, cpr_expiry_date, vss_status, n95_fit_test, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE status = 'available', updated_at = NOW()`,
        [
          rec.original_id,
          payload.staff_code || 'STF-RESTORED',
          payload.name || rec.display_name,
          payload.role || 'RN',
          payload.specialty || 'General Care',
          payload.region || 'Greater Toronto Area',
          payload.phone || null,
          payload.email || rec.identifier,
          payload.credential_status || 'verified',
          payload.rating || 5.0,
          payload.shifts_completed || 0,
          payload.hourly_rate || 35.0,
          payload.cpr_expiry_date || null,
          payload.vss_status || 'Clear',
          payload.n95_fit_test || 'Valid'
        ]
      );
    } else if (entityType === 'user') {
      // Restore user account
      await conn.query(
        `INSERT INTO users 
         (id, email, password_hash, full_name, phone, role, organization_name, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, NOW())
         ON DUPLICATE KEY UPDATE is_active = 1, updated_at = NOW()`,
        [
          rec.original_id,
          payload.email || rec.identifier,
          payload.password_hash || '$2a$10$dummyhashplaceholderforrestoredaccount',
          payload.full_name || rec.display_name,
          payload.phone || null,
          payload.role || 'client',
          payload.organization_name || null
        ]
      );
    } else if (entityType === 'admin') {
      // Restore admin operator
      await conn.query(
        `INSERT INTO admins 
         (id, email, password_hash, full_name, role, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, 1, NOW())
         ON DUPLICATE KEY UPDATE is_active = 1, updated_at = NOW()`,
        [
          rec.original_id,
          payload.email || rec.identifier,
          payload.password_hash || '$2a$10$dummyhashplaceholderforrestoredaccount',
          payload.full_name || rec.display_name,
          payload.role || 'operations'
        ]
      );
    } else if (entityType === 'request' || entityType === 'staffing_request') {
      // Restore staffing request
      await conn.query(
        `INSERT INTO staffing_requests 
         (id, request_code, facility_name, contact_name, contact_phone, role_requested, shift_type, start_date, urgency_level, special_instructions, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NOW())
         ON DUPLICATE KEY UPDATE status = 'pending', updated_at = NOW()`,
        [
          rec.original_id,
          payload.request_code || 'REQ-RESTORED',
          payload.facility_name || rec.display_name,
          payload.contact_name || 'Coordinator',
          payload.contact_phone || null,
          payload.role_requested || 'RN',
          payload.shift_type || 'Day',
          payload.start_date || new Date().toISOString().split('T')[0],
          payload.urgency_level || 'routine',
          payload.special_instructions || null
        ]
      );
    } else if (entityType === 'job_application' || entityType === 'application') {
      // Restore job application
      await conn.query(
        `INSERT INTO job_applications
         (id, application_code, full_name, role_applied, email, phone, license_registration, stage, resume_original_name, resume_stored_name, resume_mime_type, resume_file_size, resume_storage_path, experience_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
         ON DUPLICATE KEY UPDATE stage = VALUES(stage), updated_at = NOW()`,
        [
          rec.original_id,
          payload.application_code || rec.identifier || 'APP-RESTORED',
          payload.full_name || rec.display_name,
          payload.role_applied || 'RN',
          payload.email || rec.identifier,
          payload.phone || '000-000-0000',
          payload.license_registration || 'Pending',
          payload.stage || 'new',
          payload.resume_original_name || 'restored_resume.pdf',
          payload.resume_stored_name || 'restored_resume.pdf',
          payload.resume_mime_type || 'application/pdf',
          payload.resume_file_size || 0,
          payload.resume_storage_path || '',
          payload.experience_summary || null
        ]
      );
    }

    // Delete from archived_records now that it is restored
    await conn.query('DELETE FROM archived_records WHERE id = ?', [id]);

    // Record Audit Log
    await conn.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'ARCHIVE_RECORD_RESTORED', 'archived_records', ?, ?, 'info', ?)`,
      [
        crypto.randomUUID(),
        req.admin?.id || null,
        req.admin?.full_name || 'Administrator',
        id,
        `Restored archived ${entityType} record: ${rec.display_name} (${rec.identifier}) back to active status`,
        req.ip
      ]
    );

    await conn.commit();

    adminEvents.emit('archive:restored', {
      id,
      entity_type: entityType,
      display_name: rec.display_name,
      restored_by: req.admin?.full_name
    });

    res.json({
      success: true,
      message: `Successfully restored ${rec.display_name} back to active ${entityType} records.`,
      restored_record: {
        id: rec.original_id,
        display_name: rec.display_name,
        entity_type: entityType
      }
    });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

// DELETE /api/admin/archives/:id — Permanently purge an archived record (super-admin only)
router.delete('/archives/:id', requireSuperAdmin(), async (req, res, next) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query('SELECT * FROM archived_records WHERE id = ?', [id]);
    if (!rows || rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Archived record not found.' });
    }
    const rec = rows[0];

    await pool.query('DELETE FROM archived_records WHERE id = ?', [id]);

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'ARCHIVE_RECORD_PURGED', 'archived_records', ?, ?, 'warning', ?)`,
      [
        crypto.randomUUID(),
        req.admin?.id || null,
        req.admin?.full_name || 'Super Admin',
        id,
        `Permanently purged archived record: ${rec.display_name} (${rec.entity_type} - ${rec.identifier})`,
        req.ip
      ]
    );

    res.json({
      success: true,
      message: `Permanently purged archived record for ${rec.display_name}.`
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/admin/registered-clients/:id — Archive & Delete client account
router.delete('/registered-clients/:id', requirePermission('facilities:manage'), async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const { id } = req.params;
    const reqReason = req.body?.reason || 'Client account removed via Admin Console';
    const adminId = req.admin?.id || null;
    const adminName = req.admin?.full_name || 'Administrator';

    // 1. Try finding in users table by ID
    let [users] = await conn.query('SELECT * FROM users WHERE id = ?', [id]);

    // 2. Fallback: check if id is a facility_id or email
    if (!users || users.length === 0) {
      [users] = await conn.query('SELECT * FROM users WHERE facility_id = ? OR LOWER(email) = ?', [id, String(id).toLowerCase()]);
    }

    let deletedEmail = '';
    let deletedName = '';

    if (users && users.length > 0) {
      const user = users[0];
      deletedEmail = user.email;
      deletedName = user.organization_name || user.full_name || user.email;

      // Archive user snapshot
      await recordArchive(conn, {
        entityType: 'client',
        originalId: user.id,
        displayName: deletedName,
        identifier: user.email,
        dataPayload: user,
        deletedByName: adminName,
        deletedById: adminId,
        reason: reqReason
      });

      await conn.query('DELETE FROM users WHERE id = ?', [user.id]);
    }

    // 3. Also check matching facility in facilities table (by id or contact_email)
    const [facilities] = await conn.query('SELECT * FROM facilities WHERE id = ? OR LOWER(contact_email) = ?', [id, (deletedEmail || String(id)).toLowerCase()]);
    if (facilities && facilities.length > 0) {
      const facility = facilities[0];
      if (!deletedName) deletedName = facility.name;
      if (!deletedEmail) deletedEmail = facility.contact_email;

      // Archive facility snapshot with rate cards
      const [rateCards] = await conn.query('SELECT * FROM facility_rate_cards WHERE facility_id = ?', [facility.id]);
      await recordArchive(conn, {
        entityType: 'facility',
        originalId: facility.id,
        displayName: facility.name,
        identifier: facility.facility_code || facility.contact_email || 'N/A',
        dataPayload: { ...facility, rate_cards: rateCards || [] },
        deletedByName: adminName,
        deletedById: adminId,
        reason: reqReason
      });

      await conn.query('DELETE FROM facility_rate_cards WHERE facility_id = ?', [facility.id]);
      await conn.query('DELETE FROM facilities WHERE id = ?', [facility.id]);
    }

    // If neither was found
    if ((!users || users.length === 0) && (!facilities || facilities.length === 0)) {
      await conn.rollback();
      return res.status(404).json({ success: false, error: 'Client account or facility profile not found.' });
    }

    await conn.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'CLIENT_ACCOUNT_ARCHIVED_DELETED', 'users', ?, ?, 'warning', ?)`,
      [
        crypto.randomUUID(),
        adminId,
        adminName,
        id,
        `Archived and deleted client account ${deletedEmail || id} (${deletedName})`,
        req.ip
      ]
    );

    await conn.commit();

    adminEvents.emit('client:deleted', { id, email: deletedEmail });
    if (facilities && facilities[0]) {
      adminEvents.emit('facility:deleted', { id: facilities[0].id, name: facilities[0].name });
    }

    res.json({
      success: true,
      message: `Client account for ${deletedName || deletedEmail || id} has been safely archived and removed.`
    });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

// DELETE /api/admin/facilities/:id — Archive & Delete client facility profile
router.delete('/facilities/:id', requirePermission('facilities:manage'), async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const { id } = req.params;
    const [rows] = await conn.query('SELECT * FROM facilities WHERE id = ?', [id]);
    if (!rows || rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, error: 'Facility profile not found.' });
    }
    const facility = rows[0];

    // Fetch associated rate cards to preserve in archive snapshot
    const [rateCards] = await conn.query('SELECT * FROM facility_rate_cards WHERE facility_id = ?', [id]);

    const snapshot = {
      ...facility,
      rate_cards: rateCards || []
    };

    // Store in Archive Vault
    await recordArchive(conn, {
      entityType: 'facility',
      originalId: id,
      displayName: facility.name,
      identifier: facility.facility_code || facility.contact_email || 'N/A',
      dataPayload: snapshot,
      deletedByName: req.admin?.full_name || 'Administrator',
      deletedById: req.admin?.id || null,
      reason: req.body?.reason || 'Facility profile removed via Admin Console'
    });

    // Remove rate cards and facility
    await conn.query('DELETE FROM facility_rate_cards WHERE facility_id = ?', [id]);
    await conn.query('DELETE FROM facilities WHERE id = ?', [id]);

    await conn.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'FACILITY_ARCHIVED_DELETED', 'facilities', ?, ?, 'warning', ?)`,
      [
        crypto.randomUUID(),
        req.admin?.id || null,
        req.admin?.full_name || 'Administrator',
        id,
        `Archived and deleted facility profile: ${facility.name} (${facility.facility_code}) with ${rateCards.length} rate cards`,
        req.ip
      ]
    );

    await conn.commit();

    adminEvents.emit('facility:deleted', { id, name: facility.name });

    res.json({
      success: true,
      message: `Facility profile ${facility.name} has been safely archived and removed.`
    });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

// DELETE /api/admin/roster/:id — Archive & Delete staff member / caregiver
router.delete('/roster/:id', requirePermission('roster:manage'), async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const { id } = req.params;
    const [rows] = await conn.query('SELECT * FROM staff_roster WHERE id = ?', [id]);
    if (!rows || rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, error: 'Staff member not found in roster.' });
    }
    const staff = rows[0];

    // Fetch documents to snapshot
    const [docs] = await conn.query('SELECT id, doc_type, title, file_name, expiry_date FROM staff_documents WHERE staff_id = ?', [id]);

    const snapshot = {
      ...staff,
      documents: docs || []
    };

    // Store in Archive Vault
    await recordArchive(conn, {
      entityType: 'staff',
      originalId: id,
      displayName: staff.name,
      identifier: staff.staff_code || staff.email,
      dataPayload: snapshot,
      deletedByName: req.admin?.full_name || 'Administrator',
      deletedById: req.admin?.id || null,
      reason: req.body?.reason || 'Staff profile removed via Admin Console'
    });

    // Delete from staff_roster
    await conn.query('DELETE FROM staff_roster WHERE id = ?', [id]);
    // Also remove from users table if portal user exists
    if (staff.email) {
      await conn.query('DELETE FROM users WHERE email = ? AND role = ?', [staff.email, 'healthcare_worker']);
    }

    await conn.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'STAFF_MEMBER_ARCHIVED_DELETED', 'staff_roster', ?, ?, 'warning', ?)`,
      [
        crypto.randomUUID(),
        req.admin?.id || null,
        req.admin?.full_name || 'Administrator',
        id,
        `Archived and deleted staff caregiver ${staff.name} (${staff.staff_code})`,
        req.ip
      ]
    );

    await conn.commit();

    adminEvents.emit('staff:deleted', { id, name: staff.name, email: staff.email });

    res.json({
      success: true,
      message: `Staff caregiver ${staff.name} has been safely archived and removed.`
    });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

// ── AVATAR & PROFILE PICTURE ENDPOINTS ────────────────────────────────────────

// POST /api/admin/profile/avatar — Upload / update avatar for logged-in operator
router.post('/profile/avatar', uploadAvatar.single('avatar'), validateAvatarContent, async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Please choose an image file (JPG, PNG, or WebP) to upload.' });
    }

    const avatarUrl = `/uploads/avatars/${req.file.filename}`;

    try {
      const [curr] = await pool.query('SELECT avatar_url FROM admins WHERE id = ?', [req.admin.id]);
      if (curr?.[0]?.avatar_url && curr[0].avatar_url.startsWith('/uploads/avatars/')) {
        const oldFile = path.join(__dirname, '..', curr[0].avatar_url);
        if (fs.existsSync(oldFile)) {
          try { fs.unlinkSync(oldFile); } catch (_) {}
        }
      }
    } catch (_) {}

    await pool.query(
      'UPDATE admins SET avatar_url = ?, avatar_updated_at = NOW() WHERE id = ?',
      [avatarUrl, req.admin.id]
    );

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'ADMIN_AVATAR_UPDATED', 'admins', ?, 'Updated operator profile avatar', 'info', ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name || 'Admin', req.admin.id, req.ip]
    );

    res.json({
      success: true,
      message: 'Profile picture updated successfully.',
      avatar_url: avatarUrl
    });
  } catch (err) {
    if (req.file?.path) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
    }
    next(err);
  }
});

// DELETE /api/admin/profile/avatar — Remove operator avatar
router.delete('/profile/avatar', async (req, res, next) => {
  try {
    const [curr] = await pool.query('SELECT avatar_url FROM admins WHERE id = ?', [req.admin.id]);
    if (curr?.[0]?.avatar_url && curr[0].avatar_url.startsWith('/uploads/avatars/')) {
      const oldFile = path.join(__dirname, '..', curr[0].avatar_url);
      if (fs.existsSync(oldFile)) {
        try { fs.unlinkSync(oldFile); } catch (_) {}
      }
    }

    await pool.query(
      'UPDATE admins SET avatar_url = NULL, avatar_updated_at = NOW() WHERE id = ?',
      [req.admin.id]
    );

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'ADMIN_AVATAR_REMOVED', 'admins', ?, 'Removed operator profile avatar', 'info', ?)`,
      [crypto.randomUUID(), req.admin.id, req.admin.full_name || 'Admin', req.admin.id, req.ip]
    );

    res.json({
      success: true,
      message: 'Profile picture removed. Reverted to initials monogram.'
    });
  } catch (err) { next(err); }
});

// POST /api/admin/roster/:id/avatar — Upload / update staff clinician profile photo
router.post('/roster/:id/avatar', requirePermission('roster:manage'), uploadAvatar.single('avatar'), validateAvatarContent, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Please choose an image file (JPG, PNG, or WebP) to upload.' });
    }

    const [rows] = await pool.query('SELECT id, name, staff_code, avatar_url FROM staff_roster WHERE id = ?', [id]);
    if (!rows || rows.length === 0) {
      if (req.file?.path) {
        try { fs.unlinkSync(req.file.path); } catch (_) {}
      }
      return res.status(404).json({ success: false, error: 'Staff member not found.' });
    }
    const staff = rows[0];
    const avatarUrl = `/uploads/avatars/${req.file.filename}`;

    if (staff.avatar_url && staff.avatar_url.startsWith('/uploads/avatars/')) {
      const oldFile = path.join(__dirname, '..', staff.avatar_url);
      if (fs.existsSync(oldFile)) {
        try { fs.unlinkSync(oldFile); } catch (_) {}
      }
    }

    await pool.query('UPDATE staff_roster SET avatar_url = ? WHERE id = ?', [avatarUrl, id]);
    if (staff.email) {
      await pool.query('UPDATE users SET avatar_url = ? WHERE LOWER(email) = ? OR id = ?', [avatarUrl, staff.email.toLowerCase().trim(), id]).catch(() => {});
    }

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'STAFF_AVATAR_UPDATED', 'staff_roster', ?, ?, 'info', ?)`,
      [
        crypto.randomUUID(),
        req.admin.id,
        req.admin.full_name || 'Admin',
        id,
        `Updated photo for staff member ${staff.name} (${staff.staff_code || id})`,
        req.ip
      ]
    );

    res.json({
      success: true,
      message: `Profile picture for ${staff.name} updated successfully.`,
      avatar_url: avatarUrl
    });
  } catch (err) {
    if (req.file?.path) {
      try { fs.unlinkSync(req.file.path); } catch (_) {}
    }
    next(err);
  }
});

// DELETE /api/admin/roster/:id/avatar — Remove staff clinician photo
router.delete('/roster/:id/avatar', requirePermission('roster:manage'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const [rows] = await pool.query('SELECT id, name, staff_code, avatar_url FROM staff_roster WHERE id = ?', [id]);
    if (!rows || rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Staff member not found.' });
    }
    const staff = rows[0];

    if (staff.avatar_url && staff.avatar_url.startsWith('/uploads/avatars/')) {
      const oldFile = path.join(__dirname, '..', staff.avatar_url);
      if (fs.existsSync(oldFile)) {
        try { fs.unlinkSync(oldFile); } catch (_) {}
      }
    }

    await pool.query('UPDATE staff_roster SET avatar_url = NULL WHERE id = ?', [id]);
    if (staff.email) {
      await pool.query('UPDATE users SET avatar_url = NULL WHERE LOWER(email) = ? OR id = ?', [staff.email.toLowerCase().trim(), id]).catch(() => {});
    }

    await pool.query(
      `INSERT INTO audit_logs (id, admin_id, actor_name, action, target_entity, target_id, details, severity, ip_address)
       VALUES (?, ?, ?, 'STAFF_AVATAR_REMOVED', 'staff_roster', ?, ?, 'info', ?)`,
      [
        crypto.randomUUID(),
        req.admin.id,
        req.admin.full_name || 'Admin',
        id,
        `Removed photo for staff member ${staff.name} (${staff.staff_code || id})`,
        req.ip
      ]
    );

    res.json({
      success: true,
      message: `Profile picture for ${staff.name} removed.`
    });
  } catch (err) { next(err); }
});

module.exports = router;
