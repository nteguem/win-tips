const subscriptionService = require('../../services/user/subscriptionService');
const { AppError, ErrorCodes } = require('../../../utils/AppError');
const catchAsync = require('../../../utils/catchAsync');

// No purchase handler here: paid subscriptions are created only by the
// settlement of a server-verified PSP transaction (paymentMiddleware).

/**
 * Obtenir tous les abonnements de l'utilisateur
 */
exports.getMySubscriptions = catchAsync(async (req, res, next) => {
  const subscriptions = await subscriptionService.getUserSubscriptions(req.user._id);

  res.status(200).json({
    success: true,
    data: {
      subscriptions,
      count: subscriptions.length
    }
  });
});

/**
 * Obtenir les abonnements actifs de l'utilisateur
 */
exports.getMyActiveSubscriptions = catchAsync(async (req, res, next) => {
  const subscriptions = await subscriptionService.getActiveSubscriptions(req.user._id);

  res.status(200).json({
    success: true,
    data: {
      subscriptions,
      count: subscriptions.length
    }
  });
});

/**
 * Obtenir un abonnement spécifique
 */
exports.getSubscription = catchAsync(async (req, res, next) => {
  const Subscription = require('../../models/user/Subscription');
  
  const subscription = await Subscription.findOne({
    _id: req.params.id,
    user: req.user._id
  }).populate('package');

  if (!subscription) {
    return next(new AppError('Abonnement non trouvé', 404, ErrorCodes.NOT_FOUND));
  }

  res.status(200).json({
    success: true,
    data: {
      subscription
    }
  });
});

/**
 * Vérifier l'accès à une catégorie
 */
exports.checkCategoryAccess = catchAsync(async (req, res, next) => {
  const { categoryId } = req.params;

  const hasAccess = await subscriptionService.hasAccessToCategory(req.user._id, categoryId);

  res.status(200).json({
    success: true,
    data: {
      categoryId,
      hasAccess,
      message: hasAccess ? 'Accès autorisé' : 'Abonnement requis'
    }
  });
});

/**
 * Obtenir le statut d'abonnement détaillé
 */
exports.getSubscriptionStatus = catchAsync(async (req, res, next) => {
  const activeSubscriptions = await subscriptionService.getActiveSubscriptions(req.user._id);

  // Filtrer les souscriptions orphelines (package supprimé en BD)
  const validSubscriptions = activeSubscriptions.filter(sub => sub.package);

  // Récupérer toutes les catégories accessibles
  const accessibleCategories = [];
  for (const subscription of validSubscriptions) {
    if (subscription.package && Array.isArray(subscription.package.categories)) {
      accessibleCategories.push(...subscription.package.categories);
    }
  }

  // Supprimer les doublons (catégories peuvent être populées (objet) ou pas (ObjectId))
  const seen = new Set();
  const uniqueCategories = [];
  for (const cat of accessibleCategories) {
    const id = (cat && cat._id ? cat._id : cat).toString();
    if (seen.has(id)) continue;
    seen.add(id);
    uniqueCategories.push(cat);
  }

  res.status(200).json({
    success: true,
    data: {
      hasActiveSubscription: validSubscriptions.length > 0,
      activeSubscriptions: validSubscriptions,
      accessibleCategories: uniqueCategories,
      subscriptionCount: validSubscriptions.length
    }
  });
});

/**
 * Obtenir l'historique des abonnements
 */
exports.getSubscriptionHistory = catchAsync(async (req, res, next) => {
  const { page = 1, limit = 10 } = req.query;
  const Subscription = require('../../models/user/Subscription');

  const skip = (page - 1) * limit;
  
  const subscriptions = await Subscription.find({ user: req.user._id })
    .populate('package', 'name pricing duration')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(parseInt(limit));

  const total = await Subscription.countDocuments({ user: req.user._id });

  res.status(200).json({
    success: true,
    data: {
      subscriptions,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: parseInt(limit)
      }
    }
  });
});