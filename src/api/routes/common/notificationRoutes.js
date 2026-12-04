// src/api/routes/common/notificationRoutes.js
const express = require('express');
const notificationController = require('../../controllers/common/notificationController');
const adminAuth = require('../../middlewares/admin/adminAuth');
const rateLimit = require('express-rate-limit');
const media = require('../../services/push/notificationMedia');
const catchAsync = require('../../../utils/catchAsync');

const router = express.Router();
// Public immutable images contain no user data or VIP picks. Uploads require
// admin authentication; generated filenames cannot address arbitrary files.
router.get('/media/:filename', (req, res) => {
  if (!media.mediaFilename(req.params.filename)) return res.sendStatus(404);
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  return res.sendFile(req.params.filename, { root: media.directory(), dotfiles: 'deny', maxAge: '365d', immutable: true }, error => {
    if (error && !res.headersSent) res.sendStatus(error.statusCode === 404 ? 404 : 500);
  });
});
router.use(adminAuth.protect);
router.post('/media', rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false }), catchAsync(async (req, res) => {
  const result = await media.saveMedia(req.body?.dataUrl);
  res.status(201).json({ success: true, data: result });
}));

/**
 * @route POST /api/notifications/send
 * @desc Envoyer une notification à des playerIds spécifiques
 * @body { playerIds: string[], notification: { contents: object, headings?: object, data?: object, options?: object } }
 * @access Private (Admin/System)
 */
router.post('/send', notificationController.send);

/**
 * @route POST /api/notifications/broadcast
 * @desc Envoyer une notification à tous les utilisateurs
 * @body { notification: { contents: object, headings?: object, data?: object, options?: object } }
 * @access Private (Admin/System)
 */
router.post('/broadcast', notificationController.broadcast);

/**
 * @route POST /api/notifications/send-with-filters
 * @desc Envoyer une notification avec des filtres OneSignal
 * @body { filters: array, notification: { contents: object, headings?: object, data?: object, options?: object } }
 * @access Private (Admin/System)
 */
router.post('/send-with-filters', notificationController.sendWithFilters);

/**
 * @route POST /api/notifications/check-players
 * @desc Vérifier si des player IDs sont valides et actifs
 * @body { playerIds: string[] }
 * @access Private (Admin/System)
 */
router.post('/check-players', notificationController.checkPlayers);

/**
 * @route GET /api/notifications/active-players
 * @desc Récupérer la liste des utilisateurs actifs
 * @query { limit?: number, offset?: number }
 * @access Private (Admin/System)
 */
router.get('/active-players', notificationController.getActivePlayers);

module.exports = router;
