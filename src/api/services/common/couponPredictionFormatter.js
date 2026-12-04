'use strict';

// Explicit response fields only: never expose correction metadata or expressions.
function formatCouponPrediction(pred, lang, maskEvent) {
  const isHorseRacing =
    pred?.sport?.id === 'horse' ||
    pred?.sport?.name?.toLowerCase() === 'courses hippiques';

  return {
    id: pred._id,
    odds: pred.odds,
    status: pred.status,
    sport: { id: pred?.sport?.id, name: pred?.sport?.name, icon: pred?.sport?.icon },
    locked: !!maskEvent,
    event: maskEvent
      ? { id: null, label: null, description: null, category: null }
      : {
          id: pred.event?.id,
          label: pred.event?.label?.[lang] || pred.event?.label?.fr || pred.event?.label?.current || '',
          description: pred.event?.description?.current || '',
          category: pred.event?.category
        },
    match: {
      id: pred.matchData.id,
      date: pred.matchData.date,
      status: pred.matchData.status,
      league: {
        name: pred.matchData.league?.name,
        country: pred.matchData.league?.country,
        logo: pred.matchData.league?.logo,
        countryFlag: pred.matchData.league?.countryFlag,
      },
      ...(isHorseRacing ? {
        raceInfo: {
          raceNumber: pred.matchData.raceInfo?.raceNumber,
          raceName: pred.matchData.raceInfo?.raceName,
          discipline: pred.matchData.raceInfo?.discipline,
          totalRunners: pred.matchData.raceInfo?.totalRunners
        }
      } : {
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
        } : null
      }),
      venue: pred.matchData.venue ? {
        name: pred.matchData.venue.name,
        city: pred.matchData.venue.city
      } : null
    }
  };
}

module.exports = { formatCouponPrediction };
