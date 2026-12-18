const Admin = require('../../models/admin/Admin');
const authService = require('../../services/common/authService');
const { AppError, ErrorCodes } = require('../../../utils/AppError');
const catchAsync = require('../../../utils/catchAsync');

function validAdminToken(decoded, tokenUse) {
  return decoded && typeof decoded === 'object' && decoded.type === 'admin' && decoded.tokenUse === tokenUse
    && typeof decoded.id === 'string' && /^[a-f0-9]{24}$/i.test(decoded.id)
    && Number.isSafeInteger(decoded.authVersion) && decoded.authVersion >= 0;
}

/**
 * Middleware de protection des routes admin
 */
exports.protect = catchAsync(async (req, res, next) => {
  // 1. Extraire le token
  const authHeader = req.headers.authorization;
  let token;
  
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  }
  
  if (!token) {
    return next(new AppError('Token d\'authentification requis', 401, ErrorCodes.AUTH_TOKEN_MISSING));
  }
  
  // 2. Vérifier le token
  const decoded = authService.verifyToken(token, 'admin');
  if (!validAdminToken(decoded, 'access')) {
    return next(new AppError('Type de token invalide', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  }
  
  // 3. Vérifier si l'admin existe encore
  const admin = await Admin.findById(decoded.id);
  if (!admin) {
    return next(new AppError('L\'administrateur n\'existe plus', 401, ErrorCodes.AUTH_USER_NOT_FOUND));
  }
  if (decoded.authVersion !== (admin.authVersion || 0)) {
    return next(new AppError('Session expirée', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  }
  
  // 4. Vérifier si l'admin est actif
  if (!admin.isActive) {
    return next(new AppError('Compte administrateur désactivé', 401, ErrorCodes.AUTH_ACCOUNT_DISABLED));
  }
  
  // 5. Attacher l'admin à la requête
  req.admin = admin;
  next();
});

/**
 * Middleware pour vérifier les refresh tokens admin
 */
exports.verifyRefreshToken = catchAsync(async (req, res, next) => {
  const { refreshToken } = req.body || {};
  
  if (typeof refreshToken !== 'string' || !refreshToken) {
    return next(new AppError('Refresh token requis', 401, ErrorCodes.AUTH_TOKEN_MISSING));
  }
  
  // Vérifier le refresh token
  const decoded = authService.verifyRefreshToken(refreshToken);
  
  if (!validAdminToken(decoded, 'refresh')) {
    return next(new AppError('Type de token invalide', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  }
  
  // Vérifier si l'admin existe et possède ce refresh token
  const admin = await Admin.findById(decoded.id).select('+refreshTokens');
  
  if (!admin || decoded.authVersion !== (admin.authVersion || 0) || !admin.refreshTokens.includes(refreshToken)) {
    return next(new AppError('Refresh token invalide', 401, ErrorCodes.AUTH_INVALID_TOKEN));
  }
  
  if (!admin.isActive) {
    return next(new AppError('Compte administrateur désactivé', 401, ErrorCodes.AUTH_ACCOUNT_DISABLED));
  }
  
  req.admin = admin;
  req.refreshToken = refreshToken;
  next();
});
