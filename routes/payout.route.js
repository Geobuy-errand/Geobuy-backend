const express = require('express');
const router = express.Router();
const { authMiddleware, requireRole } = require('../middleware/auth.middleware');
const PayoutController = require('../controllers/payout.controller');

// Runner / provider earnings
router.get('/summary', authMiddleware, requireRole('provider', 'errand_runner'), PayoutController.getEarnings);
router.get('/', authMiddleware, requireRole('provider', 'errand_runner'), PayoutController.getMyPayouts);
router.post('/:id/retry', authMiddleware, requireRole('provider', 'errand_runner'), PayoutController.retryMyPayout);

// Bank accounts (Nigeria: verified with Paystack)
// Public: the bank list is needed on the sign-up form (no sensitive data)
router.get('/banks', PayoutController.getBanks);
router.post('/bank-account/resolve', authMiddleware, PayoutController.resolveBankAccount);
router.put('/bank-account', authMiddleware, requireRole('provider', 'errand_runner'), PayoutController.saveBankAccount);

// Admin
router.get('/admin/all', authMiddleware, requireRole('admin'), PayoutController.getAllPayouts);
router.put('/:id/process', authMiddleware, requireRole('admin'), PayoutController.processPayout);

// Older app versions (before automatic payouts) — same data, old addresses
router.legacy = express.Router();
router.legacy.get('/', authMiddleware, PayoutController.getEarnings);
router.legacy.get('/banks', PayoutController.getBanks);
router.legacy.post('/bank-account/resolve', authMiddleware, PayoutController.resolveBankAccount);
router.legacy.put('/bank-account', authMiddleware, requireRole('provider', 'errand_runner'), PayoutController.saveBankAccount);
router.legacy.post('/withdraw', authMiddleware, PayoutController.withdrawalsRetired);
router.legacy.get('/withdrawals', authMiddleware, PayoutController.getMyPayouts);

module.exports = router;
