const { createHmac, randomInt, timingSafeEqual } = require('node:crypto');
const mongoose = require('mongoose');
const User = require('../models/User');

const OTP_LIFETIME_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;

function hashOtp(userId, challengeId, purpose, code) {
  // A keyed hash protects a six-digit code even if the database alone is exposed.
  return createHmac('sha256', process.env.JWT_SECRET)
    .update(JSON.stringify(['bark:password-otp:v1', userId, challengeId, purpose, code]))
    .digest();
}

async function issuePasswordOtp(user, purpose) {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const challengeId = new mongoose.Types.ObjectId();
  await User.updateOne({ _id: user._id }, {
    $set: {
      passwordOtp: {
        _id: challengeId,
        hash: hashOtp(user._id, challengeId, purpose, code).toString('hex'),
        purpose,
        expiresAt: new Date(Date.now() + OTP_LIFETIME_MS),
        attempts: 0,
      },
    },
    $unset: { passwordResetOTP: 1, passwordResetOTPExpiry: 1, passwordResetOTPAttempts: 1 },
  });
  return code;
}

async function setPasswordWithOtp(user, purpose, code, password, passwordChangeDates = {}) {
  const challenge = user.passwordOtp;
  if (challenge?.purpose !== purpose) return 'Invalid OTP.';
  if (challenge.attempts >= MAX_ATTEMPTS) return 'Too many attempts. Please request a new code.';
  if (challenge.expiresAt <= new Date()) return 'OTP has expired. Please request a new code.';

  const guard = {
    'passwordOtp._id': challenge._id,
    'passwordOtp.expiresAt': { $gt: new Date() },
    'passwordOtp.attempts': { $lt: MAX_ATTEMPTS },
  };
  const hash = hashOtp(user._id, challenge._id, purpose, String(code).trim());
  if (!timingSafeEqual(Buffer.from(challenge.hash, 'hex'), hash)) {
    await User.updateOne({ _id: user._id, ...guard }, { $inc: { 'passwordOtp.attempts': 1 } });
    return 'Invalid OTP.';
  }

  // Include the challenge in the password write so a concurrent request cannot reuse it.
  user.$where = { ...guard, password: user.password };
  user.set({ ...passwordChangeDates, password, passwordOtp: undefined });
  try {
    await user.save();
    return null;
  } catch (error) {
    if (error instanceof mongoose.Error.DocumentNotFoundError) return 'Invalid OTP.';
    throw error;
  }
}

module.exports = { issuePasswordOtp, setPasswordWithOtp };
