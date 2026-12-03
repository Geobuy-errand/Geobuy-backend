/**
 * A provider's services (categories + specific services) and service radius.
 *
 * Search reads User.serviceCategories; the provider dashboard/profile reads
 * ProviderProfile. They used to drift apart (signup saved nothing, the profile
 * page wrote only to ProviderProfile), so providers never showed in search.
 * Everything now goes through saveProviderServices(), which writes both.
 */
const User = require('../models/User.model');
const ProviderProfile = require('../models/ProviderProfile.model');
const ServiceCategory = require('../models/ServiceCategory.model');

const norm = (s) => String(s || '').trim().toLowerCase();

/**
 * Keep only services that exist in Admin → Service Categories.
 * Accepts category names ("cleaning") or specific services ("Deep clean"),
 * returns them in their canonical spelling, without duplicates.
 * If a specific service is picked, its category is added too so a search by
 * category always finds the provider.
 */
async function cleanServiceCategories(input) {
  const list = (Array.isArray(input) ? input : typeof input === 'string' ? input.split(',') : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  if (!list.length) return [];
  const categories = await ServiceCategory.find({ isActive: true, type: { $ne: 'errand_runner' } }).lean();
  const out = [];
  const add = (v) => { if (!out.some((x) => norm(x) === norm(v))) out.push(v); };
  for (const item of list) {
    const cat = categories.find((c) => norm(c.name) === norm(item) || norm(c.label) === norm(item));
    if (cat) { add(cat.name); continue; }
    const parent = categories.find((c) => (c.subCategories || []).some((s) => norm(s) === norm(item)));
    if (parent) {
      add(parent.name);
      add(parent.subCategories.find((s) => norm(s) === norm(item)));
    }
  }
  return out;
}

/** Save services / radius / about on both the account and the provider profile. */
async function saveProviderServices(userId, { serviceCategories, radius, about } = {}) {
  const userSet = {};
  const profileSet = {};
  if (serviceCategories !== undefined) {
    const clean = await cleanServiceCategories(serviceCategories);
    userSet.serviceCategories = clean;
    profileSet.serviceCategories = clean;
  }
  const r = parseFloat(radius);
  if (Number.isFinite(r) && r > 0) {
    userSet['serviceArea.radius'] = Math.min(r, 200);
    profileSet.maxDistance = Math.min(r, 200);
  }
  if (about !== undefined) profileSet.about = String(about).slice(0, 2000);
  if (Object.keys(userSet).length) await User.updateOne({ _id: userId }, { $set: userSet });
  if (Object.keys(profileSet).length) {
    await ProviderProfile.updateOne({ userId }, { $set: profileSet }, { upsert: true });
  }
  return userSet.serviceCategories;
}

/** What a provider still needs to do before customers can find them. */
async function visibilityChecklist(user) {
  const profile = await ProviderProfile.findOne({ userId: user._id }).lean();
  const services = (user.serviceCategories && user.serviceCategories.length ? user.serviceCategories : profile?.serviceCategories) || [];
  const coords = user.location?.coordinates || [0, 0];
  const items = [
    { key: 'services', done: services.length > 0, label: 'Add the services you offer', to: '/provider/profile#services' },
    { key: 'location', done: !(coords[0] === 0 && coords[1] === 0), label: 'Add an address we can find on the map', to: '/provider/profile' },
    { key: 'verified', done: user.verificationStatus === 'approved', label: 'Verify your ID', to: '/provider/verification' },
    { key: 'active', done: user.isActive !== false, label: 'Your account is active', to: '/provider/settings' },
  ];
  return { visible: items.every((i) => i.done), items, services };
}

module.exports = { cleanServiceCategories, saveProviderServices, visibilityChecklist };
