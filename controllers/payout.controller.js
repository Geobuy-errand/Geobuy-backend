// ============================================================
// Earnings & payouts — runners and providers (UK and Nigeria)
//
// Workers don't hold a balance with Geobuy. Each completed job creates a
// payout that is sent to their bank (see services/payouts.js):
//   Nigeria: automatically via Paystack Transfer
//   UK:      an admin pays by bank transfer and marks it paid
// ============================================================

const Withdrawal = require('../models/Withdrawal.model');
const Errand = require('../models/Errand.model');
const ServiceRequest = require('../models/ServiceRequest.model');
const User = require('../models/User.model');
const paystack = require('../services/payments/paystack');
const {
  autoPayoutsOn,
  earningsSummary,
  retryPayout,
  sendWaitingPayouts,
  sendPaystackPayout,
  markPaid,
  markFailed,
  hasBankDetails,
} = require('../services/payouts');
const { countryOfUser, getCountry } = require('../config/countries');
const { round2 } = require('../utils/money');

const PAYOUT_POPULATE = [
  { path: 'errandId', select: 'errandId' },
  { path: 'serviceRequestId', select: 'requestId serviceType' },
];

// GET /payouts/summary — the worker's Earnings page
exports.getEarnings = async (req, res) => {
  try {
    const country = countryOfUser(req.user);
    const summary = await earningsSummary(req.user._id);

    // Jobs they're doing that the customer has paid for: they'll be paid for
    // these once the customer confirms.
    const [errandsDue, servicesDue] = await Promise.all([
      Errand.find({ providerId: req.user._id, paymentStatus: 'paid', status: { $nin: ['cancelled', 'completed'] } }).select('providerAmount').lean(),
      ServiceRequest.find({ selectedProviderId: req.user._id, paymentStatus: 'paid', status: { $nin: ['cancelled', 'completed'] } })
        .select('providerAmount')
        .lean(),
    ]);
    const due = [...errandsDue, ...servicesDue];

    res.json({
      ...summary,
      currency: getCountry(country).currency,
      country,
      upcoming: round2(due.reduce((sum, j) => sum + (j.providerAmount || 0), 0)),
      upcomingJobs: due.length,
      hasBankDetails: hasBankDetails(req.user, country),
      bankDetails: req.user.bankDetails?.accountNumber
        ? {
            bankName: req.user.bankDetails.bankName,
            accountName: req.user.bankDetails.accountName,
            last4: String(req.user.bankDetails.accountNumber).slice(-4),
          }
        : null,
      automatic: await autoPayoutsOn(country),
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// GET /payouts — the worker's payout history
exports.getMyPayouts = async (req, res) => {
  try {
    const payouts = await Withdrawal.find({ userId: req.user._id }).populate(PAYOUT_POPULATE).sort({ createdAt: -1 }).limit(200);
    res.json(payouts);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// POST /payouts/:id/retry — the worker asks us to try again (after fixing bank details)
exports.retryMyPayout = async (req, res) => {
  try {
    const payout = await Withdrawal.findOne({ _id: req.params.id, userId: req.user._id });
    if (!payout) return res.status(404).json({ message: 'Payout not found' });
    const result = await retryPayout(payout);
    const fresh = await Withdrawal.findById(payout._id).populate(PAYOUT_POPULATE);
    res.status(result.ok ? 200 : result.statusCode || 502).json({ message: result.message, payout: fresh });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// POST /wallet/withdraw — removed: payouts are sent automatically after each job
exports.withdrawalsRetired = (req, res) =>
  res.status(410).json({ message: 'You don’t need to request payouts any more — we pay you automatically after each completed job.' });

// ------------------------------------------------------------
// Bank accounts
// ------------------------------------------------------------

// GET /payouts/banks — Nigerian banks (from Paystack)
exports.getBanks = async (req, res) => {
  try {
    const country = String(req.query.country || (req.user ? countryOfUser(req.user) : 'GB')).toUpperCase();
    if (country !== 'NG') return res.json([]);
    const banks = await paystack.listBanks();
    res.json(banks);
  } catch (error) {
    res.status(502).json({ message: `Could not load banks: ${error.message}` });
  }
};

// POST /payouts/bank-account/resolve { accountNumber, bankCode } — Nigeria name check
exports.resolveBankAccount = async (req, res) => {
  try {
    const { accountNumber, bankCode } = req.body;
    if (!/^\d{10}$/.test(String(accountNumber || ''))) {
      return res.status(400).json({ message: 'Account number must be 10 digits' });
    }
    if (!bankCode) return res.status(400).json({ message: 'Please select your bank' });
    const result = await paystack.resolveAccount(accountNumber, bankCode);
    res.json(result);
  } catch (error) {
    res.status(400).json({ message: "We couldn't verify that account. Check the number and bank." });
  }
};

// PUT /payouts/bank-account — save payout details, then send anything we owe
exports.saveBankAccount = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    const country = countryOfUser(user);
    const { bankName, bankCode, accountNumber, sortCode, accountName } = req.body;

    if (country === 'NG') {
      if (!/^\d{10}$/.test(String(accountNumber || ''))) {
        return res.status(400).json({ message: 'Account number must be 10 digits' });
      }
      if (!bankCode) return res.status(400).json({ message: 'Please select your bank' });

      let resolvedName = accountName;
      let recipientCode;
      if (paystack.isConfigured()) {
        const resolved = await paystack.resolveAccount(accountNumber, bankCode).catch(() => null);
        if (!resolved) return res.status(400).json({ message: "We couldn't verify that account. Check the number and bank." });
        resolvedName = resolved.accountName;
        const recipient = await paystack.createTransferRecipient({ name: resolvedName, accountNumber, bankCode });
        recipientCode = recipient.recipientCode;
      }

      user.bankDetails = {
        bankName,
        bankCode,
        accountNumber,
        accountName: resolvedName,
        isVerified: Boolean(recipientCode),
        paystackRecipientCode: recipientCode,
      };
    } else {
      const sc = String(sortCode || '').replace(/[\s-]/g, '');
      if (!/^\d{6}$/.test(sc)) return res.status(400).json({ message: 'Sort code must be 6 digits' });
      if (!/^\d{8}$/.test(String(accountNumber || ''))) return res.status(400).json({ message: 'Account number must be 8 digits' });
      user.bankDetails = { bankName, sortCode: sc, accountNumber, accountName, isVerified: false };
    }

    await user.save();
    // Anything we owe them that was waiting for bank details goes out now.
    const results = await sendWaitingPayouts(user._id);
    const sent = results.filter((r) => r.ok).length;
    res.json({
      message: sent ? `Bank details saved — sending ${sent} payout${sent > 1 ? 's' : ''} now` : 'Bank details saved',
      bankDetails: user.toJSON().bankDetails,
      payoutsSent: sent,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ------------------------------------------------------------
// Admin
// ------------------------------------------------------------

// GET /payouts/admin?status=&country=
exports.getAllPayouts = async (req, res) => {
  try {
    const { status, country } = req.query;
    const query = {};
    if (status === 'owed') query.status = { $in: ['pending', 'needs_bank_details', 'failed'] };
    else if (status) query.status = status;
    if (country) query.country = String(country).toUpperCase();
    const payouts = await Withdrawal.find(query)
      .populate('userId', 'fullName email country')
      .populate(PAYOUT_POPULATE)
      .sort({ createdAt: -1 })
      .limit(500);
    res.json(payouts);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// PUT /payouts/:id/process — admin
// body: { action: 'send' | 'mark_paid' | 'cancel', note }
//   send:      Nigeria — send it now with Paystack (also retries a failed one)
//   mark_paid: you paid it yourself by bank transfer (UK, or outside Paystack)
//   cancel:    it isn't owed (e.g. the job was refunded)
exports.processPayout = async (req, res) => {
  try {
    const action = req.body.action || { approved: 'send', completed: 'mark_paid', rejected: 'cancel', failed: 'cancel' }[req.body.status];
    const note = req.body.note || req.body.failureReason;
    const payout = await Withdrawal.findById(req.params.id);
    if (!payout) return res.status(404).json({ message: 'Payout not found' });
    if (['completed', 'rejected'].includes(payout.status)) return res.status(400).json({ message: 'This payout is already closed' });

    if (action === 'cancel') {
      if (payout.status === 'processing') return res.status(400).json({ message: 'This payout is being sent — wait for Paystack to finish' });
      const updated = await Withdrawal.findOneAndUpdate(
        { _id: payout._id, status: payout.status },
        { $set: { status: 'rejected', processedBy: req.user._id, processedAt: new Date(), failureReason: note || 'Cancelled by admin' } },
        { new: true }
      );
      return res.json({ message: 'Payout cancelled', payout: updated });
    }

    if (action === 'mark_paid') {
      if (payout.status === 'processing') return res.status(400).json({ message: 'This payout is being sent by Paystack' });
      const updated = await markPaid(payout, { processedBy: req.user._id, gateway: 'manual', ...(note ? { 'metadata.note': note } : {}) });
      return res.json({ message: 'Payout marked as paid', payout: updated });
    }

    if (action === 'send') {
      if (payout.country !== 'NG' || !paystack.isConfigured()) {
        return res.status(400).json({ message: 'Automatic sending is only available for Nigerian payouts with Paystack. Pay by bank transfer, then mark it paid.' });
      }
      const result =
        payout.status === 'pending'
          ? await sendPaystackPayout(payout, req.user._id)
          : await retryPayout(payout, { processedBy: req.user._id });
      const fresh = await Withdrawal.findById(payout._id);
      if (!result.ok) return res.status(result.statusCode || 502).json({ message: `Payout failed: ${result.message}`, payout: fresh });
      return res.json({ message: result.message, payout: fresh });
    }

    res.status(400).json({ message: 'Action must be send, mark_paid or cancel' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Called by the Paystack webhook
exports.completePayoutByReference = async (reference) => {
  const p = await Withdrawal.findOne({ reference });
  if (p) await markPaid(p);
};
exports.failPayoutByReference = async (reference, reason) => {
  const p = await Withdrawal.findOne({ reference });
  if (p) await markFailed(p, reason);
};
