const express = require('express');
const authController = require('../../controllers/admin/authController');
const adminAuth = require('../../middlewares/admin/adminAuth');

const router = express.Router();

/**
 * Routes publiques (sans authentification)
 */
router.post('/login', authController.login);
router.post('/refresh', adminAuth.verifyRefreshToken, authController.refresh);

/**
 * Routes protégées (authentification requise)
 */
router.use(adminAuth.protect); // Toutes les routes suivantes nécessitent une authentification

// Only a signed-in admin may create another admin: a public route let anyone
// create an active admin account and receive its tokens.
router.post('/register', authController.register);

router.post('/logout', authController.logout);
router.post('/logout-all', authController.logoutAll);
router.get('/me', authController.getMe);
router.patch('/me', authController.updateMe);
router.patch('/change-password', authController.changePassword);

module.exports = router;