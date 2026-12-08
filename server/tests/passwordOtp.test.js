const request = require('supertest');
const app = require('../app');
const User = require('../models/User');
const { sendEmail } = require('../utils/emailService');
const { resetForgotPasswordLimitsForTests } = require('../middleware/forgotPasswordRateLimit');
const { createUserAndToken } = require('./helpers');

const currentPassword = 'OtpTestPassword123!';
const newPassword = 'UpdatedOtpTestPassword123!';
const otpFields = ['passwordOtp', 'passwordResetOTP', 'passwordResetOTPExpiry', 'passwordResetOTPAttempts'];

let account;

beforeEach(async () => {
  resetForgotPasswordLimitsForTests();
  account = await createUserAndToken({ email: 'otp-test@example.com', password: currentPassword });
});

function resetRequest(code) {
  return request(app).post('/api/auth/reset-password')
    .send({ email: account.user.email, otp: code, newPassword });
}

function changeRequest(code) {
  return request(app).patch('/api/auth/update-credentials').set('Cookie', account.cookieHeader)
    .send({ currentPassword, otp: code, newPassword });
}

async function issueCode(purpose) {
  const res = purpose === 'reset'
    ? await request(app).post('/api/auth/forgot-password').send({ email: account.user.email })
    : await request(app).post('/api/auth/request-password-change-otp').set('Cookie', account.cookieHeader);
  expect(res.status).toBe(200);
  const { subject, html } = sendEmail.mock.lastCall[0];
  expect(subject).toContain(`password ${purpose} code`);
  const code = html.match(/\b\d{6}\b/)[0];
  expect(JSON.stringify(res.body)).not.toContain(code);
  return code;
}

function expectNoOtpFields(userRecord) {
  for (const field of otpFields) expect(userRecord).not.toHaveProperty(field);
}

it.each(['reset', 'change'])('hashes and consumes a %s code only in the matching flow', async (purpose) => {
  const code = await issueCode(purpose);
  const stored = await User.collection.findOne({ _id: account.user._id });
  expect(stored.passwordOtp).toMatchObject({ purpose, hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(stored.passwordOtp.hash).not.toBe(code);
  expect(stored.passwordResetOTP).toBeUndefined();

  const change = purpose === 'change';
  expect((await (change ? resetRequest(code) : changeRequest(code))).status).toBe(400);
  expect((await (change ? changeRequest(code) : resetRequest(code))).status).toBe(200);
  const user = await User.findById(account.user._id).select('+passwordOtp');
  expect(await user.matchPassword(newPassword)).toBe(true);
  expect(user.passwordOtp).toBeUndefined();
  expect((await resetRequest(code)).status).toBe(400);
});

it('accepts a code only once when two password reset requests arrive together', async () => {
  const code = await issueCode('reset');
  const responses = await Promise.all([resetRequest(code), resetRequest(code)]);
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 400]);
});

it('rejects expired codes and codes that have reached the failed-attempt limit', async () => {
  const code = await issueCode('reset');
  const wrong = code === '000000' ? '000001' : '000000';
  const failures = await Promise.all([resetRequest(wrong), resetRequest(wrong), resetRequest(wrong)]);
  expect(failures.map(({ status }) => status)).toEqual([400, 400, 400]);
  expect((await resetRequest(code)).body.message).toMatch(/Too many attempts/);

  const freshCode = await issueCode('reset');
  await User.collection.updateOne({ _id: account.user._id }, {
    $set: { 'passwordOtp.expiresAt': new Date(Date.now() - 1000) },
  });
  expect((await resetRequest(freshCode)).body.message).toMatch(/expired/);
});

it('rejects a legacy code and removes legacy fields when a new code is issued', async () => {
  const legacyCode = '123456';
  await User.collection.updateOne({ _id: account.user._id }, {
    $set: { passwordResetOTP: legacyCode, passwordResetOTPExpiry: new Date(Date.now() + 60_000) },
  });
  expect((await resetRequest(legacyCode)).status).toBe(400);
  expect((await changeRequest(legacyCode)).status).toBe(400);
  const code = await issueCode('reset');
  const stored = await User.collection.findOne({ _id: account.user._id });
  expect(stored.passwordResetOTP).toBeUndefined();
  expect((await resetRequest(code)).status).toBe(200);
});

it('omits new and legacy code fields from account responses and serialization', async () => {
  await issueCode('reset');
  const { cookieHeader } = await createUserAndToken({ role: 'super_admin', email: 'otp-admin@example.com' });
  const id = String(account.user._id);
  await User.collection.updateOne({ _id: account.user._id }, {
    $set: { passwordResetOTP: '123456', passwordResetOTPExpiry: new Date(), passwordResetOTPAttempts: 2 },
  });
  const requests = [
    request(app).get('/api/auth/me').set('Cookie', account.cookieHeader),
    request(app).get('/api/auth/users').set('Cookie', cookieHeader),
    request(app).get('/api/auth/users?all=true').set('Cookie', cookieHeader),
    request(app).patch(`/api/auth/users/${id}`).set('Cookie', cookieHeader).send({ name: 'Updated test user' }),
    request(app).patch(`/api/auth/users/${id}/email-toggle`).set('Cookie', cookieHeader).send({ receiveEmails: false }),
  ];
  // Keep the two writes sequential so the result assertions test representation only.
  for (const apiRequest of requests) {
    const res = await apiRequest;
    expect(res.status).toBe(200);
    const returnedUser = res.body.users?.find((user) => user._id === id) ?? res.body.user ?? res.body;
    expect(returnedUser._id).toBe(id);
    expectNoOtpFields(returnedUser);
  }

  const selected = await User.findById(id).select(otpFields.map((field) => `+${field}`).join(' '));
  expect(selected.passwordOtp).toBeDefined();
  expect(selected.passwordResetOTP).toBeDefined();
  expectNoOtpFields(selected.toJSON());
  expectNoOtpFields(selected.toObject());
});
