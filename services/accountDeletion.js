/**
 * Deleting an account and everything that belongs to it.
 *
 * - Deleted: the account, profiles, notifications, ID checks, connections,
 *   posts, subscriptions, reviews written by or about them, their chats and
 *   messages, errands/service requests they created as a customer (and the
 *   quotes/messages on them), and quotes they sent as a provider.
 * - Other people's records (an errand they ran for someone else, a job they did
 *   for a customer) are kept for that person, with the deleted user unlinked.
 * - Money records (payments, transactions, payouts, commissions) are kept for the
 *   accounts but stripped of who they belong to and of bank details — tax law
 *   requires the business to keep them.
 *
 * Deletion is refused while someone else is relying on them (a job in progress,
 * a paid booking not yet done) or while Geobuy still owes them a payout.
 */
const mongoose = require('mongoose');
const User = require('../models/User.model');
const ProviderProfile = require('../models/ProviderProfile.model');
const ErrandRunnerProfile = require('../models/ErrandRunnerProfile.model');
const Errand = require('../models/Errand.model');
const ServiceRequest = require('../models/ServiceRequest.model');
const Quote = require('../models/Quote.model');
const Booking = require('../models/Booking.model');
const Chat = require('../models/Chat.model');
const Message = require('../models/Message.model');
const Notification = require('../models/Notification.model');
const Review = require('../models/Review.model');
const Wallet = require('../models/Wallet.model');
const Withdrawal = require('../models/Withdrawal.model');
const Transaction = require('../models/Transaction.model');
const Payment = require('../models/Payment.model');
const Commission = require('../models/Commission.model');
const Connection = require('../models/Connection.model');
const ConnectPost = require('../models/ConnectPost.model');
const Subscription = require('../models/Subscription.model');
const Verification = require('../models/Verification.model');
const IdentityCheck = require('../models/IdentityCheck.model');
const { formatMoney } = require('../utils/money');

const ERRAND_DONE = ['completed', 'cancelled'];
const SERVICE_ACTIVE = ['provider_selected', 'in_progress', 'awaiting_confirmation'];
const SERVICE_DONE = ['completed', 'cancelled', 'expired'];
const PAID_NOT_DONE = ['paid', 'refund_pending'];

/** Reasons the account can't be deleted yet (empty = OK to delete). */
async function deletionBlockers(userId) {
  const id = new mongoose.Types.ObjectId(String(userId));
  const blockers = [];

  const custErrands = await Errand.find({
    customerId: id,
    status: { $nin: ERRAND_DONE },
    $or: [{ paymentStatus: { $in: PAID_NOT_DONE } }, { providerId: { $ne: null } }],
  }).select('_id status taskDetails').lean();
  for (const e of custErrands) {
    blockers.push({
      kind: 'errand', id: e._id,
      message: e.status === 'pending'
        ? 'You have a paid errand waiting for a runner. Cancel it first so we can refund you.'
        : 'You have an errand in progress. Wait until it’s completed (or cancel it) first.',
    });
  }

  const runErrands = await Errand.find({ providerId: id, status: { $in: ['accepted', 'en_route', 'collected', 'delivered'] } })
    .select('_id status').lean();
  for (const e of runErrands) {
    blockers.push({ kind: 'errand', id: e._id, message: 'You’re running an errand for a customer. Finish it first.' });
  }

  const custServices = await ServiceRequest.find({
    customerId: id,
    $or: [
      { status: { $in: SERVICE_ACTIVE } },
      { paymentStatus: { $in: PAID_NOT_DONE }, status: { $nin: SERVICE_DONE } },
    ],
  }).select('_id').lean();
  for (const s of custServices) {
    blockers.push({ kind: 'service', id: s._id, message: 'You have a booked service that isn’t finished. Complete or cancel it first.' });
  }

  const provServices = await ServiceRequest.find({ selectedProviderId: id, status: { $in: SERVICE_ACTIVE } }).select('_id').lean();
  for (const s of provServices) {
    blockers.push({ kind: 'service', id: s._id, message: 'A customer has booked you for a job. Finish it first.' });
  }

  const owed = await Withdrawal.find({ userId: id, status: { $in: ['pending', 'needs_bank_details', 'processing', 'failed'] } })
    .select('amount currency status')
    .lean();
  if (owed.length) {
    const total = owed.reduce((sum, p) => sum + (p.amount || 0), 0);
    const waitingForBank = owed.some((p) => ['needs_bank_details', 'failed'].includes(p.status));
    blockers.push({
      kind: 'payout',
      message: waitingForBank
        ? `We still owe you ${formatMoney(total, owed[0].currency || 'GBP')}. Check your bank details in Earnings so we can pay you first.`
        : `We’re still paying you ${formatMoney(total, owed[0].currency || 'GBP')}. Wait until it reaches your bank.`,
    });
  }

  return blockers;
}

async function recalcRatings(userIds) {
  for (const uid of userIds) {
    const reviews = await Review.find({ revieweeId: uid }).select('rating').lean();
    const total = reviews.length;
    const avg = total ? reviews.reduce((s, r) => s + (Number(r.rating) || 0), 0) / total : 0;
    await User.updateOne({ _id: uid }, { $set: { averageRating: Math.round(avg * 10) / 10, totalReviews: total } });
  }
}

/** Remove the user and everything that belongs to them. Returns counts. */
async function deleteUserAndData(userId) {
  const id = new mongoose.Types.ObjectId(String(userId));
  const counts = {};
  const tally = (k, r) => { counts[k] = (counts[k] || 0) + (r?.deletedCount ?? r?.modifiedCount ?? 0); };

  // --- Things they created as a customer (and what hangs off them) ---
  const myErrandIds = (await Errand.find({ customerId: id }).select('_id').lean()).map((e) => e._id);
  const myRequestIds = (await ServiceRequest.find({ customerId: id }).select('_id').lean()).map((r) => r._id);
  const myBookingIds = (await Booking.find({ customerId: id }).select('_id').lean()).map((b) => b._id);
  const threadIds = [...myErrandIds, ...myRequestIds, ...myBookingIds];

  tally('messages', await Message.deleteMany({ $or: [{ senderId: id }, { receiverId: id }, { bookingId: { $in: threadIds } }] }));
  tally('chats', await Chat.deleteMany({
    $or: [{ 'participants.userId': id }, { supportAgentId: id }, { errandId: { $in: threadIds } }, { bookingId: { $in: threadIds } }],
  }));
  tally('quotes', await Quote.deleteMany({ $or: [{ providerId: id }, { serviceRequestId: { $in: myRequestIds } }] }));
  tally('errands', await Errand.deleteMany({ _id: { $in: myErrandIds } }));
  tally('serviceRequests', await ServiceRequest.deleteMany({ _id: { $in: myRequestIds } }));
  tally('bookings', await Booking.deleteMany({ _id: { $in: myBookingIds } }));

  // --- Other people's records: keep them, unlink this user ---
  tally('errandsUnlinked', await Errand.updateMany({ providerId: id }, { $unset: { providerId: '' } }));
  await Errand.updateMany({ 'acceptedOffer.providerId': id }, { $unset: { acceptedOffer: '' } });
  await Errand.updateMany({ 'currentOffer.providerId': id }, { $unset: { currentOffer: '' } });
  await Errand.updateMany({ 'matchedProviders.providerId': id }, { $pull: { matchedProviders: { providerId: id } } });
  await Errand.updateMany({ 'offers.providerId': id }, { $pull: { offers: { providerId: id } } });
  tally('servicesUnlinked', await ServiceRequest.updateMany({ selectedProviderId: id }, { $unset: { selectedProviderId: '' } }));
  await ServiceRequest.updateMany({ 'invitedProviders.providerId': id }, { $pull: { invitedProviders: { providerId: id } } });
  await ServiceRequest.updateMany({ 'matchedProviders.providerId': id }, { $pull: { matchedProviders: { providerId: id } } });
  await ServiceRequest.updateMany({ selectedProviders: id }, { $pull: { selectedProviders: id } });
  await Booking.updateMany({ providerId: id }, { $unset: { providerId: '' } });

  // --- Reviews by or about them (and fix the ratings of people they reviewed) ---
  const reviewed = await Review.distinct('revieweeId', { reviewerId: id });
  tally('reviews', await Review.deleteMany({ $or: [{ reviewerId: id }, { revieweeId: id }] }));
  await recalcRatings(reviewed.filter((r) => r && String(r) !== String(id)));

  // --- Everything else that is theirs ---
  tally('notifications', await Notification.deleteMany({ userId: id }));
  tally('connections', await Connection.deleteMany({ userId: id }));
  tally('posts', await ConnectPost.deleteMany({ createdBy: id }));
  tally('subscriptions', await Subscription.deleteMany({ userId: id }));
  tally('verifications', await Verification.deleteMany({ userId: id }));
  tally('identityChecks', await IdentityCheck.deleteMany({ userId: id }));
  tally('providerProfile', await ProviderProfile.deleteMany({ userId: id }));
  tally('runnerProfile', await ErrandRunnerProfile.deleteMany({ userId: id }));
  tally('oldBalance', await Wallet.deleteMany({ userId: id })); // leftover records from the old in-app balance

  // --- Money records: kept for the accounts, but no longer linked to them ---
  await Withdrawal.updateMany({ userId: id }, { $unset: { userId: '', bankDetails: '' }, $set: { accountDeleted: true } }, { strict: false });
  await Transaction.updateMany({ userId: id }, { $unset: { userId: '' }, $set: { accountDeleted: true } }, { strict: false });
  await Payment.updateMany({ customerId: id }, { $unset: { customerId: '' } });
  await Payment.updateMany({ providerId: id }, { $unset: { providerId: '' } });
  await Commission.updateMany({ providerId: id }, { $unset: { providerId: '' } });

  tally('user', await User.deleteOne({ _id: id }));
  return counts;
}

module.exports = { deletionBlockers, deleteUserAndData };
