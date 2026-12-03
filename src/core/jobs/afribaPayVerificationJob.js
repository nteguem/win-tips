/**
 * Cron de vérification des paiements AfribaPay.
 *
 * Le webhook AfribaPay n'est qu'un déclencheur : le statut est toujours relu
 * auprès de l'API AfribaPay. Ce cron reprend les transactions que le webhook
 * n'a pas pu régler (API indisponible, statut pas encore propagé, webhook
 * perdu) et déclenche la création de l'abonnement quand le paiement est
 * confirmé.
 *
 * Fréquence : toutes les 2 minutes. Le service applique un backoff par âge
 * (cf. afribaPayVerificationService.shouldCheckNow).
 */

const cron = require('node-cron');
const verificationService = require('../../api/services/user/afribaPayVerificationService');

const CRON_EXPRESSION = '*/2 * * * *'; // toutes les 2 minutes

let task = null;
let isRunning = false; // évite qu'un tick chevauche le précédent

function start() {
  if (task) {
    console.log('[AfribaPayVerificationJob] Déjà démarré');
    return task;
  }

  task = cron.schedule(CRON_EXPRESSION, async () => {
    if (isRunning) {
      console.log('[AfribaPayVerificationJob] Tick précédent encore en cours, skip');
      return;
    }
    isRunning = true;
    try {
      await verificationService.verifyAllPendingTransactions();
    } catch (error) {
      console.error('[AfribaPayVerificationJob] Erreur tick:', error.message);
    } finally {
      isRunning = false;
    }
  });

  console.log(`[AfribaPayVerificationJob] Démarré (cron: ${CRON_EXPRESSION})`);
  return task;
}

function stop() {
  if (!task) return;
  task.stop();
  task = null;
  console.log('[AfribaPayVerificationJob] Arrêté');
}

module.exports = { start, stop };
