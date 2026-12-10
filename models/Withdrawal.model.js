const mongoose = require('mongoose');

// A payout to a runner or provider (money Geobuy owes them for completed jobs).
// Older records were withdrawals the worker requested; same collection.
const withdrawalSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0.01,
    },
    currency: {
      type: String,
      enum: ['GBP', 'NGN'],
      default: 'GBP',
    },
    country: {
      type: String,
      enum: ['GB', 'NG'],
      default: 'GB',
    },
    gateway: {
      type: String,
      enum: ['manual', 'paystack', 'stripe'],
      default: 'manual',
    },
    transferCode: String, // Paystack transfer code
    status: {
      type: String,
      // needs_bank_details: earned, but we can't send it until they add a bank account
      // failed: the transfer didn't go through — still owed, can be retried
      enum: ['pending', 'needs_bank_details', 'processing', 'completed', 'failed', 'rejected'],
      default: 'pending',
    },
    bankDetails: {
      bankName: String,
      sortCode: String,
      accountNumber: String,
      bankCode: String,
      accountName: String,
    },
    processedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    reference: String,
    processedAt: Date,
    failedAt: Date,
    failureReason: String,
    metadata: {
      type: mongoose.Schema.Types.Mixed,
    },
    // What the payout is for
    source: {
      type: String,
      enum: ['job', 'earlier_balance', 'withdrawal'],
      default: 'withdrawal',
    },
    description: String,
    errandId: { type: mongoose.Schema.Types.ObjectId, ref: 'Errand' },
    serviceRequestId: { type: mongoose.Schema.Types.ObjectId, ref: 'ServiceRequest' },
    paymentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Payment' },
    attempts: { type: Number, default: 0 },
  },
  {
    timestamps: true,
  }
);

// One payout per customer payment (stops a job being paid twice)
withdrawalSchema.index({ paymentId: 1 }, { unique: true, partialFilterExpression: { paymentId: { $exists: true } } });
withdrawalSchema.index({ userId: 1, status: 1 });

module.exports = mongoose.model('Withdrawal', withdrawalSchema);