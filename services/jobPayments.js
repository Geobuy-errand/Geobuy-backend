// ============================================================
// Job payments — money movement for errands and service bookings
//
// Geobuy sells the errand / service to the customer:
//   1. Customer pays Geobuy upfront (Stripe Checkout in the UK, Paystack in
//      Nigeria) -> markPaymentSucceeded(). Errands become visible to runners.
//   2. Runner / provider does the job and marks it done.
//   3. Customer confirms (or an admin does, or it is confirmed automatically
//      after the auto-complete time in Admin → Settings)
//      -> payRunnerForErrand() / payProviderForService() creates a payout of the
//         worker's share (price minus Geobuy's commission) and sends it to their
//         bank account (services/payouts.js). Nothing is kept in an in-app balance.
//   4. Cancelled before the job happens -> the customer is refunded to the card
//      or account they paid with.
//
// Every function here is idempotent: calling it twice never pays twice.
// ============================================================

const Payment = require('../models/Payment.model');
const Errand = require('../models/Errand.model');
const ServiceRequest = require('../models/ServiceRequest.model');
const Transaction = require('../models/Transaction.model');
const User = require('../models/User.model');
const createNotification = require('../utils/create-notification');
const { formatMoney, round2 } = require('../utils/money');
const { getCountry, normalizeCountry } = require('../config/countries');
const gateways = require('./payments');
const { createJobPayout } = require('./payouts');

/**
 * Record a successful gateway payment (called by verify endpoints AND webhooks).
 * Returns { payment, alreadyProcessed }.
 */
async function markPaymentSucceeded(payment, { amount, currency, gatewayReference, paymentIntentId } = {}) {
  // Guard against amount tampering: the gateway must report what we asked for.
  if (amount !== undefined && round2(amount) + 0.01 < round2(payment.amount)) {
    throw new Error(`Paid amount ${amount} is less than expected ${payment.amount}`);
  }
  if (currency && String(currency).toUpperCase() !== String(payment.currency).toUpperCase()) {
    throw new Error(`Paid currency ${currency} does not match ${payment.currency}`);
  }

  // 'failed' / 'cancelled' are included: the gateway is the source of truth,
  // and a customer may finish paying on an older checkout page.
  const updated = await Payment.findOneAndUpdate(
    { _id: payment._id, status: { $in: ['pending', 'processing', 'failed', 'cancelled'] } },
    {
      $set: {
        status: 'succeeded',
        paymentDate: new Date(),
        ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId, paymentIntentId } : {}),
        ...(gatewayReference ? { 'metadata.gatewayReference': gatewayReference } : {}),
      },
    },
    { new: true }
  );

  if (!updated) {
    return { payment: await Payment.findById(payment._id), alreadyProcessed: true };
  }

  if (updated.type === 'errand' && updated.errandId) {
    // Only the first successful payment counts. A second one (e.g. paid in
    // two browser tabs) is flagged for refund instead of double-charging.
    const errand = await Errand.findOneAndUpdate(
      { _id: updated.errandId, paymentStatus: { $in: ['pending', null] } },
      { $set: { paymentStatus: 'paid', paymentId: updated._id, paidAt: new Date() } },
      { new: true }
    );
    if (!errand) {
      updated.status = 'refund_pending';
      updated.refundReason = 'Duplicate payment for an errand that was already paid';
      updated.disbursementStatus = 'not_applicable';
      await updated.save();
      const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
      for (const a of admins) {
        await createNotification(a._id, 'refund_required', 'Duplicate payment', 'A customer paid twice for the same errand. Please refund one payment.', {
          errandId: updated.errandId,
          paymentId: updated._id,
        });
      }
      return { payment: updated, alreadyProcessed: false, duplicate: true };
    }

    await Transaction.create({
      userId: updated.customerId,
      type: 'payment',
      amount: -updated.amount,
      currency: updated.currency,
      status: 'completed',
      description: `Payment for errand #${errand?.errandId || ''}`,
      reference: updated.reference,
      completedAt: new Date(),
      metadata: { paymentId: updated._id, errandId: updated.errandId },
    });

    await createNotification(
      updated.customerId,
      'payment_received',
      'Payment received',
      `Your payment of ${formatMoney(updated.amount, updated.currency)} for errand #${errand?.errandId || ''} was successful. We're finding a runner near you.`,
      { errandId: updated.errandId, paymentId: updated._id }
    );
  }

  if (updated.type === 'service' && updated.serviceRequestId) {
    const sr = await ServiceRequest.findOneAndUpdate(
      { _id: updated.serviceRequestId, paymentStatus: 'pending' },
      { $set: { paymentStatus: 'paid', paymentId: updated._id, paidAt: new Date() } },
      { new: true }
    );
    if (!sr) {
      updated.status = 'refund_pending';
      updated.refundReason = 'Duplicate payment for a service booking that was already paid';
      updated.disbursementStatus = 'not_applicable';
      await updated.save();
      await notifyAdmins('refund_required', 'Duplicate payment', 'A customer paid twice for the same service booking. Please refund one payment.', {
        serviceRequestId: updated.serviceRequestId,
        paymentId: updated._id,
      });
      return { payment: updated, alreadyProcessed: false, duplicate: true };
    }

    await Transaction.create({
      userId: updated.customerId,
      type: 'payment',
      amount: -updated.amount,
      currency: updated.currency,
      status: 'completed',
      description: `Payment for ${sr.serviceType} #${sr.requestId || ''}`.trim(),
      reference: updated.reference,
      completedAt: new Date(),
      metadata: { paymentId: updated._id, serviceRequestId: sr._id },
    });

    const formatted = formatMoney(updated.amount, updated.currency);
    await createNotification(
      updated.customerId,
      'payment_received',
      'Payment received',
      `Your payment of ${formatted} for ${sr.serviceType} was successful. We pay your provider once you confirm the job is done.`,
      { serviceRequestId: sr._id, paymentId: updated._id }
    );
    if (sr.selectedProviderId) {
      await createNotification(
        sr.selectedProviderId,
        'service_paid',
        'Customer has paid',
        `The customer has paid ${formatted} for ${sr.serviceType}. You can start the job. We pay you straight to your bank as soon as the customer confirms it's done.`,
        { serviceRequestId: sr._id, paymentId: updated._id }
      );
    }
  }

  return { payment: updated, alreadyProcessed: false };
}

async function notifyAdmins(type, title, message, data) {
  const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
  for (const a of admins) await createNotification(a._id, type, title, message, data);
}

/** Refund a payment through the gateway it was made with. */
async function refundViaGateway(payment, refundAmount) {
  const gateway = gateways.gatewayByName(payment.gateway) || gateways.gatewayForCurrency(payment.currency);
  if (gateway.name === 'paystack') {
    return gateway.refund(payment.reference, refundAmount, payment.currency);
  }
  let intentId = payment.stripePaymentIntentId || payment.paymentIntentId;
  if (!intentId && payment.reference) {
    const v = await gateway.verify(payment.reference);
    intentId = v.paymentIntentId;
  }
  if (!intentId) throw new Error('No Stripe payment intent on record');
  return gateway.refund(intentId, refundAmount, payment.currency);
}

/**
 * Pay the runner for a completed errand: creates their payout and sends it
 * to their bank. Safe to call repeatedly.
 */
async function payRunnerForErrand(errandOrId, { io, confirmedBy = 'system' } = {}) {
  const errand = errandOrId?._id ? errandOrId : await Errand.findById(errandOrId);
  if (!errand) throw new Error('Errand not found');
  if (!errand.providerId) throw new Error('Errand has no runner assigned');

  const providerId = errand.providerId?._id || errand.providerId;
  const customerId = errand.customerId?._id || errand.customerId;

  // Atomically claim the payment so two calls can't both pay.
  const payment = await Payment.findOneAndUpdate(
    {
      errandId: errand._id,
      status: { $in: ['succeeded', 'completed', 'paid'] },
      disbursementStatus: { $in: ['pending', 'failed'] },
    },
    { $set: { disbursementStatus: 'processing' } },
    { new: true }
  );

  if (!payment) {
    const existing = await Payment.findOne({ errandId: errand._id }).sort({ createdAt: -1 });
    if (existing?.disbursementStatus === 'completed') return { paid: false, reason: 'already_paid', payment: existing };
    return { paid: false, reason: 'no_paid_payment', payment: existing };
  }

  try {
    const amount = round2(payment.providerAmount || errand.providerAmount || 0);
    const country = normalizeCountry(errand.country || payment.country);
    const { payout, sent } = await createJobPayout({
      userId: providerId,
      amount,
      currency: payment.currency,
      country,
      description: `Earnings for errand #${errand.errandId}`,
      errandId: errand._id,
      paymentId: payment._id,
      io,
    });

    payment.providerId = providerId;
    payment.disbursementStatus = 'completed';
    payment.disbursementDate = new Date();
    payment.disbursementReference = payout?.reference;
    payment.releasedAt = new Date();
    payment.metadata = { ...(payment.metadata || {}), payoutId: payout?._id, confirmedBy };
    await payment.save();

    await Errand.updateOne({ _id: errand._id }, { $set: { paymentStatus: 'released' } });

    await createNotification(
      customerId,
      'errand_completed',
      'Errand completed',
      `Errand #${errand.errandId} is complete and your runner has been paid. Thank you for using Geobuy!`,
      { errandId: errand._id, paymentId: payment._id }
    );

    if (io) {
      io.to(`user_${providerId}`).emit('job-paid', { errandId: errand._id, amount, currency: payment.currency, payoutStatus: payout?.status });
      io.to('admin_room').emit('job-paid', { errandId: errand._id, providerId, amount, currency: payment.currency });
    }

    return { paid: true, amount, payment, payout, sent };
  } catch (err) {
    await Payment.updateOne({ _id: payment._id }, { $set: { disbursementStatus: 'failed' } });
    throw err;
  }
}

/**
 * Refund a paid errand that will not be fulfilled (cancelled before collection).
 * Tries the gateway refund; if it fails the payment is flagged for an admin.
 */
async function refundErrandPayment(errand, { reason = 'Errand cancelled', amount } = {}) {
  const payment = await Payment.findOne({
    errandId: errand._id,
    status: { $in: ['succeeded', 'completed', 'paid'] },
    disbursementStatus: { $ne: 'completed' },
  });
  if (!payment) return { refunded: false, reason: 'no_refundable_payment' };

  const refundAmount = round2(amount || payment.amount);
  try {
    const gateway = gateways.gatewayByName(payment.gateway) || gateways.gatewayForCurrency(payment.currency);
    if (gateway.name === 'paystack') {
      await gateway.refund(payment.reference, refundAmount, payment.currency);
    } else {
      let intentId = payment.stripePaymentIntentId || payment.paymentIntentId;
      if (!intentId && payment.reference) {
        const v = await gateway.verify(payment.reference);
        intentId = v.paymentIntentId;
      }
      if (!intentId) throw new Error('No Stripe payment intent on record');
      await gateway.refund(intentId, refundAmount, payment.currency);
    }

    payment.status = 'refunded';
    payment.disbursementStatus = 'not_applicable';
    payment.refundedAt = new Date();
    payment.refundAmount = refundAmount;
    payment.refundReason = reason;
    await payment.save();
    await Errand.updateOne({ _id: errand._id }, { $set: { paymentStatus: 'refunded' } });

    await Transaction.create({
      userId: payment.customerId,
      type: 'refund',
      amount: refundAmount,
      currency: payment.currency,
      status: 'completed',
      description: `Refund for errand #${errand.errandId}`,
      reference: `refund-${payment._id}`,
      completedAt: new Date(),
    });

    await createNotification(
      payment.customerId,
      'payment_refunded',
      'Refund issued',
      `${formatMoney(refundAmount, payment.currency)} is being refunded for errand #${errand.errandId}. It can take a few working days to reach your account.`,
      { errandId: errand._id, paymentId: payment._id }
    );
    return { refunded: true, amount: refundAmount };
  } catch (err) {
    console.error('Refund failed, flagged for admin:', err.message);
    payment.status = 'refund_pending';
    payment.refundReason = `${reason} (automatic refund failed: ${err.message})`;
    await payment.save();
    await Errand.updateOne({ _id: errand._id }, { $set: { paymentStatus: 'refund_pending' } });
    const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
    for (const a of admins) {
      await createNotification(a._id, 'refund_required', 'Manual refund needed', `Automatic refund failed for errand #${errand.errandId}.`, {
        errandId: errand._id,
        paymentId: payment._id,
      });
    }
    return { refunded: false, reason: 'refund_failed', error: err.message };
  }
}

// ============================================================
// Provider (service) bookings
// ============================================================

/**
 * Pay the provider for a completed, paid service booking (price minus
 * Geobuy's commission), straight to their bank. Safe to call repeatedly.
 */
async function payProviderForService(srOrId, { io, confirmedBy = 'system' } = {}) {
  const sr = srOrId?._id ? srOrId : await ServiceRequest.findById(srOrId);
  if (!sr) throw new Error('Service request not found');
  const providerId = sr.selectedProviderId?._id || sr.selectedProviderId;
  if (!providerId) throw new Error('No provider selected');

  const payment = await Payment.findOneAndUpdate(
    {
      serviceRequestId: sr._id,
      type: 'service',
      status: { $in: ['succeeded', 'completed', 'paid'] },
      disbursementStatus: { $in: ['pending', 'failed'] },
    },
    { $set: { disbursementStatus: 'processing' } },
    { new: true }
  );

  if (!payment) {
    const existing = await Payment.findOne({ serviceRequestId: sr._id, type: 'service' }).sort({ createdAt: -1 });
    if (existing?.disbursementStatus === 'completed') return { paid: false, reason: 'already_paid', payment: existing };
    return { paid: false, reason: 'no_paid_payment', payment: existing };
  }

  try {
    const amount = round2(payment.providerAmount ?? sr.providerAmount ?? 0);
    const country = normalizeCountry(sr.country || payment.country);
    const { payout, sent } = await createJobPayout({
      userId: providerId,
      amount,
      currency: payment.currency,
      country,
      description: `Earnings for ${sr.serviceType}${sr.requestId ? ` #${sr.requestId}` : ''}`,
      serviceRequestId: sr._id,
      paymentId: payment._id,
      io,
    });

    payment.providerId = providerId;
    payment.disbursementStatus = 'completed';
    payment.disbursementDate = new Date();
    payment.disbursementReference = payout?.reference;
    payment.releasedAt = new Date();
    payment.metadata = { ...(payment.metadata || {}), payoutId: payout?._id, confirmedBy };
    await payment.save();

    await ServiceRequest.updateOne({ _id: sr._id }, { $set: { paymentStatus: 'released', releasedAt: new Date() } });

    if (io) {
      io.to(`user_${providerId}`).emit('job-paid', { serviceRequestId: sr._id, amount, currency: payment.currency, payoutStatus: payout?.status });
      io.to('admin_room').emit('job-paid', { serviceRequestId: sr._id, providerId, amount, currency: payment.currency });
    }
    return { paid: true, amount, payment, payout, sent };
  } catch (err) {
    await Payment.updateOne({ _id: payment._id }, { $set: { disbursementStatus: 'failed' } });
    throw err;
  }
}

/** Refund a paid service booking that won't go ahead. Flags admin if the gateway refund fails. */
async function refundServicePayment(sr, { reason = 'Service booking cancelled', amount } = {}) {
  const payment = await Payment.findOne({
    serviceRequestId: sr._id,
    type: 'service',
    status: { $in: ['succeeded', 'completed', 'paid'] },
    disbursementStatus: { $ne: 'completed' },
  });
  if (!payment) return { refunded: false, reason: 'no_refundable_payment' };

  const refundAmount = round2(amount || payment.amount);
  try {
    await refundViaGateway(payment, refundAmount);
    payment.status = 'refunded';
    payment.disbursementStatus = 'not_applicable';
    payment.refundedAt = new Date();
    payment.refundAmount = refundAmount;
    payment.refundReason = reason;
    await payment.save();
    await ServiceRequest.updateOne({ _id: sr._id }, { $set: { paymentStatus: 'refunded' } });
    await Transaction.create({
      userId: payment.customerId,
      type: 'refund',
      amount: refundAmount,
      currency: payment.currency,
      status: 'completed',
      description: `Refund for ${sr.serviceType}`,
      reference: `refund-${payment._id}`,
      completedAt: new Date(),
    });
    await createNotification(
      payment.customerId,
      'payment_refunded',
      'Refund issued',
      `${formatMoney(refundAmount, payment.currency)} is being refunded for ${sr.serviceType}. It can take a few working days to reach your account.`,
      { serviceRequestId: sr._id, paymentId: payment._id }
    );
    return { refunded: true, amount: refundAmount };
  } catch (err) {
    console.error('Service refund failed, flagged for admin:', err.message);
    payment.status = 'refund_pending';
    payment.refundReason = `${reason} (automatic refund failed: ${err.message})`;
    await payment.save();
    await ServiceRequest.updateOne({ _id: sr._id }, { $set: { paymentStatus: 'refund_pending' } });
    await notifyAdmins('refund_required', 'Manual refund needed', `Automatic refund failed for service booking #${sr.requestId || sr._id}.`, {
      serviceRequestId: sr._id,
      paymentId: payment._id,
    });
    return { refunded: false, reason: 'refund_failed', error: err.message };
  }
}

module.exports = {
  markPaymentSucceeded,
  payRunnerForErrand,
  refundErrandPayment,
  payProviderForService,
  refundServicePayment,
};
