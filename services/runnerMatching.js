// ============================================================
// Runner matching — find verified errand runners near a pickup point
// in the same country, rank them by real road distance, notify them.
// ============================================================

const User = require('../models/User.model');
const Errand = require('../models/Errand.model');
const geoService = require('./geoService');
const createNotification = require('../utils/create-notification');
const { formatMoney } = require('../utils/money');
const { unitToKm, formatDistance } = require('../config/countries');

const pricingService = require('./pricingService');
const settingsService = require('./settingsService');

// Search radius (per country, in miles/km) and the number of runners alerted
// per errand are admin settings.
async function matchingConfig(country) {
  const [pricing, ops] = await Promise.all([pricingService.getPricing(country), settingsService.getOperations()]);
  return {
    radiusKm: unitToKm(pricing.runnerSearchRadius, country),
    maxNotified: Math.max(1, Math.round(ops.maxRunnersNotified)),
  };
}

/** Runners eligible to see/accept errands in a country. */
function eligibleRunnerQuery(country) {
  return {
    role: 'errand_runner',
    country,
    isActive: true,
    isAvailable: { $ne: false },
    verificationStatus: 'approved',
  };
}

// Runners in the middle of an errand (they must finish it before taking another)
const ACTIVE_ERRAND = ['accepted', 'en_route', 'collected'];
async function busyRunnerIds(ids = []) {
  if (!ids.length) return new Set();
  const rows = await Errand.find({ providerId: { $in: ids }, status: { $in: ACTIVE_ERRAND } }).select('providerId').lean();
  return new Set(rows.map((r) => String(r.providerId)));
}

async function findNearbyRunners(errand) {
  const pickup = geoService.toPoint(errand.pickup?.coordinates);
  const country = errand.country || 'GB';
  const { radiusKm, maxNotified } = await matchingConfig(country);
  let runners = [];

  if (pickup) {
    runners = await User.find({
      ...eligibleRunnerQuery(country),
      location: {
        $near: {
          $geometry: { type: 'Point', coordinates: [pickup.lng, pickup.lat] },
          $maxDistance: radiusKm * 1000,
        },
      },
    })
      .select('_id fullName location averageRating serviceArea')
      .limit(30)
      .lean();
  }

  // Fallback: runners with no saved location but in the same town / state.
  if (runners.length === 0) {
    const area = [errand.pickup?.town, errand.pickup?.state].filter(Boolean);
    if (area.length) {
      runners = await User.find({
        ...eligibleRunnerQuery(country),
        $or: [{ 'address.town': { $in: area } }, { 'address.state': { $in: area } }],
      })
        .select('_id fullName location averageRating serviceArea')
        .limit(20)
        .lean();
    }
  }

  // Skip runners who are busy on another errand
  if (runners.length) {
    const busy = await busyRunnerIds(runners.map((r) => r._id));
    runners = runners.filter((r) => !busy.has(String(r._id)));
  }

  if (runners.length === 0) return [];

  const distances = pickup
    ? await geoService.getDistancesFrom(
        pickup,
        runners.map((r) => geoService.pointFromGeoJSON(r.location)),
        { country }
      )
    : runners.map(() => null);

  return runners
    .map((r, i) => ({ runner: r, route: distances[i] }))
    .filter(({ runner, route }) => {
      // Respect the runner's own max travel radius if they set one.
      const radius = Number(runner.serviceArea?.radius);
      if (!route || !radius) return true;
      return route.distanceKm <= unitToKm(radius, country);
    })
    .sort((a, b) => (a.route?.distanceKm ?? 1e9) - (b.route?.distanceKm ?? 1e9))
    .slice(0, maxNotified);
}

// ---------- Closest runner, always ----------
// The radius search above can come back empty (quiet area, or runners whose
// saved location is far away). Customers should still see someone, and the
// errand should still reach someone — so this ranks EVERY eligible runner in
// the country by distance, closest first, with no radius cut-off.

const hasRealLocation = (loc) => {
  const c = loc?.coordinates;
  return Array.isArray(c) && c.length === 2 && !(Number(c[0]) === 0 && Number(c[1]) === 0);
};

const shortName = (fullName = '') => {
  const parts = String(fullName).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'A runner';
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
};

/**
 * Runners ranked by distance from a point, nearest first, anywhere in the country.
 * Runners who are online and can take jobs come first; if there are none,
 * approved runners who are offline are used instead (marked `offline`).
 * Runners with no saved location go last, same town/state first.
 * Returns [{ runner, distanceKm, route, withinRadius, offline }].
 */
async function findClosestRunners(point, country = 'GB', { limit = 3, area = [] } = {}) {
  const { radiusKm } = await matchingConfig(country);
  const v = await settingsService.getVerification().catch(() => ({}));
  const needsId = v.requiredForRunners !== false;
  const fields = '_id fullName location averageRating totalReviews address.town address.state isAvailable identityVerified serviceArea';

  // Ready to work first; offline / not-yet-ID-checked runners only if nobody is ready.
  const approved = await User.find({ role: 'errand_runner', country, isActive: true, verificationStatus: 'approved' })
    .select(fields)
    .limit(5000)
    .lean();
  const busy = await busyRunnerIds(approved.map((r) => r._id));
  const ready = approved.filter((r) => r.isAvailable !== false && (!needsId || r.identityVerified));
  const free = ready.filter((r) => !busy.has(String(r._id)));
  // Free runners first; if all are busy, busy ones; if none online, offline ones.
  const pool = free.length ? free : ready.length ? ready : approved;
  const offline = !ready.length;
  const allBusy = !free.length && ready.length > 0;
  if (!pool.length) return [];

  const p = geoService.toPoint(point);
  const areaSet = new Set(area.filter(Boolean).map((a) => String(a).toLowerCase()));
  const ranked = pool
    .map((r) => {
      const loc = hasRealLocation(r.location) ? geoService.pointFromGeoJSON(r.location) : null;
      const straight = p && loc ? geoService.haversineKm(p, loc) : null;
      const sameArea = [r.address?.town, r.address?.state].some((x) => x && areaSet.has(String(x).toLowerCase()));
      return { runner: r, loc, straight, sameArea };
    })
    .sort((a, b) => {
      if (a.straight != null && b.straight != null) return a.straight - b.straight;
      if (a.straight != null) return -1;
      if (b.straight != null) return 1;
      return Number(b.sameArea) - Number(a.sameArea) || (b.runner.averageRating || 0) - (a.runner.averageRating || 0);
    })
    .slice(0, Math.max(1, limit));

  // Road distance (same method as pricing) for the shortlist
  const withLoc = ranked.filter((x) => x.loc);
  const routes = p && withLoc.length ? await geoService.getDistancesFrom(p, withLoc.map((x) => x.loc), { country }).catch(() => []) : [];
  withLoc.forEach((x, i) => { x.route = routes[i] || null; });

  return ranked.map((x) => {
    const km = x.route?.distanceKm ?? x.straight;
    return {
      runner: x.runner,
      route: x.route || (km != null ? { distanceKm: km, distanceText: formatDistance(km, country) } : null),
      distanceKm: km,
      withinRadius: km != null && km <= radiusKm,
      offline,
      busy: allBusy || busy.has(String(x.runner._id)),
    };
  });
}

/** What the customer sees: the closest runner(s) and a plain-English line. */
async function closestRunnersForCustomer(point, country = 'GB', { area = [], limit = 3 } = {}) {
  const { radiusKm } = await matchingConfig(country);
  const list = await findClosestRunners(point, country, { area, limit });
  const runners = list.map(({ runner, route, distanceKm, withinRadius, offline, busy }) => ({
    id: String(runner._id),
    name: shortName(runner.fullName),
    rating: runner.averageRating || null,
    reviews: runner.totalReviews || 0,
    town: runner.address?.town || runner.address?.state || null,
    distanceKm: distanceKm != null ? Math.round(distanceKm * 10) / 10 : null,
    distanceText: route?.distanceText || null,
    durationText: route?.durationText || null,
    withinRadius,
    far: distanceKm != null && !withinRadius,
    offline,
    busy: !!busy,
  }));
  const c = runners[0];
  let message;
  if (!c) message = 'There are no errand runners in your country yet. You can still book — we will match you as soon as one joins.';
  else if (c.busy && !c.offline) message = `${c.name}${c.distanceText ? `, ${c.distanceText} from your pickup,` : ''} is the closest runner but is finishing another errand. They and other nearby runners will be alerted when you book.`;
  else if (c.offline) message = `No runners are online right now. The closest, ${c.name}${c.distanceText ? `, is ${c.distanceText} from your pickup` : ''} and will be alerted when you book.`;
  else if (!c.distanceText) message = `${c.name}${c.town ? ` (${c.town})` : ''} is the closest runner we can find. They haven't shared an exact location, so it may take a little longer.`;
  else if (c.withinRadius) message = `${c.name} is ${c.distanceText} from your pickup${c.durationText ? ` — about ${c.durationText} away` : ''}.`;
  else message = `The closest runner, ${c.name}, is ${c.distanceText} from your pickup. That's further than usual, so it may take longer for someone to reach you.`;
  return { closest: c || null, runners, message, searchRadiusKm: Math.round(radiusKm * 10) / 10 };
}

/** Notify nearby runners about a (paid) errand and store the match list. */
async function notifyNearbyRunners(errandOrId, io) {
  // (an ObjectId also has an `_id` getter, so check for a real document)
  const errand = errandOrId instanceof Errand ? errandOrId : await Errand.findById(errandOrId?._id || errandOrId);
  if (!errand || errand.status !== 'pending' || errand.providerId) return [];

  let matches = [];
  let farAway = false;
  try {
    matches = await findNearbyRunners(errand);
  } catch (e) {
    console.warn('Runner matching failed:', e.message);
  }
  // Nobody within the search radius (or the radius search failed): alert the
  // closest runners anywhere in the country instead, so someone always hears.
  if (matches.length === 0) {
    try {
      const { maxNotified } = await matchingConfig(errand.country || 'GB');
      const closest = await findClosestRunners(errand.pickup?.coordinates, errand.country || 'GB', {
        limit: maxNotified,
        area: [errand.pickup?.town, errand.pickup?.state],
      });
      matches = closest.map(({ runner, route }) => ({ runner, route }));
      farAway = matches.length > 0;
    } catch (e) {
      console.warn('Closest-runner fallback failed:', e.message);
      return [];
    }
  }

  const price = formatMoney(errand.providerAmount || errand.total, errand.currency);

  for (const { runner, route } of matches) {
    const away = route?.distanceText ? `${route.distanceText} from you` : farAway ? 'in your area' : 'near you';
    const note = farAway ? ' (outside your usual area — you are one of the closest runners)' : '';
    await createNotification(runner._id, 'booking_created', 'New errand available', `New errand ${away} — earn ${price}${note}`, {
      errandId: errand._id,
      distance: route?.distanceText,
      duration: route?.durationText,
      estimatedEarnings: errand.providerAmount,
      currency: errand.currency,
    });
    if (io) {
      io.to(`user_${runner._id}`).emit('new-errand-available', {
        errandId: errand._id,
        distance: route?.distanceText,
        duration: route?.durationText,
        pickup: errand.pickup?.town || errand.pickup?.address,
        estimatedEarnings: errand.providerAmount,
        currency: errand.currency,
        outsideUsualArea: farAway,
      });
    }
  }

  errand.matchedProviders = matches.map(({ runner, route }) => ({
    providerId: runner._id,
    distance: route?.distanceKm,
    distanceText: route?.distanceText,
    duration: route?.durationText,
    isNearby: Boolean(route && route.distanceKm <= 5),
    status: 'notified',
    notifiedAt: new Date(),
  }));
  await Errand.updateOne({ _id: errand._id }, { $set: { matchedProviders: errand.matchedProviders } });
  return matches;
}

/**
 * A runner declined: alert the next closest runner who hasn't been told yet,
 * so declining never leaves an errand with nobody looking at it.
 * Returns the runner alerted, or null if there is nobody else.
 */
async function alertNextClosestRunner(errandOrId, io) {
  // (an ObjectId also has an `_id` getter, so check for a real document)
  const errand = errandOrId instanceof Errand ? errandOrId : await Errand.findById(errandOrId?._id || errandOrId);
  if (!errand || errand.status !== 'pending' || errand.providerId) return null;
  const told = new Set((errand.matchedProviders || []).map((m) => String(m.providerId)));
  const ranked = await findClosestRunners(errand.pickup?.coordinates, errand.country || 'GB', {
    limit: told.size + 10,
    area: [errand.pickup?.town, errand.pickup?.state],
  });
  const next = ranked.find(({ runner }) => !told.has(String(runner._id)));
  if (!next) return null;
  const { runner, route } = next;
  const price = formatMoney(errand.providerAmount || errand.total, errand.currency);
  const away = route?.distanceText ? `${route.distanceText} from you` : 'in your area';
  await createNotification(runner._id, 'booking_created', 'New errand available', `New errand ${away} — earn ${price}`, {
    errandId: errand._id,
    distance: route?.distanceText,
    duration: route?.durationText,
    estimatedEarnings: errand.providerAmount,
    currency: errand.currency,
  });
  if (io) {
    io.to(`user_${runner._id}`).emit('new-errand-available', {
      errandId: errand._id,
      distance: route?.distanceText,
      pickup: errand.pickup?.town || errand.pickup?.address,
      estimatedEarnings: errand.providerAmount,
      currency: errand.currency,
    });
  }
  await Errand.updateOne(
    { _id: errand._id },
    {
      $push: {
        matchedProviders: {
          providerId: runner._id,
          distance: route?.distanceKm,
          distanceText: route?.distanceText,
          duration: route?.durationText,
          isNearby: Boolean(route && route.distanceKm <= 5),
          status: 'notified',
          notifiedAt: new Date(),
        },
      },
    }
  );
  return runner;
}

module.exports = { findNearbyRunners, findClosestRunners, closestRunnersForCustomer, notifyNearbyRunners, alertNextClosestRunner, eligibleRunnerQuery };
