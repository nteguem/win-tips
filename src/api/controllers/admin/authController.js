const Admin = require('../../models/admin/Admin');
const authService = require('../../services/common/authService');
const { AppError, ErrorCodes } = require('../../../utils/AppError');
const catchAsync = require('../../../utils/catchAsync');
const bcrypt = require('bcryptjs');

const validString = (value, max = 1024) => typeof value === 'string' && value.length > 0 && value.length <= max;
const validProfile = values => values.every(value => value === undefined || (typeof value === 'string' && value.length <= 256));
const versionFilter = authVersion => authVersion === 0
  ? { $or: [{ authVersion: 0 }, { authVersion: { $exists: false } }] }
  : { authVersion };

async function issueSession(admin) {
  const authVersion = admin.authVersion || 0;
  const tokens = authService.generateTokens(admin._id, 'admin', authVersion);
  // Never save a stale admin document over a concurrent password change or
  // logout-all. Missing versions on existing accounts are version zero.
  const current = await Admin.findOneAndUpdate(
    { _id: admin._id, isActive: true, ...versionFilter(authVersion) },
    { $push: { refreshTokens: tokens.refreshToken }, $set: { lastLogin: new Date() } },
    { new: true }
  );
  if (!current) throw new AppError('Session expirée', 401, ErrorCodes.AUTH_INVALID_TOKEN);
  return tokens;
}

/**
 * Connexion admin
 */
exports.login = catchAsync(async (req, res, next) => {
  const { email, password } = req.body || {};
  
  // Validation des champs
  if (!validString(email, 254) || !validString(password)) {
    return next(new AppError('Email et mot de passe requis', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
  // Trouver l'admin avec le mot de passe
  const admin = await Admin.findOne({ email: email.toLowerCase() }).select('+password +refreshTokens');
  
  if (!admin || !(await admin.comparePassword(password))) {
    return next(new AppError('Email ou mot de passe incorrect', 401, ErrorCodes.AUTH_INVALID_CREDENTIALS));
  }
  
  // Vérifier si le compte est actif
  if (!admin.isActive) {
    return next(new AppError('Compte administrateur désactivé', 401, ErrorCodes.AUTH_ACCOUNT_DISABLED));
  }
  
  // Générer les tokens
  const tokens = await issueSession(admin);
  
  // Réponse
  res.status(200).json(authService.formatAuthResponse(admin, tokens, 'Connexion admin réussie'));
});

/**
 * Inscription admin
 */
exports.register = catchAsync(async (req, res, next) => {
  const { email, password, firstName, lastName, phone } = req.body || {};
  
  // Validation des champs obligatoires
  if (!validString(email, 254) || !validString(password) || password.length < 6
      || !validProfile([firstName, lastName, phone])) {
    return next(new AppError('Email et mot de passe requis', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
  // Vérifier si l'admin existe déjà
  const existingAdmin = await Admin.findOne({ email: email.toLowerCase() });
  if (existingAdmin) {
    return next(new AppError('Un administrateur avec cet email existe déjà', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
  // Créer le nouvel admin
  const admin = await Admin.create({
    email: email.toLowerCase(),
    password,
    firstName,
    lastName,
    phone,
    isActive: true, // ou false si vous voulez une validation manuelle
    role: 'admin' // Définir le rôle par défaut
  });
  
  // Générer les tokens
  const tokens = await issueSession(admin);
  
  // Réponse
  res.status(201).json(authService.formatAuthResponse(admin, tokens, 'Inscription admin réussie'));
});
/**
 * Déconnexion admin
 */
exports.logout = catchAsync(async (req, res, next) => {
  const { refreshToken } = req.body || {};
  if (refreshToken !== undefined && typeof refreshToken !== 'string') {
    return next(new AppError('Refresh token invalide', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
  if (refreshToken && req.admin) {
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
  await Admin.updateOne({ _id: req.admin._id }, {
    $inc: { authVersion: 1 }, $set: { refreshTokens: [] }
  });
  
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
  const authVersion = req.admin.authVersion || 0;
  const tokens = authService.generateTokens(req.admin._id, 'admin', authVersion);

  // Exact membership and version are checked in the same MongoDB operation.
  // At most one concurrent request may consume this refresh token.
  const current = await Admin.findOneAndUpdate(
    { _id: req.admin._id, isActive: true, refreshTokens: req.refreshToken, ...versionFilter(authVersion) },
    { $set: { 'refreshTokens.$': tokens.refreshToken } },
    { new: true }
  );
  if (!current) return next(new AppError('Refresh token invalide', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  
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
  const { firstName, lastName, phone } = req.body || {};
  if (!validProfile([firstName, lastName, phone])) {
    return next(new AppError('Profil invalide', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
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
  
  if (!validString(currentPassword) || !validString(newPassword) || newPassword.length < 6) {
    return next(new AppError('Mot de passe actuel et nouveau mot de passe requis', 400, ErrorCodes.VALIDATION_ERROR));
  }
  
  // Récupérer l'admin avec le mot de passe
  const admin = await Admin.findById(req.admin._id).select('+password');
  
  // Vérifier le mot de passe actuel
  if (!admin || !admin.isActive || !(await admin.comparePassword(currentPassword))) {
    return next(new AppError('Mot de passe actuel incorrect', 400, ErrorCodes.AUTH_INVALID_CREDENTIALS));
  }
  
  // Mettre à jour le mot de passe
  const current = await Admin.findOneAndUpdate(
    { _id: admin._id, isActive: true, ...versionFilter(req.admin.authVersion || 0) },
    { $set: { password: await bcrypt.hash(newPassword, 12), refreshTokens: [] }, $inc: { authVersion: 1 } },
    { new: true, runValidators: true }
  );
  if (!current) return next(new AppError('Session expirée', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  
  res.status(200).json({
    success: true,
    message: 'Mot de passe modifié avec succès'
  });
});
