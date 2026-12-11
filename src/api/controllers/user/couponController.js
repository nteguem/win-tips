const { couponTierQuery } = require('../../services/common/couponTierQuery');
const TicketService = require('../../services/common/ticketService');
const subscriptionService = require('../../services/user/subscriptionService');
const accessGateService = require('../../services/common/accessGateService');
const UserAccessUnlock = require('../../models/common/UserAccessUnlock');
const Category = require('../../models/common/Category');
const { showLegacyTicket } = require('../../services/common/editorialLegacyBridge');
const { categoryDisplayName } = require('../../services/common/editorialProductNames');

async function freeGateState(category, user) {
  if (category.isVip || !accessGateService.categoryIsGated(category)) return null;
  const subscriber = !!(user && (await subscriptionService.getActiveSubscriptions(user._id)).some(sub => sub.package));
  const state = await accessGateService.getCategoryGateState(user?._id, category, { isSubscriber: subscriber });
  return { locked: state.locked, unlocked: !state.locked,
    unlockedUntil: state.state?.expiresAt || null,
    gate: state.gated ? { type: 'ad_reward', offers: state.offers, state: state.state,
      requiresAuth: !user, unlockCount: state.unlockCount || 0 } : null };
}

function protectLegacyCoupon(coupon, category, state, lang) {
  if (!state) return coupon;
  Object.assign(coupon, state);
  if (!state.locked) return coupon;
  coupon.title = categoryDisplayName(category, lang);
  coupon.predictions = coupon.predictions.map(prediction => {
    const { reason, ...preview } = prediction;
    return { ...preview, locked: true, event: null };
  });
  return coupon;
}

class CouponController {
  
  // Récupérer la liste des coupons (tickets visibles)
  async getCoupons(req, res) {
    try {
      const isVip = couponTierQuery(req.query.isVip);
      if (isVip === null) return res.status(400).json({ success: false, message: 'isVip must be true or false' });
      if (isVip === 'true' && !req.user?._id) return res.status(401).json({ success: false, message: 'Authentication required' });
      const { 
        page = 1, 
        limit = 150, 
        category = null, 
        date = null,
        lang = 'fr' // Langue par défaut : français
      } = req.query;

      const offset = (page - 1) * parseInt(limit);

      // Récupérer les tickets visibles avec pagination
      const result = await TicketService.getTickets({
        offset,
        limit: parseInt(limit),
        category,
        date,
        isVisible: true
      });

      // Filtrer selon l'accès de l'utilisateur
      let filteredData = result.data.filter(ticket => showLegacyTicket(ticket.category, req));

      if (isVip === 'true') {
        // OPTIMISATION : Une seule requête pour récupérer toutes les catégories VIP accessibles
        const userVipCategories = await subscriptionService.getUserVipCategories(req.user._id);
        const accessibleVipCategoryIds = new Set(userVipCategories.map(cat => cat._id.toString()));

        // Filtrer les tickets selon les catégories VIP accessibles
        filteredData = filteredData.filter(ticket => {
          const categoryId = ticket.category._id.toString();
          return ticket.category.isVip && accessibleVipCategoryIds.has(categoryId);
        });

      } else if (isVip === 'false') {
        // Pour les coupons gratuits : seulement les catégories non-VIP
        filteredData = filteredData.filter(ticket => !ticket.category.isVip);
      }
      // Omitted tier means free, never all subscription categories.

      // ===== AD-UNLOCK GATE : déterminer l'état pour les catégories free gatées =====
      // On évalue le gate UNIQUEMENT sur les catégories free gatées présentes
      // dans la réponse. `req.user` peut être absent (accès anonyme aux free).
      const userId = req.user && req.user._id ? req.user._id : null;

      const gatedCategoryIds = [];
      const seenGatedIds = new Set();
      for (const ticket of filteredData) {
        if (ticket.category.isVip) continue;
        if (!accessGateService.categoryIsGated(ticket.category)) continue;
        const idStr = ticket.category._id.toString();
        if (seenGatedIds.has(idStr)) continue;
        seenGatedIds.add(idStr);
        gatedCategoryIds.push(ticket.category._id);
      }

      // Bypass abonné : un user qui a déjà payé un forfait actif n'a JAMAIS à
      // débloquer quoi que ce soit. Tous les gates (catégories free) sont
      // considérés comme ouverts pour lui — les pronostics sont renvoyés en
      // clair, et la clé `gate` est omise du payload.
      let userHasActiveSubscription = false;
      if (userId && gatedCategoryIds.length > 0) {
        const activeSubs = await subscriptionService.getActiveSubscriptions(userId);
        userHasActiveSubscription = activeSubs.some(sub => sub.package);
      }

      let unlockCountByCategory = new Map();
      const userActiveUnlocks = new Map(); // catId(string) -> doc
      if (gatedCategoryIds.length > 0) {
        unlockCountByCategory = await accessGateService.countCategoryUnlocks(gatedCategoryIds);
        if (userId && !userHasActiveSubscription) {
          // Inutile de requêter les unlocks d'un abonné : le bypass couvre tout.
          const docs = await UserAccessUnlock.find({
            user: userId,
            resourceType: 'category',
            resource: { $in: gatedCategoryIds }
          });
          for (const doc of docs) {
            if (doc.isAccessActive()) {
              userActiveUnlocks.set(String(doc.resource), doc);
            }
          }
        }
      }

      // Grouper les tickets par catégorie
      const categoriesMap = new Map();

      filteredData.forEach(ticket => {
        const categoryId = ticket.category._id.toString();

        if (!categoriesMap.has(categoryId)) {
          // Traduction du nom/description selon `lang` (catégories bilingues).
          categoriesMap.set(categoryId, {
            id: ticket.category._id,
            name: categoryDisplayName(ticket.category, lang),
            icon: ticket.category.icon,
            successRate: ticket.category.successRate,
            description: Category.pickLang(ticket.category.description, lang) || null,
            isVip: ticket.category.isVip,
            editorialSource: ticket.category.editorialSource || null,
            isActive: ticket.category.isActive,
            totalCoupons: 0,
            coupons: []
          });
        }

        const category = categoriesMap.get(categoryId);
        category.totalCoupons++;

        // Décider si ce coupon est verrouillé (porte active, pas d'unlock actif).
        // Un abonné actif bypass le gate intégralement — peu importe les unlocks.
        const isGated = !ticket.category.isVip && accessGateService.categoryIsGated(ticket.category);
        const isUnlocked = isGated
          ? (userHasActiveSubscription || userActiveUnlocks.has(categoryId))
          : true;
        const locked = isGated && !isUnlocked;

        let gateInfo = null;
        // On n'expose `gate` au client QUE si la porte est encore réellement
        // active pour ce user. Pour un abonné, on omet le bloc — pas de
        // bannière de déblocage à afficher côté UI.
        if (isGated && !userHasActiveSubscription) {
          const offers = ticket.category.accessGate.options.map(accessGateService.publicOption);
          const userDoc = userActiveUnlocks.get(categoryId) || null;
          gateInfo = {
            type: 'ad_reward',
            offers,
            requiresAuth: !userId,
            unlockCount: unlockCountByCategory.get(categoryId) || 0,
            state: accessGateService.buildState(userDoc)
          };
        }

        // Formater le coupon. Si verrouillé : on masque les prédictions (event
        // nul) tout en gardant le compteur + cote totale pour l'aperçu UI.
        const totalOdds = ticket.predictions.reduce((total, pred) => total * pred.odds, 1).toFixed(2);
        const coupon = {
          id: ticket._id,
          title: locked ? categoryDisplayName(ticket.category, lang) : ticket.title,
          date: ticket.date,
          closingAt: ticket.closingAt,
          status: ticket.status,
          totalPredictions: ticket.predictions.length,
          totalOdds,
          ...(isGated ? {
            locked,
            unlocked: !locked,
            unlockedUntil: !locked && userActiveUnlocks.get(categoryId) ? userActiveUnlocks.get(categoryId).expiresAt : null,
            gate: gateInfo
          } : {}),
          predictions: locked
            ? ticket.predictions.map(pred => ({
                id: pred._id,
                odds: pred.odds,
                status: pred.status,
                sport: pred?.sport,
                star: pred?.star || false,
                locked: true,
                event: null,
                match: {
                  id: pred.matchData?.id,
                  date: pred.matchData?.date,
                  status: pred.matchData?.status,
                  league: pred.matchData?.league ? {
                    name: pred.matchData.league.name,
                    country: pred.matchData.league.country,
                    logo: pred.matchData.league.logo,
                    countryFlag: pred.matchData.league.countryFlag,
                  } : null,
                  teams: {
                    home: {
                      id: pred.matchData?.teams?.home?.id,
                      name: pred.matchData?.teams?.home?.name,
                      logo: pred.matchData?.teams?.home?.logo
                    },
                    away: {
                      id: pred.matchData?.teams?.away?.id,
                      name: pred.matchData?.teams?.away?.name,
                      logo: pred.matchData?.teams?.away?.logo
                    }
                  },
                  score: pred.matchData?.score ? {
                    home: pred.matchData.score.home,
                    away: pred.matchData.score.away,
                    status: pred.matchData.status
                  } : null,
                  venue: pred.matchData?.venue ? {
                    name: pred.matchData.venue.name,
                    city: pred.matchData.venue.city
                  } : null
                }
              }))
            : ticket.predictions.map(pred => ({
                id: pred._id,
                odds: pred.odds,
                status: pred.status,
                sport: pred?.sport,
                reason: pred?.reason || null,
                star: pred?.star || false,
                event: {
                  id: pred.event.id,
                  label: pred.event.label[lang] || pred.event.label.fr || pred.event.label.current,
                  description: pred.event.description.current,
                  category: pred.event.category
                },
                match: {
                  id: pred.matchData.id,
                  date: pred.matchData.date,
                  status: pred.matchData.status,
                  league: {
                    name: pred.matchData.league.name,
                    country: pred.matchData.league.country,
                    logo: pred.matchData.league.logo,
                    countryFlag: pred.matchData.league.countryFlag,
                  },
                  teams: {
                    home: {
                      id: pred.matchData?.teams?.home?.id,
                      name: pred.matchData?.teams?.home?.name,
                      logo: pred.matchData?.teams?.home?.logo
                    },
                    away: {
                      id: pred.matchData?.teams?.away?.id,
                      name: pred.matchData?.teams?.away?.name,
                      logo: pred.matchData?.teams?.away?.logo
                    }
                  },
                  score: pred.matchData.score ? {
                    home: pred.matchData.score.home,
                    away: pred.matchData.score.away,
                    status: pred.matchData.status
                  } : null,
                  venue: pred.matchData.venue ? {
                    name: pred.matchData.venue.name,
                    city: pred.matchData.venue.city
                  } : null
                }
              })),
          createdAt: ticket.createdAt,
          updatedAt: ticket.updatedAt
        };

        category.coupons.push(coupon);
      });

      // Convertir la Map en array
      const categories = Array.from(categoriesMap.values());

      const typeMessage = isVip === 'true' ? 'VIP' : isVip === 'false' ? 'gratuits' : '';

      return res.status(200).json({
        success: true,
        message: `Liste des coupons ${typeMessage} récupérée avec succès`.trim(),
        data: {
          categories
        }
      });

    } catch (error) {
      console.error('Erreur lors de la récupération des coupons:', error);
      return res.status(500).json({
        success: false,
        message: 'Erreur interne du serveur',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  // Récupérer un coupon spécifique par ID
  async getCouponById(req, res) {
    try {
      const { id } = req.params;
      const { lang = 'fr' } = req.query;

      const ticket = await TicketService.getTicketById(id);

      if (!ticket) {
        return res.status(404).json({
          success: false,
          message: 'Coupon non trouvé'
        });
      }

      // Vérifier si le ticket est visible
      if (!ticket.isVisible || !showLegacyTicket(ticket.category, req, { detail: true })) {
        return res.status(404).json({
          success: false,
          message: 'Coupon non disponible'
        });
      }

      // Vérifier l'accès si c'est une catégorie VIP
      if (ticket.category.isVip) {
        if (!req.user?._id) return res.status(401).json({ success: false, message: 'Authentication required' });
        const hasAccess = await subscriptionService.hasAccessToCategory(req.user._id, ticket.category._id);
        
        if (!hasAccess) {
          return res.status(403).json({
            success: false,
            message: 'Abonnement VIP requis pour accéder à ce coupon'
          });
        }
      }

      const freeGate = await freeGateState(ticket.category, req.user);

      // Formater les données du coupon avec sa catégorie
      const couponWithCategory = {
        category: {
          id: ticket.category._id,
          name: categoryDisplayName(ticket.category, lang),
          icon: ticket.category.icon,
          successRate: ticket.category.successRate,
          description: Category.pickLang(ticket.category.description, lang) || null,
          isVip: ticket.category.isVip,
          editorialSource: ticket.category.editorialSource || null,
          isActive: ticket.category.isActive
        },
        coupon: {
          id: ticket._id,
          title: ticket.title,
          date: ticket.date,
          closingAt: ticket.closingAt,
          status: ticket.status,
          totalPredictions: ticket.predictions.length,
          totalOdds: ticket.predictions.reduce((total, pred) => total * pred.odds, 1).toFixed(2),
          predictions: ticket.predictions.map(pred => ({
            id: pred._id,
            odds: pred.odds,
            status: pred.status,
            sport: pred?.sport,
            event: {
              id: pred.event.id,
              label: pred.event.label[lang] || pred.event.label.fr || pred.event.label.current,
              description: pred.event.description.current,
              category: pred.event.category
            },
            match: {
              id: pred.matchData.id,
              date: pred.matchData.date,
              status: pred.matchData.status,
              league: {
                name: pred.matchData.league.name,
                country: pred.matchData.league.country,
                logo: pred.matchData.league.logo,
                countryFlag: pred.matchData.league.countryFlag,
              },
              teams: {
                home: {
                  id: pred.matchData?.teams?.home?.id,
                  name: pred.matchData?.teams?.home?.name,
                  logo: pred.matchData?.teams?.home?.logo
                },
                away: {
                  id: pred.matchData?.teams?.away?.id,
                  name: pred.matchData?.teams?.away?.name,
                  logo: pred.matchData?.teams?.away?.logo
                }
              },
              score: pred.matchData.score ? {
                home: pred.matchData.score.home,
                away: pred.matchData.score.away,
                status: pred.matchData.status
              } : null,
              venue: pred.matchData.venue ? {
                name: pred.matchData.venue.name,
                city: pred.matchData.venue.city
              } : null
            }
          })),
          createdAt: ticket.createdAt,
          updatedAt: ticket.updatedAt
        }
      };
      protectLegacyCoupon(couponWithCategory.coupon, ticket.category, freeGate, lang);

      return res.status(200).json({
        success: true,
        message: `Coupon récupéré avec succès`,
        data: couponWithCategory
      });

    } catch (error) {
      console.error('Erreur lors de la récupération du coupon:', error);
      return res.status(500).json({
        success: false,
        message: 'Erreur interne du serveur',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }

  /**
   * NOUVELLE VERSION OPTIMISÉE DE getTicketsHistory
   * Récupère les N dernières DATES RÉELLES où il y a eu des prédictions
   * (pas les N derniers jours du calendrier)
   */
  async getTicketsHistory(req, res) {
    try {
      const isVip = couponTierQuery(req.query.isVip);
      if (isVip === null) return res.status(400).json({ success: false, message: 'isVip must be true or false' });
      if (isVip === 'true' && !req.user?._id) return res.status(401).json({ success: false, message: 'Authentication required' });
      const { 
        daysBack = 10, // Nombre de dates réelles à retourner
        category = null,
        lang = 'fr'
      } = req.query;

      // ===== ÉTAPE 1 : Scanner les 60 derniers jours (à partir d'HIER) =====
      const now = new Date();
      
      // Date de fin : HIER à 23:59:59.999
      const endDate = new Date(now);
      endDate.setDate(now.getDate() - 1); // Hier
      endDate.setHours(23, 59, 59, 999);
      
      // Date de début : Il y a 60 jours à 00:00:00.000
      const startDate = new Date(endDate);
      startDate.setDate(endDate.getDate() - 59); // 60 jours en tout
      startDate.setHours(0, 0, 0, 0);

      console.log('📅 Période de scan (60 jours max):', {
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString()
      });

      // ===== ÉTAPE 2 : Récupérer TOUS les tickets de la période en 1 seule requête =====
      const allTickets = await TicketService.getTicketsByDateRange({
        startDate,
        endDate,
        category,
        isVisible: true // ✅ TOUJOURS filtrer par isVisible: true pour l'historique
      });

      console.log('📦 Tickets récupérés (60 derniers jours):', allTickets.length);

      // ===== ÉTAPE 3 : Filtrer selon isVip =====
      let filteredTickets = allTickets.filter(ticket => showLegacyTicket(ticket.category, req, { history: true }));

      if (isVip === 'true') {
        // Pour VIP : récupérer les catégories accessibles par l'utilisateur
        const userVipCategories = await subscriptionService.getUserVipCategories(req.user._id);
        const accessibleVipCategoryIds = new Set(userVipCategories.map(cat => cat._id.toString()));

        console.log('🔑 Catégories VIP accessibles:', Array.from(accessibleVipCategoryIds));

        // Filtrer uniquement les tickets VIP accessibles
        filteredTickets = filteredTickets.filter(ticket => {
          const categoryId = ticket.category._id.toString();
          const isVipCategory = ticket.category.isVip === true;
          const hasAccess = accessibleVipCategoryIds.has(categoryId);
          
          return isVipCategory && hasAccess;
        });

        console.log('✅ Tickets VIP filtrés:', filteredTickets.length);

      } else if (isVip === 'false') {
        // Pour FREE : uniquement les catégories non-VIP
        filteredTickets = filteredTickets.filter(ticket => ticket.category.isVip === false);
        
        console.log('🆓 Tickets FREE filtrés:', filteredTickets.length);
      }

      // History is another content route, not a way around a current gate.
      // Verified public winners keep their separate /winning/:id route.
      const gatesByCategory = new Map();
      for (const ticket of filteredTickets) {
        const key = String(ticket.category._id);
        if (!gatesByCategory.has(key)) gatesByCategory.set(key, await freeGateState(ticket.category, req.user));
      }

      // ===== ÉTAPE 4 : Extraire les dates UNIQUES où il y a des tickets =====
      const uniqueDatesSet = new Set();
      
      filteredTickets.forEach(ticket => {
        const ticketDate = new Date(ticket.date).toISOString().split('T')[0]; // Format YYYY-MM-DD
        uniqueDatesSet.add(ticketDate);
      });

      // Convertir en array et trier par date décroissante (plus récent → plus ancien)
      const sortedDates = Array.from(uniqueDatesSet).sort((a, b) => {
        return new Date(b) - new Date(a); // Ordre décroissant
      });

      console.log('📆 Dates uniques trouvées:', sortedDates.length);
      console.log('📆 Liste des dates:', sortedDates);

      // ===== ÉTAPE 5 : Prendre seulement les N premières dates (daysBack) =====
      const selectedDates = sortedDates.slice(0, parseInt(daysBack));

      console.log(`🎯 ${daysBack} dates sélectionnées:`, selectedDates);

      // ===== ÉTAPE 6 : Grouper les tickets par ces dates, puis par catégorie =====
      const historyByDate = [];

      selectedDates.forEach(dateString => {
        // Filtrer les tickets pour cette date spécifique
        const ticketsForDate = filteredTickets.filter(ticket => {
          const ticketDate = new Date(ticket.date).toISOString().split('T')[0];
          return ticketDate === dateString;
        });

        // Grouper les tickets par catégorie
        const categoriesMap = new Map();

        ticketsForDate.forEach(ticket => {
          const categoryId = ticket.category._id.toString();

          if (!categoriesMap.has(categoryId)) {
            // Aplatir le nom/description bilingue ({fr,en}) en chaîne selon
            // `lang` : l'app mobile attend des strings simples.
            categoriesMap.set(categoryId, {
              id: ticket.category._id,
              name: categoryDisplayName(ticket.category, lang),
              description: Category.pickLang(ticket.category.description, lang) || null,
              icon: ticket.category.icon,
              successRate: ticket.category.successRate,
              isVip: ticket.category.isVip,
              editorialSource: ticket.category.editorialSource || null,
              isActive: ticket.category.isActive,
              tickets: []
            });
          }

          const category = categoriesMap.get(categoryId);

          // Formater le ticket
          const formattedTicket = {
            id: ticket._id,
            title: ticket.title,
            date: ticket.date,
            closingAt: ticket.closingAt,
            status: ticket.status,
            isVisible: ticket.isVisible,
            totalPredictions: ticket.predictions.length,
            totalOdds: ticket.predictions.reduce((total, pred) => total * pred.odds, 1).toFixed(2),
            predictions: ticket.predictions.map(pred => ({
              id: pred._id,
              odds: pred.odds,
              status: pred.status,
              sport: pred?.sport,
              event: {
                id: pred.event.id,
                label: pred.event.label[lang] || pred.event.label.fr || pred.event.label.current,
                description: pred.event.description.current,
                category: pred.event.category
              },
              match: {
                id: pred.matchData.id,
                date: pred.matchData.date,
                status: pred.matchData.status,
                league: {
                  name: pred.matchData.league.name,
                  country: pred.matchData.league.country,
                  logo: pred.matchData.league.logo,
                  countryFlag: pred.matchData.league.countryFlag,
                },
                teams: {
                  home: {
                    id: pred.matchData?.teams?.home?.id,
                    name: pred.matchData?.teams?.home?.name,
                    logo: pred.matchData?.teams?.home?.logo
                  },
                  away: {
                    id: pred.matchData?.teams?.away?.id,
                    name: pred.matchData?.teams?.away?.name,
                    logo: pred.matchData?.teams?.away?.logo
                  }
                },
                score: pred.matchData.score ? {
                  home: pred.matchData.score.home,
                  away: pred.matchData.score.away,
                  status: pred.matchData.status
                } : null,
                venue: pred.matchData.venue ? {
                  name: pred.matchData.venue.name,
                  city: pred.matchData.venue.city
                } : null
              }
            })),
            createdAt: ticket.createdAt,
            updatedAt: ticket.updatedAt
          };
          protectLegacyCoupon(formattedTicket, ticket.category, gatesByCategory.get(categoryId), lang);

          category.tickets.push(formattedTicket);
        });

        // Convertir la Map en array et ajouter à l'historique
        const categories = Array.from(categoriesMap.values());
        
        historyByDate.push({
          date: dateString,
          categories
        });
      });

      console.log('📊 Résultat final:', {
        totalDates: historyByDate.length,
        datesWithData: historyByDate.map(h => h.date)
      });

      // ===== ÉTAPE 7 : Réponse finale =====
      const typeMessage = isVip === 'true' ? 'VIP' : isVip === 'false' ? 'gratuits' : '';

      return res.status(200).json({
        success: true,
        message: `Historique des tickets ${typeMessage} des ${daysBack} dernières dates récupéré avec succès`.trim(),
        data: {
          historyByDate
        }
      });

    } catch (error) {
      console.error('❌ Erreur lors de la récupération de l\'historique des tickets:', error);
      return res.status(500).json({
        success: false,
        message: 'Erreur interne du serveur',
        error: process.env.NODE_ENV === 'development' ? error.message : undefined
      });
    }
  }
}

module.exports = new CouponController();
