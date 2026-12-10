// ============================================================
// Payouts — paying runners and providers for completed jobs
//
// Geobuy sells the errand / service to the customer. When the customer
// confirms the job is done (or it is confirmed automatically after the
// "auto-complete" time in Admin → Settings), Geobuy pays the worker their
// share straight to their bank account. There is no in-app balance.
//
//   Nigeria: sent automatically with a Paystack Transfer
//            (Admin → Settings → "Pay Nigerian payouts automatically";
//            when it is switched off, an admin sends each one).
//   UK:      an admin pays by bank transfer and marks it paid
//            (no automatic UK payout provider is connected yet).
//
// A payout that can't be sent yet (no bank details, or the transfer is
// refused) stays on record as money Geobuy owes the worker and is sent as
// soon as the problem is fixed.
//
// Payout records live in the `withdrawals` collection (model: Withdrawal) so
// older records stay visible in the history.
// ============================================================

const crypto = require('crypto');
const Withdrawal = require('../models/Withdrawal.model');
const Transaction = require('../models/Transaction.model');
const User = require('../models/User.model');
const Settings = require('../models/Setting.model');
const createNotification = require('../utils/create-notification');
const paystack = require('./payments/paystack');
const { getCountry, normalizeCountry, countryOfUser } = require('../config/countries');
const { formatMoney, round2 } = require('../utils/money');

const OWED = ['pending', 'needs_bank_details', 'processing', 'failed'];

function payoutReference() {
  // Paystack: lowercase letters, digits, '-' or '_', 16–50 characters
  return `po_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
}

function hasBankDetails(user, country) {
  const b = user?.bankDetails || {};
  return country === 'NG' ? Boolean(b.accountNumber && b.bankCode) : Boolean(b.accountNumber && b.sortCode);
}

function bankSnapshot(user) {
  const b = user?.bankDetails || {};
  return {
    bankName: b.bankName || undefined,
    sortCode: b.sortCode,
    accountNumber: b.accountNumber,
    bankCode: b.bankCode,
    accountName: b.accountName,
  };
}

/** Are Nigerian payouts sent automatically right now? */
async function autoPayoutsOn(country) {
  if (normalizeCountry(country) !== 'NG') return false;
  const s = await Settings.getSettings();
  return s.features?.autoPayoutsEnabled !== false && s.features?.paystackPayoutsEnabled !== false && paystack.isConfigured();
}

async function notifyAdmins(title, message, data = {}) {
  const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
  for (const a of admins) await createNotification(a._id, 'payout_action_needed', title, message, data);
}

/**
 * Record that Geobuy owes a worker for a completed job and send it.
 * Safe to call twice for the same payment: the second call returns the first payout.
 */
async function createJobPayout({ userId, amount, currency, country, description, source = 'job', errandId, serviceRequestId, paymentId, io }) {
  amount = round2(amount);
  if (!(amount > 0)) return { payout: null, reason: 'nothing_to_pay' };
  if (paymentId) {
    const existing = await Withdrawal.findOne({ paymentId });
    if (existing) return { payout: existing, duplicate: true };
  }
  const user = await User.findById(userId);
  country = normalizeCountry(country || countryOfUser(user));
  const c = getCountry(country);
  const ready = hasBankDetails(user, country);

  const payout = await Withdrawal.create({
    userId,
    amount,
    currency: currency || c.currency,
    country,
    gateway: country === 'NG' ? 'paystack' : 'manual',
    status: ready ? 'pending' : 'needs_bank_details',
    bankDetails: bankSnapshot(user),
    reference: payoutReference(),
    source,
    description,
    errandId,
    serviceRequestId,
    paymentId,
  });

  await Transaction.create({
    userId,
    type: 'payout',
    amount,
    currency: payout.currency,
    status: 'pending',
    description: description || 'Earnings',
    reference: payout.reference,
    metadata: { payoutId: payout._id, errandId, serviceRequestId, paymentId },
  });

  const result = await dispatchPayout(payout);
  if (io) io.to(`user_${userId}`).emit('payout-updated', { payoutId: payout._id, status: result.payout?.status || payout.status });
  return { payout: result.payout || payout, sent: result.ok, message: result.message };
}

/** Decide what happens next to a payout that is waiting to be sent. */
async function dispatchPayout(payout, { processedBy } = {}) {
  const amountText = formatMoney(payout.amount, payout.currency);
  const what = payout.description ? ` for ${payout.description.replace(/^Earnings for /i, '')}` : '';

  if (payout.status === 'needs_bank_details') {
    await createNotification(
      payout.userId,
      'payout_action_needed',
      'Add your bank details to get paid',
      `You've earned ${amountText}${what}. Add your bank account in Earnings and we'll send it straight away.`,
      { payoutId: payout._id }
    );
    return { ok: false, payout, message: 'Waiting for bank details' };
  }

  if (await autoPayoutsOn(payout.country)) return sendPaystackPayout(payout, processedBy);

  // UK, or Nigerian automatic payouts switched off: an admin sends it.
  await createNotification(
    payout.userId,
    'payout_scheduled',
    'Payout on its way',
    payout.country === 'NG'
      ? `${amountText}${what} will be sent to your bank shortly.`
      : `${amountText}${what} will be paid to your bank by transfer, usually within 1–2 working days.`,
    { payoutId: payout._id }
  );
  const worker = await User.findById(payout.userId).select('fullName').lean();
  await notifyAdmins('Payout to send', `Send ${amountText} to ${worker?.fullName || 'a worker'}${what}.`, { payoutId: payout._id });
  return { ok: true, payout, message: 'Payout scheduled' };
}

/** A payout that couldn't be sent stays owed; tell the worker and the admins. */
async function markFailed(payout, reason) {
  const claimed = await Withdrawal.findOneAndUpdate(
    { _id: payout._id, status: { $in: ['pending', 'processing'] } },
    { $set: { status: 'failed', failedAt: new Date(), failureReason: reason || 'Transfer failed' }, $inc: { attempts: 1 } },
    { new: true }
  );
  if (!claimed) return null;
  const amountText = formatMoney(claimed.amount, claimed.currency);
  await createNotification(
    claimed.userId,
    'payout_failed',
    'We couldn’t send your payout yet',
    `We tried to send ${amountText} to your bank but it didn’t go through. We still owe you this money — please check your bank details in Earnings, or we’ll retry soon.`,
    { payoutId: claimed._id }
  );
  const worker = await User.findById(claimed.userId).select('fullName').lean();
  await notifyAdmins('Payout failed', `${amountText} to ${worker?.fullName || 'a worker'}: ${reason}. Retry it from Admin → Payouts.`, { payoutId: claimed._id });
  return claimed;
}

async function markPaid(payout, extra = {}) {
  const claimed = await Withdrawal.findOneAndUpdate(
    { _id: payout._id, status: { $in: ['pending', 'processing', 'failed', 'needs_bank_details'] } },
    { $set: { status: 'completed', processedAt: new Date(), ...extra } },
    { new: true }
  );
  if (!claimed) return null;
  await Transaction.updateOne({ reference: claimed.reference }, { $set: { status: 'completed', completedAt: new Date() } });
  await createNotification(
    claimed.userId,
    'payout_sent',
    'Payout sent',
    `${formatMoney(claimed.amount, claimed.currency)} has been sent to your bank account.`,
    { payoutId: claimed._id }
  );
  return claimed;
}

/**
 * Nigeria: send a payout with a Paystack Transfer.
 * Returns { ok, message, payout, statusCode }.
 */
async function sendPaystackPayout(payout, processedBy) {
  const user = await User.findById(payout.userId);
  let recipientCode = user?.bankDetails?.paystackRecipientCode;
  try {
    if (!recipientCode) {
      const { accountNumber, bankCode } = payout.bankDetails || {};
      const resolved = await paystack.resolveAccount(accountNumber, bankCode);
      const recipient = await paystack.createTransferRecipient({ name: resolved.accountName, accountNumber, bankCode });
      recipientCode = recipient.recipientCode;
      if (user) {
        user.bankDetails.paystackRecipientCode = recipientCode;
        user.bankDetails.accountName = resolved.accountName;
        user.bankDetails.isVerified = true;
        await user.save();
      }
    }
  } catch (err) {
    const failed = await markFailed(payout, `Bank account check failed: ${err.message}`);
    return { ok: false, message: `bank account check failed (${err.message})`, payout: failed || payout, statusCode: 502 };
  }

  const claimed = await Withdrawal.findOneAndUpdate(
    { _id: payout._id, status: 'pending' },
    { $set: { status: 'processing', gateway: 'paystack', ...(processedBy ? { processedBy } : {}) } },
    { new: true }
  );
  if (!claimed) return { ok: false, message: 'This payout is already being sent', payout, statusCode: 409 };

  try {
    const transfer = await paystack.transfer({
      amount: claimed.amount,
      recipientCode,
      reference: claimed.reference,
      reason: `GEOBUY payout ${claimed.reference}`,
    });
    claimed.transferCode = transfer.transferCode;
    claimed.metadata = { ...(claimed.metadata || {}), paystackStatus: transfer.status };
    await claimed.save();

    if (transfer.status === 'success') {
      const done = await markPaid(claimed);
      return { ok: true, message: 'Payout sent to the bank', payout: done || claimed };
    }
    if (transfer.status === 'otp') {
      await notifyAdmins(
        'Paystack needs an OTP',
        'Paystack is asking for an OTP before sending payouts. Turn off "Confirm transfers before sending" in your Paystack dashboard, or finish this transfer there.',
        { payoutId: claimed._id }
      );
      return { ok: true, message: 'Waiting for Paystack confirmation', payout: claimed };
    }
    return { ok: true, message: 'Payout on its way — it usually reaches the bank within minutes', payout: claimed };
  } catch (err) {
    const failed = await markFailed(claimed, `Paystack: ${err.message}`);
    return { ok: false, message: err.message, payout: failed || claimed, statusCode: 502 };
  }
}

/** Try again: picks up the worker's current bank details and a fresh reference. */
async function retryPayout(payoutOrId, { processedBy } = {}) {
  const payout = payoutOrId?._id ? payoutOrId : await Withdrawal.findById(payoutOrId);
  if (!payout) return { ok: false, statusCode: 404, message: 'Payout not found' };
  if (!['failed', 'needs_bank_details', 'pending'].includes(payout.status)) {
    return { ok: false, statusCode: 400, message: 'This payout has already been sent' };
  }
  const user = await User.findById(payout.userId);
  const ready = hasBankDetails(user, payout.country);
  const reset = await Withdrawal.findOneAndUpdate(
    { _id: payout._id, status: payout.status },
    {
      $set: {
        status: ready ? 'pending' : 'needs_bank_details',
        bankDetails: bankSnapshot(user),
        reference: payoutReference(),
      },
      $unset: { failureReason: '', failedAt: '' },
    },
    { new: true }
  );
  if (!reset) return { ok: false, statusCode: 409, message: 'This payout is already being sent' };
  await Transaction.updateOne({ reference: payout.reference }, { $set: { reference: reset.reference } });
  if (!ready) return { ok: false, statusCode: 400, message: 'Add your bank details first', payout: reset };
  return dispatchPayout(reset, { processedBy });
}

/** After a worker saves bank details: send everything we owe them. */
async function sendWaitingPayouts(userId) {
  const waiting = await Withdrawal.find({ userId, status: { $in: ['needs_bank_details', 'failed'] } });
  const results = [];
  for (const p of waiting) results.push(await retryPayout(p));
  return results;
}

/** Scheduler: send Nigerian payouts that are waiting (e.g. after auto payouts were switched back on). */
async function sendDuePayouts() {
  if (!(await autoPayoutsOn('NG'))) return;
  const due = await Withdrawal.find({ country: 'NG', status: 'pending', createdAt: { $lte: new Date(Date.now() - 5 * 60 * 1000) } }).limit(50);
  for (const p of due) await sendPaystackPayout(p).catch((e) => console.error('[payouts] send failed:', e.message));
}

/** Totals for a worker's Earnings page. */
async function earningsSummary(userId) {
  const all = await Withdrawal.find({ userId }).select('status amount').lean();
  const sum = (statuses) => round2(all.filter((p) => statuses.includes(p.status)).reduce((s, p) => s + (p.amount || 0), 0));
  const count = (statuses) => all.filter((p) => statuses.includes(p.status)).length;
  return {
    paidOut: sum(['completed']),
    onTheWay: sum(['pending', 'processing']),
    needsAction: sum(['needs_bank_details', 'failed']),
    needsActionCount: count(['needs_bank_details', 'failed']),
    totalEarned: sum(['completed', ...OWED]),
  };
}

/**
 * One-off: older versions kept earnings in an in-app balance. Turn any balance
 * left over into a payout owed to the worker (admins send it from Payouts).
 * Safe to run on every start.
 */
async function convertLeftoverBalances() {
  let Wallet;
  try {
    Wallet = require('../models/Wallet.model');
  } catch {
    return 0;
  }
  const wallets = await Wallet.find({ balance: { $gt: 0.009 } }).select('_id').lean();
  let converted = 0;
  for (const { _id } of wallets) {
    const w = await Wallet.findOneAndUpdate({ _id, balance: { $gt: 0.009 } }, { $set: { balance: 0 } }, { new: false });
    if (!w) continue;
    const user = await User.findById(w.userId).select('country bankDetails fullName');
    if (!user) continue;
    const country = countryOfUser(user);
    await Withdrawal.create({
      userId: w.userId,
      amount: round2(w.balance),
      currency: w.currency || getCountry(country).currency,
      country,
      gateway: country === 'NG' ? 'paystack' : 'manual',
      status: hasBankDetails(user, country) ? 'pending' : 'needs_bank_details',
      bankDetails: bankSnapshot(user),
      reference: payoutReference(),
      source: 'earlier_balance',
      description: 'Earnings from before automatic payouts',
    });
    converted++;
  }
  if (converted) {
    await notifyAdmins('Earlier balances to pay out', `${converted} worker balance(s) from the old in-app balance are now payouts. Send them from Admin → Payouts.`);
    console.log(`[payouts] converted ${converted} leftover balance(s) into payouts`);
  }
  return converted;
}

module.exports = {
  OWED,
  autoPayoutsOn,
  createJobPayout,
  dispatchPayout,
  sendPaystackPayout,
  markPaid,
  markFailed,
  retryPayout,
  sendWaitingPayouts,
  sendDuePayouts,
  earningsSummary,
  convertLeftoverBalances,
  hasBankDetails,
};
