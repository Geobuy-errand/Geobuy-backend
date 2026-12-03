// ============================================================
// Messages between a customer and the runner / provider doing their job.
//
// A conversation belongs to one errand OR one service request (or an old
// Booking). The other person is always worked out here on the server from
// that job — the app never has to send it — and messaging only opens once
// a runner/provider has accepted the job. (Before, a chat was created with an
// empty second participant and failed with "participants.userId is required",
// and service requests weren't recognised at all.)
// ============================================================
const Message = require('../models/Message.model');
const Booking = require('../models/Booking.model');
const Errand = require('../models/Errand.model');
const ServiceRequest = require('../models/ServiceRequest.model');
const Chat = require('../models/Chat.model');
const createNotification = require('../utils/create-notification');

const idOf = (v) => (v ? String(v._id || v) : null);

/**
 * Load the job a conversation is about.
 * Returns { kind, doc, customerId, workerId, title } or null.
 */
async function loadThread(id) {
  if (!id || !/^[a-f\d]{24}$/i.test(String(id))) return null;
  const errand = await Errand.findById(id).select('customerId providerId errandId serviceType taskDetails status');
  if (errand) {
    return {
      kind: 'errand',
      doc: errand,
      customerId: idOf(errand.customerId),
      workerId: idOf(errand.providerId),
      title: errand.taskDetails ? String(errand.taskDetails).slice(0, 40) : `Errand #${errand.errandId}`,
      status: errand.status,
    };
  }
  const sr = await ServiceRequest.findById(id).select('customerId selectedProviderId requestId serviceType status');
  if (sr) {
    return {
      kind: 'service',
      doc: sr,
      customerId: idOf(sr.customerId),
      workerId: idOf(sr.selectedProviderId),
      title: sr.serviceType || `Request #${sr.requestId}`,
      status: sr.status,
    };
  }
  const booking = await Booking.findById(id).select('customerId providerId bookingId serviceType status');
  if (booking) {
    return {
      kind: 'booking',
      doc: booking,
      customerId: idOf(booking.customerId),
      workerId: idOf(booking.providerId),
      title: booking.serviceType || `Booking #${booking.bookingId}`,
      status: booking.status,
    };
  }
  return null;
}

const workerWord = (t) => (t.kind === 'errand' ? 'runner' : 'provider');

/** Find (or create) the Chat record for a job — always with both people. */
async function chatFor(thread) {
  const key = thread.kind === 'errand' ? { errandId: thread.doc._id } : { bookingId: thread.doc._id };
  let chat = await Chat.findOne({ ...key, isActive: true });
  if (!chat) {
    chat = await Chat.create({
      participants: [{ userId: thread.customerId }, { userId: thread.workerId }],
      ...key,
      isSupportChat: false,
    });
  }
  return chat;
}
exports.loadThread = loadThread;
exports.chatFor = chatFor;

// GET /messages/booking/:bookingId — messages for an errand / service request
exports.getMessages = async (req, res) => {
  try {
    const thread = await loadThread(req.params.bookingId);
    if (!thread) return res.status(404).json({ message: 'Conversation not found' });

    const me = String(req.user._id);
    if (req.user.role !== 'admin' && me !== thread.customerId && me !== thread.workerId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const messages = await Message.find({ bookingId: thread.doc._id })
      .populate('senderId', 'fullName role')
      .sort({ createdAt: 1 });

    await Message.updateMany({ bookingId: thread.doc._id, receiverId: req.user._id, isRead: false }, { isRead: true, readAt: new Date() });

    res.json(messages);
  } catch (error) {
    console.error('Get messages error:', error);
    res.status(500).json({ message: error.message });
  }
};

// POST /messages  { bookingId, content }
exports.sendMessage = async (req, res) => {
  try {
    const { bookingId } = req.body;
    const content = String(req.body.content || '').trim();
    if (!bookingId) return res.status(400).json({ message: 'Please choose a conversation' });
    if (!content) return res.status(400).json({ message: 'Message content is required' });

    const thread = await loadThread(bookingId);
    if (!thread) return res.status(404).json({ message: 'Conversation not found' });

    const me = String(req.user._id);
    if (me !== thread.customerId && me !== thread.workerId) {
      return res.status(403).json({ message: 'Access denied' });
    }
    if (!thread.workerId) {
      return res.status(400).json({
        message: `You can message your ${workerWord(thread)} as soon as one accepts this ${thread.kind === 'errand' ? 'errand' : 'job'}.`,
      });
    }

    const receiverId = me === thread.customerId ? thread.workerId : thread.customerId;
    const chat = await chatFor(thread);

    const message = await Message.create({
      chatId: chat._id,
      bookingId: thread.doc._id,
      ...(thread.kind === 'errand' ? { errandId: thread.doc._id } : {}),
      senderId: req.user._id,
      receiverId,
      content,
    });
    await message.populate('senderId', 'fullName role');
    await Chat.updateOne({ _id: chat._id }, { $set: { lastMessage: { content: content.slice(0, 200), senderId: req.user._id, sentAt: new Date() } } }).catch(() => {});

    await createNotification(receiverId, 'new_message', 'New message', `${req.user.fullName}: ${content.slice(0, 80)}`, {
      bookingId: thread.doc._id,
      kind: thread.kind,
      messageId: message._id,
      chatId: chat._id,
    });

    const io = req.app.get('io');
    if (io) {
      const payload = { message, bookingId: String(thread.doc._id), chatId: String(chat._id) };
      io.to(`booking_${thread.doc._id}`).emit('new-message', payload);
      io.to(`user_${receiverId}`).emit('new-message', payload);
      io.to(`user_${receiverId}`).emit('new-message-notification', {
        bookingId: String(thread.doc._id),
        message: content,
        sender: req.user.fullName,
        chatId: String(chat._id),
      });
    }

    res.status(201).json({ message: 'Message sent successfully', data: message });
  } catch (error) {
    console.error('Send message error:', error);
    res.status(500).json({ message: error.message });
  }
};

// GET /messages/threads — everyone this user can message, newest first
exports.getThreads = async (req, res) => {
  try {
    const me = req.user._id;
    const role = req.user.role;
    const done = ['cancelled'];
    let errands = [];
    let services = [];
    if (role === 'customer') {
      errands = await Errand.find({ customerId: me, status: { $nin: done } })
        .populate('providerId', 'fullName')
        .select('errandId taskDetails serviceType status providerId updatedAt')
        .sort({ updatedAt: -1 })
        .limit(100);
      services = await ServiceRequest.find({ customerId: me, status: { $nin: [...done, 'expired'] } })
        .populate('selectedProviderId', 'fullName')
        .select('requestId serviceType status selectedProviderId updatedAt')
        .sort({ updatedAt: -1 })
        .limit(100);
    } else if (role === 'errand_runner') {
      errands = await Errand.find({ providerId: me, status: { $nin: done } })
        .populate('customerId', 'fullName')
        .select('errandId taskDetails serviceType status customerId updatedAt')
        .sort({ updatedAt: -1 })
        .limit(100);
    } else if (role === 'provider') {
      services = await ServiceRequest.find({ selectedProviderId: me, status: { $nin: [...done, 'expired'] } })
        .populate('customerId', 'fullName')
        .select('requestId serviceType status customerId updatedAt')
        .sort({ updatedAt: -1 })
        .limit(100);
    }

    const ids = [...errands, ...services].map((d) => d._id);
    const lastByThread = new Map();
    const unreadByThread = new Map();
    if (ids.length) {
      const recent = await Message.find({ bookingId: { $in: ids } }).sort({ createdAt: -1 }).limit(1000).select('bookingId content createdAt senderId receiverId isRead').lean();
      for (const m of recent) {
        const k = String(m.bookingId);
        if (!lastByThread.has(k)) lastByThread.set(k, m);
        if (String(m.receiverId) === String(me) && !m.isRead) unreadByThread.set(k, (unreadByThread.get(k) || 0) + 1);
      }
    }

    const toThread = (doc, kind) => {
      const other = role === 'customer' ? (kind === 'errand' ? doc.providerId : doc.selectedProviderId) : doc.customerId;
      const last = lastByThread.get(String(doc._id));
      const t = kind === 'errand'
        ? (doc.taskDetails ? String(doc.taskDetails).slice(0, 40) : doc.serviceType || 'Errand')
        : doc.serviceType || 'Service';
      return {
        id: String(doc._id),
        kind,
        title: t,
        ref: kind === 'errand' ? doc.errandId : doc.requestId,
        status: doc.status,
        otherName: other?.fullName || null,
        canMessage: !!other,
        waitingFor: other ? null : kind === 'errand' ? 'runner' : 'provider',
        lastMessage: last ? { content: last.content, at: last.createdAt, mine: String(last.senderId) === String(me) } : null,
        unread: unreadByThread.get(String(doc._id)) || 0,
        updatedAt: last?.createdAt || doc.updatedAt,
      };
    };

    const threads = [...errands.map((d) => toThread(d, 'errand')), ...services.map((d) => toThread(d, 'service'))]
      // Customers see jobs still waiting for someone too (greyed out); workers only real conversations
      .sort((a, b) => Number(b.canMessage) - Number(a.canMessage) || new Date(b.updatedAt) - new Date(a.updatedAt));
    res.json(threads);
  } catch (error) {
    console.error('Get threads error:', error);
    res.status(500).json({ message: error.message });
  }
};

// PUT /messages/:id/read
exports.markMessageRead = async (req, res) => {
  try {
    const message = await Message.findById(req.params.id);
    if (!message) return res.status(404).json({ message: 'Message not found' });
    if (message.receiverId.toString() !== req.user._id.toString()) return res.status(403).json({ message: 'Access denied' });
    message.isRead = true;
    message.readAt = new Date();
    await message.save();
    res.json({ message: 'Message marked as read' });
  } catch (error) {
    console.error('Mark message read error:', error);
    res.status(500).json({ message: error.message });
  }
};

// GET /messages/unread/count
exports.getUnreadCount = async (req, res) => {
  try {
    const count = await Message.countDocuments({ receiverId: req.user._id, isRead: false });
    res.json({ count });
  } catch (error) {
    console.error('Get unread count error:', error);
    res.status(500).json({ message: error.message });
  }
};
