/**
 * Vérification serveur des paiements AfribaPay.
 *
 * Le webhook AfribaPay n'est qu'un déclencheur (corps non signé, forgeable) :
 * le statut vient toujours de l'API de statut AfribaPay. Ce service rattrape
 * ce que le webhook n'a pas pu régler : API momentanément indisponible, statut
 * pas encore propagé, webhook perdu, ou règlement interrompu après une
 * confirmation SUCCESS.
 *
 * Deux entrées, comme pour Smobilpay, KoraPay et pawaPay :
 *  - verifyUserPendingTransactions(userId) : appelée depuis /me, pour que
 *    l'utilisateur qui rouvre l'app après avoir payé voie son forfait ;
 *  - verifyAllPendingTransactions() : appelée par le cron (toutes les 2 min),
 *    avec un backoff selon l'âge de la transaction.
 *
 * La création de l'abonnement reste dans paymentMiddleware, dont le règlement
 * est atomique : webhook, cron et /me peuvent vérifier la même transaction en
 * même temps sans créer deux abonnements.
 */

const AfribaPayTransaction = require('../../models/user/AfribaPayTransaction');
const afribaPayService = require('./AfribaPayService');
const paymentMiddleware = require('../../middlewares/payment/paymentMiddleware');

const MAX_AGE_MS = 24 * 60 * 60 * 1000;      // au-delà : abandonnée, plus vérifiée
const RECENT_AGE_MS = 5 * 60 * 1000;          // 0-5 min : à chaque tick
const MID_AGE_MS = 30 * 60 * 1000;            // 5-30 min : toutes les 5 min
const MID_INTERVAL_MS = 5 * 60 * 1000;
const LATE_INTERVAL_MS = 30 * 60 * 1000;      // > 30 min : toutes les 30 min
const USER_MIN_INTERVAL_MS = 20 * 1000;       // /me peut être appelé en rafale
const CONCURRENCY = 3;

// Statuts définitivement négatifs : plus rien à régler. Tout le reste (PENDING,
// INITIATED, PROCESSING… et SUCCESS non encore réglé) reste à vérifier.
const FAILED_STATUSES = ['FAILED', 'CANCELLED', 'CANCELED', 'REFUSED', 'ERROR', 'EXPIRED'];

function unsettledQuery(extra = {}, now = Date.now()) {
  return {
    ...extra,
    status: { $nin: FAILED_STATUSES },
    processed: { $ne: true },
    createdAt: { $gte: new Date(now - MAX_AGE_MS) }
  };
}

/**
 * Vérifie UNE transaction auprès d'AfribaPay puis la règle si elle est
 * confirmée. Tolérant aux erreurs (log + null) : le tick suivant réessaie.
 */
async function verifyOne(transaction) {
  try {
    await AfribaPayTransaction.updateOne({ _id: transaction._id }, {
      $set: { lastCheckedAt: new Date() },
      $inc: { checkAttempts: 1 }
    });
    const updated = await afribaPayService.checkTransactionStatus(transaction.orderId);
    const subscription = await paymentMiddleware.processTransactionUpdate(updated);
    return { transaction: updated, subscription };
  } catch (error) {
    console.error(`[AfribaPayVerification] Échec vérification ${transaction.orderId}:`, error.message);
    return null;
  }
}

/**
 * Décide si une transaction doit être (re)vérifiée maintenant, selon son âge
 * et la date de la dernière vérification.
 */
function shouldCheckNow(transaction, now = Date.now()) {
  const age = now - new Date(transaction.createdAt).getTime();
  if (!(age < MAX_AGE_MS)) return false;
  const lastCheck = transaction.lastCheckedAt ? new Date(transaction.lastCheckedAt).getTime() : 0;
  const sinceLastCheck = now - lastCheck;
  if (age <= RECENT_AGE_MS) return true;
  if (age <= MID_AGE_MS) return sinceLastCheck >= MID_INTERVAL_MS;
  return sinceLastCheck >= LATE_INTERVAL_MS;
}

async function runWithConcurrency(items, worker, concurrency = CONCURRENCY) {
  const results = [];
  let cursor = 0;
  async function next() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
  return results;
}

/**
 * Transactions non réglées d'un utilisateur (dernières 24 h), appelée depuis
 * /me. Une même transaction n'est pas revérifiée plus d'une fois toutes les
 * 20 secondes.
 */
async function verifyUserPendingTransactions(userId, now = Date.now()) {
  const pending = await AfribaPayTransaction.find(unsettledQuery({ user: userId }, now));
  const due = pending.filter(transaction => !transaction.lastCheckedAt
    || now - new Date(transaction.lastCheckedAt).getTime() >= USER_MIN_INTERVAL_MS);
  if (due.length === 0) return [];
  return runWithConcurrency(due, verifyOne);
}

/**
 * Scan global du cron, avec backoff par âge.
 */
async function verifyAllPendingTransactions(now = Date.now()) {
  const candidates = await AfribaPayTransaction.find(unsettledQuery({}, now));
  const toCheck = candidates.filter(transaction => shouldCheckNow(transaction, now));
  if (toCheck.length === 0) return { scanned: candidates.length, checked: 0, succeeded: 0 };

  const results = await runWithConcurrency(toCheck, verifyOne);
  const succeeded = results.filter(result => result?.subscription).length;
  console.log(
    `[AfribaPayVerification] Scan terminé: candidates=${candidates.length} checked=${toCheck.length} succeeded=${succeeded}`
  );
  return { scanned: candidates.length, checked: toCheck.length, succeeded };
}

module.exports = {
  verifyUserPendingTransactions,
  verifyAllPendingTransactions,
  // exportés pour les tests
  shouldCheckNow,
  unsettledQuery,
  FAILED_STATUSES
};
