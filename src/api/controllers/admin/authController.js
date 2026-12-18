const Admin = require('../../models/admin/Admin');
const authService = require('../../services/common/authService');
const { AppError, ErrorCodes } = require('../../../utils/AppError');
const catchAsync = require('../../../utils/catchAsync');
const bcrypt = require('bcryptjs');

const validPassword = value => typeof value === 'string' && value.length > 0 && value.length <= 1024;
const validEmail = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 254;

// Legacy accounts have no stored version. Match that state explicitly so a
// concurrent revocation cannot be overwritten by a stale hydrated document.
function sessionFilter(admin, extra = {}) {
  const version = admin.authVersion || 0;
  return {
    _id: admin._id, isActive: true, ...extra,
    ...(version === 0 ? { $or: [{ authVersion: 0 }, { authVersion: { $exists: false } }] } : { authVersion: version })
  };
}

/**
 * Connexion admin
 */
exports.login = catchAsync(async (req, res, next) => {
  const { email, password } = req.body || {};
  
  // Validation des champs
  if (!validEmail(email) || !validPassword(password)) {
    return next(new AppError('Email et mot de passe requis', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
  // Trouver l'admin avec le mot de passe
  const admin = await Admin.findOne({ email: email.trim().toLowerCase() }).select('+password +refreshTokens');
  
  if (!admin || !(await admin.comparePassword(password))) {
    return next(new AppError('Email ou mot de passe incorrect', 401, ErrorCodes.AUTH_INVALID_CREDENTIALS));
  }
  
  // Vérifier si le compte est actif
  if (!admin.isActive) {
    return next(new AppError('Compte administrateur désactivé', 401, ErrorCodes.AUTH_ACCOUNT_DISABLED));
  }
  
  // Générer les tokens
  const tokens = authService.generateTokens(admin._id, 'admin', admin.authVersion || 0);
  
  // Sauvegarder le refresh token
  const saved = await Admin.findOneAndUpdate(sessionFilter(admin, { password: admin.password }), {
    $push: { refreshTokens: tokens.refreshToken }, $set: { lastLogin: new Date() }
  });
  if (!saved) return next(new AppError('Session expirée', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  
  // Réponse
  res.status(200).json(authService.formatAuthResponse(admin, tokens, 'Connexion admin réussie'));
});

/**
 * Inscription admin
 */
exports.register = catchAsync(async (req, res, next) => {
  const { email, password, firstName, lastName, phone } = req.body || {};
  
  // Validation des champs obligatoires
  if (!validEmail(email) || !validPassword(password) || password.length < 6) {
    return next(new AppError('Email et mot de passe requis', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
  // Vérifier si l'admin existe déjà
  const existingAdmin = await Admin.findOne({ email: email.trim().toLowerCase() });
  if (existingAdmin) {
    return next(new AppError('Un administrateur avec cet email existe déjà', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
  // Créer le nouvel admin
  const admin = await Admin.create({
    email: email.trim().toLowerCase(),
    password,
    firstName,
    lastName,
    phone,
    isActive: true, // ou false si vous voulez une validation manuelle
    role: 'admin' // Définir le rôle par défaut
  });
  
  // Générer les tokens
  const tokens = authService.generateTokens(admin._id, 'admin', admin.authVersion || 0);
  
  // Sauvegarder le refresh token
  const saved = await Admin.findOneAndUpdate(sessionFilter(admin), {
    $push: { refreshTokens: tokens.refreshToken }, $set: { lastLogin: new Date() }
  });
  if (!saved) return next(new AppError('Session expirée', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  
  // Réponse
  res.status(201).json(authService.formatAuthResponse(admin, tokens, 'Inscription admin réussie'));
});
/**
 * Déconnexion admin
 */
exports.logout = catchAsync(async (req, res, next) => {
  const { refreshToken } = req.body || {};
  
  if (typeof refreshToken === 'string' && refreshToken && req.admin) {
    // Supprimer le refresh token spécifique
    await Admin.updateOne({ _id: req.admin._id }, { $pull: { refreshTokens: refreshToken } });
  }
  
  res.status(200).json({
    success: true,
    message: 'Déconnexion réussie'
  });
});

/**
 * Déconnexion globale (tous les appareils)
 */
exports.logoutAll = catchAsync(async (req, res, next) => {
  // Supprimer tous les refresh tokens
  await Admin.updateOne({ _id: req.admin._id }, { $inc: { authVersion: 1 }, $set: { refreshTokens: [] } });
  
  res.status(200).json({
    success: true,
    message: 'Déconnexion de tous les appareils réussie'
  });
});

/**
 * Renouveler le token d'accès
 */
exports.refresh = catchAsync(async (req, res, next) => {
  // req.admin et req.refreshToken sont définis par le middleware verifyRefreshToken
  
  // Générer un nouveau token d'accès
  const tokens = authService.generateTokens(req.admin._id, 'admin', req.admin.authVersion || 0);
  
  // Remplacer l'ancien refresh token par le nouveau
  const saved = await Admin.findOneAndUpdate(sessionFilter(req.admin, { refreshTokens: req.refreshToken }), {
    $set: { 'refreshTokens.$': tokens.refreshToken }
  });
  if (!saved) return next(new AppError('Refresh token invalide', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  
  res.status(200).json({
    success: true,
    message: 'Token renouvelé avec succès',
    data: {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken
    }
  });
});

/**
 * Obtenir les informations de l'admin connecté
 */
exports.getMe = catchAsync(async (req, res, next) => {
  res.status(200).json({
    success: true,
    data: {
      admin: req.admin
    }
  });
});

/**
 * Modifier le profil de l'admin connecté
 */
exports.updateMe = catchAsync(async (req, res, next) => {
  const { firstName, lastName, phone } = req.body;
  
  // Mettre à jour uniquement les champs autorisés
  const updatedAdmin = await Admin.findByIdAndUpdate(
    req.admin._id,
    { firstName, lastName, phone },
    { new: true, runValidators: true }
  );
  
  res.status(200).json({
    success: true,
    message: 'Profil mis à jour avec succès',
    data: {
      admin: updatedAdmin
    }
  });
});

/**
 * Changer le mot de passe de l'admin connecté
 */
exports.changePassword = catchAsync(async (req, res, next) => {
  const { currentPassword, newPassword } = req.body || {};
  
  if (!validPassword(currentPassword) || !validPassword(newPassword) || newPassword.length < 6) {
    return next(new AppError('Mot de passe actuel et nouveau mot de passe requis', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
  // Récupérer l'admin avec le mot de passe
  const admin = await Admin.findById(req.admin._id).select('+password');
  if (!admin || !admin.isActive || (admin.authVersion || 0) !== (req.admin.authVersion || 0)) {
    return next(new AppError('Session expirée', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  }
  
  // Vérifier le mot de passe actuel
  if (!(await admin.comparePassword(currentPassword))) {
    return next(new AppError('Mot de passe actuel incorrect', 400, ErrorCodes.AUTH_INVALID_CREDENTIALS));
  }
  
  // Mettre à jour le mot de passe
  // Query updates bypass the schema's save hook, so hash explicitly, then
  // revoke and replace in one operation guarded by the observed credentials.
  const password = await bcrypt.hash(newPassword, 12);
  const saved = await Admin.findOneAndUpdate(sessionFilter(admin, { password: admin.password }), {
    $set: { password, refreshTokens: [] }, $inc: { authVersion: 1 }
  });
  if (!saved) return next(new AppError('Session expirée', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  
  res.status(200).json({
    success: true,
    message: 'Mot de passe modifié avec succès'
  });
});
