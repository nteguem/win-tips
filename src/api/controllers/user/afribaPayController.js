// controllers/user/afribaPayController.js
const afribaPayService = require('../../services/user/AfribaPayService');
const paymentMiddleware = require('../../middlewares/payment/paymentMiddleware');
const { AppError, ErrorCodes } = require('../../../utils/AppError');
const catchAsync = require('../../../utils/catchAsync');

// A customer confirms an AfribaPay debit on their phone (USSD/OTP) and the app
// does not poll its status: a second "Pay" tap while the first request is still
// waiting debits them twice (observed on 2026-12-03). The window only covers a
// request still PENDING; a failed or cancelled one lifts it at once, and the
// verification cron refreshes the status every 2 minutes.
const PENDING_PAYMENT_WINDOW_MS = 10 * 60 * 1000;

/**
 * Récupérer les pays et opérateurs
 */
exports.getCountries = catchAsync(async (req, res, next) => {
  const { country } = req.query;
  
  const data = afribaPayService.getCountriesData(country);
  
  res.status(200).json({
    success: true,
    data: country ? {
      country: data.country,
      availableCountries: Object.keys(afribaPayService.getCountriesData().countries)
    } : {
      countries: data.countries,
      availableCountries: Object.keys(data.countries)
    }
  });
});

/**
 * Vérifier si OTP est requis pour un opérateur
 */
exports.checkOtpRequirement = catchAsync(async (req, res, next) => {
  const { operator, country } = req.query;

  if (!operator || !country) {
    return next(new AppError(
      'operator et country sont requis',
      400,
      ErrorCodes.VALIDATION_ERROR
    ));
  }

  const otpRequired = afribaPayService.isOtpRequired(operator, country);

  res.status(200).json({
    success: true,
    data: {
      operator,
      country,
      otpRequired,
      message: otpRequired ? 'Code OTP requis pour cet opérateur' : 'Paiement direct sans OTP'
    }
  });
});

/**
 * Initier un paiement AfribaPay
 */
exports.initiatePayment = catchAsync(async (req, res, next) => {
  const { packageId, phoneNumber, operator, country, currency, otpCode } = req.body;

  // Validation de base
  if (!packageId || !phoneNumber || !operator || !country || !currency) {
    return next(new AppError(
      'packageId, phoneNumber, operator, country et currency sont requis',
      400,
      ErrorCodes.VALIDATION_ERROR
    ));
  }

  // Vérifier abonnement actif
  const subscriptionService = require('../../services/user/subscriptionService');
  const activeSubscriptions = await subscriptionService.getActiveSubscriptions(req.user._id);
  const hasActivePackage = activeSubscriptions.some(sub => 
  sub.package && sub.package._id.toString() === packageId
);

  if (hasActivePackage) {
    return next(new AppError(
      'Vous avez déjà un abonnement actif pour ce package',
      400,
      ErrorCodes.VALIDATION_ERROR
    ));
  }

  const AfribaPayTransaction = require('../../models/user/AfribaPayTransaction');
  const paymentInFlight = await AfribaPayTransaction.exists({
    user: req.user._id,
    package: packageId,
    status: 'PENDING',
    processed: { $ne: true },
    createdAt: { $gte: new Date(Date.now() - PENDING_PAYMENT_WINDOW_MS) }
  });
  if (paymentInFlight) {
    return next(new AppError(
      'Un paiement pour ce forfait est déjà en cours de validation. Confirmez-le sur votre téléphone ou patientez quelques minutes avant de réessayer.',
      409,
      ErrorCodes.DUPLICATE_OPERATION
    ));
  }

  try {
    const result = await afribaPayService.initiatePayment(
      req.user._id,
      packageId,
      phoneNumber,
      operator,
      country,
      currency,
      otpCode
    );

    res.status(201).json({
      success: true,
      message: 'Paiement initié avec succès',
      data: {
        transaction: {
          transactionId: result.transaction.transactionId,
          orderId: result.transaction.orderId,
          amount: result.transaction.amount,
          currency: result.transaction.currency,
          status: result.transaction.status,
          operator: result.transaction.operator,
          country: result.transaction.country,
          phoneNumber: result.transaction.phoneNumber,
          providerId: result.transaction.providerId,
          package: result.transaction.package
        }
      }
    });

  } catch (error) {
    // Gestion spéciale pour erreur OTP
    if (error instanceof afribaPayService.AfribaPayError && error.responseData?.code === 'OTP_REQUIRED') {
      return res.status(400).json({
        success: false,
        error: {
          code: 'OTP_REQUIRED',
          message: error.message,
          details: {
            operator: error.responseData.operator,
            country: error.responseData.country,
            currency: error.responseData.currency,
            requiresOtp: true
          }
        }
      });
    }

    // Gestion des erreurs AfribaPay API
    if (error instanceof afribaPayService.AfribaPayError) {
      return res.status(error.statusCode || 400).json({
        success: false,
        error: {
          code: 'AFRIBAPAY_ERROR',
          message: error.message,
          details: error.responseData
        }
      });
    }

    // Autres erreurs
    throw error;
  }
});

/**
 * Vérifier le statut d'un paiement
 */
exports.checkStatus = catchAsync(async (req, res, next) => {
  const { orderId } = req.params;

  const transaction = await afribaPayService.checkTransactionStatus(orderId);

  if (transaction.user._id.toString() !== req.user._id.toString()) {
    return next(new AppError('Transaction non autorisée', 403, ErrorCodes.UNAUTHORIZED));
  }

  let subscription = null;
  try {
    subscription = await paymentMiddleware.processTransactionUpdate(transaction);
  } catch (error) {
    console.error('Error processing transaction update:', error.message);
  }

  res.status(200).json({
    success: true,
    data: {
      transaction: {
        transactionId: transaction.transactionId,
        orderId: transaction.orderId,
        status: transaction.status,
        amount: transaction.amount,
        currency: transaction.currency,
        operator: transaction.operator,
        country: transaction.country,
        operatorId: transaction.operatorId,
        processed: transaction.processed,
        createdAt: transaction.createdAt,
        package: transaction.package
      },
      subscription: subscription ? {
        id: subscription._id,
        startDate: subscription.startDate,
        endDate: subscription.endDate,
        status: subscription.status
      } : null
    }
  });
});

/**
 * Webhook AfribaPay
 *
 * AfribaPay n'envoie aucune signature exploitable (pas d'en-tête x-signature
 * en production) et l'order_id est renvoyé au client à l'initiation : le corps
 * est donc forgeable par n'importe quel utilisateur. Il n'est qu'un
 * DÉCLENCHEUR, conservé pour l'audit. Le statut et les montants viennent
 * toujours de l'API de statut AfribaPay (appel serveur à serveur authentifié).
 * Si elle ne confirme pas encore, la transaction reste en attente et le cron
 * de vérification (ou /me) la reprend.
 */
exports.webhook = catchAsync(async (req, res, next) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const orderId = typeof body.order_id === 'string' ? body.order_id.trim() : '';
  if (!orderId) {
    return next(new AppError('Order ID requis', 400, ErrorCodes.VALIDATION_ERROR));
  }

  const receivedSignature = typeof req.headers['x-signature'] === 'string' ? req.headers['x-signature'] : null;
  const AfribaPayTransaction = require('../../models/user/AfribaPayTransaction');
  // Audit trail only: nothing written here is read to decide the payment.
  const audit = {
    webhookReceived: true,
    webhookData: body,
    webhookVerified: afribaPayService.verifyHmacToken(receivedSignature, JSON.stringify(body))
  };
  if (receivedSignature) audit.webhookSignature = receivedSignature;
  const recorded = await AfribaPayTransaction.updateOne({ orderId }, { $set: audit });
  if (!recorded.matchedCount) {
    return next(new AppError('Transaction non trouvée', 404, ErrorCodes.NOT_FOUND));
  }

  try {
    const transaction = await afribaPayService.checkTransactionStatus(orderId);
    await paymentMiddleware.processTransactionUpdate(transaction);

    res.status(200).json({
      success: true,
      message: 'Webhook traité avec succès'
    });

  } catch (error) {
    // Nothing was granted from the unverified notification; the verification
    // cron retries this order against the AfribaPay status API.
    console.error('AfribaPay webhook verification error:', error.message);

    res.status(200).json({
      success: false,
      message: 'Vérification du paiement différée'
    });
  }
});

module.exports = {
  getCountries: exports.getCountries,
  checkOtpRequirement: exports.checkOtpRequirement,
  initiatePayment: exports.initiatePayment,
  checkStatus: exports.checkStatus,
  webhook: exports.webhook
};