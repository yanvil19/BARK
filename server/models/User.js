const mongoose = require('mongoose');
const bcrypt = require('bcrypt');

const passwordOtpSchema = new mongoose.Schema({
  hash: { type: String, required: true },
  purpose: { type: String, enum: ['reset', 'change'], required: true },
  expiresAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
});

function omitPasswordOtp(_doc, user) {
  delete user.passwordOtp;
  delete user.passwordResetOTP;
  delete user.passwordResetOTPExpiry;
  delete user.passwordResetOTPAttempts;
  return user;
}

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      required: [true, 'Password is required'],
      minlength: [6, 'Password must be at least 6 characters'],
    },
    role: {
      type: String,
      enum: ['super_admin', 'dean', 'program_chair', 'professor', 'student', 'alumni'],
      required: [true, 'Role is required'],
    },
    // For student/alumni: distinguish between student and alumni
    userType: {
      type: String,
      enum: ['student', 'alumni'],
      default: null,
    },
    // For student: Student ID (format: YYYY-XXXXXX)
    studentId: {
      type: String,
      default: null,
      trim: true,
    },
    // For alumni: Alumni ID (format: YYYY-XXXXXX)
    alumniId: {
      type: String,
      default: null,
      trim: true,
    },
    // For dean, program_chair, professor, student
    department: {
      default: null,
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Department',
    },
    // For program_chair, professor, student
    program: {
      default: null,
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Program',
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    receiveEmails: {
      type: Boolean,
      default: true,
    },
    mustChangePassword: {
      type: Boolean,
      default: false,
    },
    credentialsSent: {
      type: Boolean,
      default: false,
    },
    credentialsSentAt: {
      type: Date,
      default: null,
    },
    credentialEmailError: {
      type: String,
      default: null,
      trim: true,
    },
    passwordOtp: { type: passwordOtpSchema, select: false },
    // Hide legacy fields on existing accounts until they are cleared on reissue.
    passwordResetOTP: { type: String, select: false },
    passwordResetOTPExpiry: { type: Date, select: false },
    passwordResetOTPAttempts: { type: Number, select: false },
    lastEmailChange: {
      type: Date,
      default: null,
    },
    lastPasswordChange: {
      type: Date,
      default: null,
    },
    nextEmailChangeAllowedAt: {
      type: Date,
      default: null,
    },
    nextPasswordChangeAllowedAt: {
      type: Date,
      default: null,
    },
    // --- Login brute-force protection ---
    // Cumulative failed login counter; resets on successful login or lockout expiry.
    loginFailedAttempts: {
      type: Number,
      default: 0,
    },
    // When set, the account is locked until this timestamp.
    loginLockedUntil: {
      type: Date,
      default: null,
    },
    // Timestamp of the most recent failed login attempt.
    loginLastFailedAt: {
      type: Date,
      default: null,
    },
    // When the user last signed in successfully. With last_active_at it gives how long that visit lasted.
    lastLoginAt: {
      type: Date,
      default: null,
    },
    // Most recent heartbeat/active timestamp for presence tracking
    last_active_at: {
      type: Date,
      default: null,
      index: true,
    },
    // Board exam countdown a student or alumni sets on their dashboard
    boardExamCountdown: {
      label: {
        type: String,
        trim: true,
        maxlength: 120,
        default: '',
      },
      targetAt: {
        type: Date,
        default: null,
      },
    },
  },
  {
    timestamps: true,
    toJSON: { transform: omitPasswordOtp },
    toObject: { transform: omitPasswordOtp },
  }
);

// Hash password before saving
userSchema.pre('save', async function () {
  if (this._passwordAlreadyHashed) return;
  if (!this.isModified('password')) return;
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
});

// Compare entered password with hashed password
userSchema.methods.matchPassword = async function (enteredPassword) {
  return await bcrypt.compare(String(enteredPassword), this.password);
};

userSchema.index(
  { studentId: 1 },
  {
    unique: true,
    partialFilterExpression: { studentId: { $type: 'string' } },
  }
);
userSchema.index(
  { alumniId: 1 },
  {
    unique: true,
    partialFilterExpression: { alumniId: { $type: 'string' } },
  }
);

module.exports = mongoose.model('User', userSchema);
