'use strict';
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

// Intercept nodemailer transport BEFORE loading mailer/admin routes so every outbound email is captured
const nodemailer = require('nodemailer');
const capturedEmails = [];
nodemailer.createTransport = () => ({
  verify(cb) {
    if (typeof cb === 'function') cb(null, true);
  },
  async sendMail(mailOptions) {
    const info = {
      messageId: `<proof-${capturedEmails.length + 1}@divinefingershealthcare.ca>`,
      response: '250 2.0.0 OK'
    };
    capturedEmails.push({ ...mailOptions, messageId: info.messageId });
    return info;
  }
});

// Ensure SMTP path is exercised in sendRawMail
process.env.MAIL_DRIVER = 'smtp';
delete process.env.RESEND_API_KEY;
delete process.env.RESEND_KEY;
delete process.env.BREVO_API_KEY;
delete process.env.BREVO_KEY;

const express = require('express');
const cookieParser = require('cookie-parser');
const pool = require('../db');
const adminRoutes = require('../routes/admin');
const { initMailListener } = require('../services/mail/mailListener');
const { render } = require('../utils/mailTemplates');

const JWT_SECRET = process.env.JWT_ADMIN_SECRET || process.env.JWT_SECRET || 'divine_fingers_default_admin_jwt_secret_key_2026';

initMailListener();

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/admin', adminRoutes);
app.use((err, req, res, _next) => {
  res.status(500).json({ success: false, error: err.message });
});

function invokeApp({ method, url, body = null, token }) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.originalUrl = url;
    req.headers = {
      host: 'www.divinefingershealthcare.ca',
      'content-type': 'application/json',
      authorization: `Bearer ${token}`
    };
    req.cookies = { df_admin_session: token };
    req.body = body || {};
    req.ip = '127.0.0.1';
    req.protocol = 'https';
    req.get = (name) => req.headers[String(name).toLowerCase()];
    req.socket = { remoteAddress: '127.0.0.1' };
    req.connection = req.socket;

    const resHeaders = {};
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headersSent = false;
    res.locals = {};
    res.setHeader = (k, v) => { resHeaders[String(k).toLowerCase()] = v; };
    res.getHeader = (k) => resHeaders[String(k).toLowerCase()];
    res.removeHeader = (k) => { delete resHeaders[String(k).toLowerCase()]; };
    res.clearCookie = () => {};
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (payload) => {
      res.headersSent = true;
      resolve({ status: res.statusCode, body: payload, headers: resHeaders });
    };
    res.send = (payload) => {
      res.headersSent = true;
      resolve({ status: res.statusCode, body: payload, headers: resHeaders });
    };
    res.end = (payload) => {
      if (!res.headersSent) {
        res.headersSent = true;
        resolve({ status: res.statusCode, body: payload, headers: resHeaders });
      }
    };

    try {
      app.handle(req, res, (err) => {
        if (err) reject(err);
      });
    } catch (e) {
      reject(e);
    }
  });
}

describe('Dashboard Hiring -> Immediate Congratulatory Email E2E Proof', () => {
  const adminToken = jwt.sign(
    { id: 'adm-super-001', email: 'admin@divinefingershealthcare.ca', role: 'super-admin', full_name: 'Super Admin' },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  test('1. Hiring an applicant via PATCH /api/admin/applications/:id/stage sends ONE congratulatory email with default password', async () => {
    const uniqueEmail = `claire.nurse.${Date.now()}@example.com`;
    const appId = `app-e2e-${Date.now()}`;

    // Seed a second applicant in store so we also prove WHERE id = ? targets the exact applicant (not index 0)
    pool.inMemoryStore.job_applications.push({
      id: appId,
      application_code: 'APP-E2E-001',
      full_name: 'Claire Bennett',
      role_applied: 'Registered Nurse (RN)',
      email: uniqueEmail,
      phone: '+1 647 555 0188',
      license_registration: 'CNO-998811',
      stage: 'interview',
      created_at: new Date().toISOString()
    });

    const beforeCount = capturedEmails.length;
    const res = await invokeApp({
      method: 'PATCH',
      url: `/api/admin/applications/${appId}/stage`,
      body: { stage: 'hired' },
      token: adminToken
    });

    // Give any async event listeners a brief moment to complete (verifying no duplicate fires)
    await new Promise(r => setTimeout(r, 100));

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.email_sent, true);
    assert.equal(res.body.email_recipient, uniqueEmail);

    // Exactly ONE email dispatched (no duplicates)
    const sentForThisHire = capturedEmails.slice(beforeCount);
    assert.equal(sentForThisHire.length, 1, 'Expected exactly 1 congratulatory email, got ' + sentForThisHire.length);

    const mail = sentForThisHire[0];
    assert.equal(mail.to, uniqueEmail);
    assert.ok(mail.subject.includes('Congratulations'), 'Subject must include Congratulations');
    assert.ok(mail.html.includes('Claire'), 'Body must greet Claire');
    assert.ok(mail.html.includes('Registered Nurse (RN)'), 'Body must state role');
    assert.ok(mail.html.includes(uniqueEmail), 'Body must show login email');
    assert.ok(mail.html.includes('DivineFingers2026!'), 'Body must include default password');
    assert.ok(mail.html.includes('/portal.html'), 'Body must include Staff Portal link');
    assert.ok(mail.text.includes('DivineFingers2026!'), 'Plaintext fallback must include default password');

    // Verify application stage, user login credentials, staff roster, and outbox status
    const updatedApp = pool.inMemoryStore.job_applications.find(a => a.id === appId);
    assert.equal(updatedApp.stage, 'hired');

    const provisionedUser = pool.inMemoryStore.users.find(u => u.email === uniqueEmail);
    assert.ok(provisionedUser, 'Staff portal user must be provisioned');
    assert.equal(provisionedUser.role, 'healthcare_worker');
    assert.equal(await bcrypt.compare('DivineFingers2026!', provisionedUser.password_hash), true, 'Default password must authenticate against provisioned user');

    const outboxRecord = pool.inMemoryStore.email_outbox.find(o => o.type === 'staff_application_hired');
    assert.ok(outboxRecord, 'Outbox entry must be recorded');
    assert.equal(outboxRecord.status, 'sent');
  });

  test('2. Enrolling/adding new staff via POST /api/admin/roster sends congratulatory welcome email with default password', async () => {
    const uniqueEmail = `samuel.psw.${Date.now()}@example.com`;
    const beforeCount = capturedEmails.length;

    const res = await invokeApp({
      method: 'POST',
      url: '/api/admin/roster',
      body: {
        name: 'Samuel Okafor',
        role: 'PSW',
        phone: '+1 416 555 0177',
        email: uniqueEmail,
        specialty: 'Long-Term Care',
        region: 'Greater Toronto Area',
        hourly_rate: 32
      },
      token: adminToken
    });

    await new Promise(r => setTimeout(r, 100));

    assert.equal(res.status, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.email_sent, true);

    const sentForAdd = capturedEmails.slice(beforeCount);
    assert.equal(sentForAdd.length, 1, 'Expected exactly 1 staff_welcome email');

    const mail = sentForAdd[0];
    assert.equal(mail.to, uniqueEmail);
    assert.ok(mail.subject.includes('Congratulations'), 'Subject must include Congratulations');
    assert.ok(mail.html.includes('Samuel Okafor'), 'Body must greet Samuel Okafor');
    assert.ok(mail.html.includes(uniqueEmail), 'Body must include login email');
    assert.ok(mail.html.includes('DivineFingers2026!'), 'Body must include default password');
    assert.ok(mail.html.includes('/portal.html'), 'Body must include Staff Portal activation link');

    const provisionedUser = pool.inMemoryStore.users.find(u => u.email === uniqueEmail);
    assert.ok(provisionedUser, 'Portal user account must be provisioned');
    assert.equal(await bcrypt.compare('DivineFingers2026!', provisionedUser.password_hash), true);
  });

  test('3. Rendered template snapshot contains complete branding and credentials block', () => {
    const rendered = render('staff_application_hired', {
      first_name: 'Claire',
      full_name: 'Claire Bennett',
      role_applied: 'Registered Nurse (RN)',
      onboarding_url: 'https://www.divinefingershealthcare.ca/portal.html',
      email: 'claire.bennett@example.com',
      default_password: 'DivineFingers2026!'
    });
    assert.equal(rendered.subject, '🎉 Congratulations! You have been accepted to Divine Fingers Healthcare');
    assert.ok(rendered.html.includes('Divine Fingers Healthcare Services Inc.'));
    assert.ok(rendered.html.includes('Claire'));
    assert.ok(rendered.html.includes('DivineFingers2026!'));
  });

  test('4. Staff reset password sends reset link to staff email ONLY and never exposes reset_url to admin response', async () => {
    const staffEmail = `reset.nurse.${Date.now()}@example.com`;
    const staffId = `stf-reset-${Date.now()}`;
    pool.inMemoryStore.staff_roster.push({
      id: staffId,
      staff_code: 'DFH-9901',
      name: 'Maya Lin',
      role: 'RN',
      email: staffEmail,
      phone: '+1 416 555 0144',
      status: 'available',
      credential_status: 'verified'
    });

    const beforeCount = capturedEmails.length;
    const res = await invokeApp({
      method: 'POST',
      url: `/api/admin/staff/${staffId}/reset-password`,
      body: {},
      token: adminToken
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.email_sent, true);

    // Admin response MUST NOT expose reset_url, dev_reset_url, or token
    assert.equal(res.body.reset_url, undefined, 'reset_url must NOT be returned to admin');
    assert.equal(res.body.dev_reset_url, undefined, 'dev_reset_url must NOT be returned to admin');
    const serialized = JSON.stringify(res.body);
    assert.equal(serialized.includes('action=reset'), false, 'Reset link must not appear in admin response');
    assert.equal(serialized.includes('token='), false, 'Reset token must not appear in admin response');

    // Exactly 1 email delivered directly to staff email containing the reset link
    const sent = capturedEmails.slice(beforeCount);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, staffEmail);
    assert.ok(sent[0].html.includes('/login.html?action=reset&token='), 'Staff email must contain reset link');

    // User token hash must be stored in users table
    const userRow = pool.inMemoryStore.users.find(u => u.email === staffEmail);
    assert.ok(userRow && userRow.password_reset_token_hash, 'Reset token hash must be persisted for staff user');
  });

  test('5. Client reset password sends reset link to client email ONLY and never exposes reset_url to admin response', async () => {
    const clientEmail = `reset.client.${Date.now()}@example.com`;
    const clientId = `usr-reset-${Date.now()}`;
    pool.inMemoryStore.users.push({
      id: clientId,
      email: clientEmail,
      password_hash: '$2b$10$dummy',
      full_name: 'Facility Director',
      role: 'client',
      is_active: 1,
      email_verified: 1
    });

    const beforeCount = capturedEmails.length;
    const res = await invokeApp({
      method: 'POST',
      url: `/api/admin/registered-clients/${clientId}/reset-password`,
      body: {},
      token: adminToken
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.email_sent, true);
    assert.equal(res.body.reset_url, undefined);
    assert.equal(res.body.dev_reset_url, undefined);
    assert.equal(JSON.stringify(res.body).includes('token='), false);

    const sent = capturedEmails.slice(beforeCount);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, clientEmail);
    assert.ok(sent[0].html.includes('/login.html?action=reset&token='));
  });

  after(async () => {
    try { await pool.end(); } catch (_) {}
  });
});
