/**
 * Discovery: add catalogued keyless feeds as entries. Feeds already present
 * (by id, exact URL or a permalink that led to it), tombstoned dead feeds and
 * feeds on the never-list (excluded.js) are skipped; cross-domain permalinks
 * are pointed at their final URL; catalogue URLs that failed a check are
 * remembered in harvest-rejects.json for a week (an empty feed for 30 hours).
 */
import { pathToFileURL } from 'node:url';
import { readEntries, readState, removeEntry, writeEntry, writeState } from '../store.js';
import { entryHasCredential } from '../util/secrets.js';
import { normalizeUrl } from '../util/ids.js';
import { harvestAtlas, withAtlasLicences } from './atlas.js';
import { harvestCameras } from './cameras.js';
import { CHECK_PHASE_MS, fillTransitCoverage, recentlyRejected } from './catalogue.js';
import { withCoveredCountries, withInferredCountries } from './countries.js';
import { GBFS_PHASE_MS, fillGbfsCoverage, harvestGbfs, isPeerToPeer, knownSystemKeysOf, outputKey } from './gbfs.js';
import { upgradeToHttps } from './https.js';
import { harvestMobilityDatabase } from './mobilitydatabase.js';
import { resolveRedirects } from './redirects.js';
import { harvestTransitous } from './transitous.js';
import { harvestTransportGouv } from './transportgouv.js';
import { USGS_ENTRIES } from './usgs.js';
import { FIRMS_ENTRIES } from './firms.js';
import { GDACS_ENTRIES } from './gdacs.js';
import { PERIMETER_ENTRIES } from './perimeters.js';
import { AIRQUALITY_ENTRIES } from './airquality.js';
import { excludedReason, readExcluded } from './excluded.js';
import { isStaticEntry } from './static.js';

/**
 * New entries per run, as a share of the directory and of each domain: four
 * runs a day stay well inside the app's daily refresh limit (at most twice the
 * entries), and seven runs in 30 hours (1.08^7 ≈ 1.71) stay inside the build's
 * 1.8× size guard, so extra manual runs can't trip it. The rest wait.
 */
export const MAX_ADDED_RATIO = 0.08;

const VEHICLES = 'sharedmobility.vehicles';

/** `<normalized GBFS discovery URL>#stations|vehicles` for every GBFS output the directory already serves. */
export function knownOutputsOf(entries) {
  const out = new Set();
  for (const e of entries.values())
    if (e.access.related?.gbfs)
      out.add(outputKey(normalizeUrl(e.access.related.gbfs), e.domain === VEHICLES ? 'vehicles' : 'stations'));
  return out;
}

/** How many new entries a directory (or domain) of `size` may take in one run. */
export const addLimit = (size) => (size > 0 ? Math.max(1, Math.floor(size * MAX_ADDED_RATIO)) : Infinity);

/**
 * New entries this run may add, in priority order: at most addLimit of the
 * directory overall and of each domain (the app guards both).
 * @param {object[]} ready candidates in priority order
 * @param {Map<string, object>} existing
 */
export function withinAddLimits(ready, existing) {
  const domainSize = {};
  for (const e of existing.values()) domainSize[e.domain] = (domainSize[e.domain] || 0) + 1;
  const taken = {};
  const total = addLimit(existing.size);
  const out = [];
  for (const e of ready) {
    if (out.length >= total) break;
    if ((taken[e.domain] || 0) >= addLimit(domainSize[e.domain] || 0)) continue;
    taken[e.domain] = (taken[e.domain] || 0) + 1;
    out.push(e);
  }
  return out;
}

/**
 * A GTFS-Realtime entry without a `debug` query switch. Catalogues list some
 * feeds with one (`?debug`, `&Debug=True`), which returns a readable dump
 * instead of protobuf, so the feed never decodes. The old URL is kept as
 * provenance (`via:`), so catalogues listing it don't re-add the feed. The
 * rest of the URL is left byte for byte.
 */
export function withoutDebugSwitch(entry) {
  if (!entry.format?.startsWith('gtfs-rt.')) return entry;
  const url = entry.access.url
    .replace(/([?&])debug(?:=[^&#]*)?(&|(?=#)|$)/gi, (_, before, after) => (after === '&' ? before : ''))
    .replace(/\?(?=#|$)/, '');
  if (url === entry.access.url) return entry;
  return { ...entry, access: { ...entry.access, url }, provenance: [...entry.provenance, `via:${entry.access.url}`] };
}

/** An entry with its access URLs in plain ASCII form (`new URL().href`, e.g. ø → %C3%B8). */
export function withAsciiUrls(entry) {
  const ascii = (u) => new URL(u).href;
  return {
    ...entry,
    access: {
      ...entry.access,
      url: ascii(entry.access.url),
      ...(entry.access.related
        ? { related: Object.fromEntries(Object.entries(entry.access.related).map(([k, u]) => [k, ascii(u)])) }
        : {}),
    },
  };
}

/**
 * Entries whose URL may now redirect elsewhere: new candidates, and existing
 * entries whose last probe failed. Hand-written entries (FIRMS, perimeters,
 * USGS, GDACS, Sensor.Community) have fixed URLs: a redirect away (a login, a maintenance page)
 * must fail the probe, not be written into the entry.
 * @param {object[]} merged new candidates
 * @param {Map<string, object>} existing
 * @param {Record<string, object>} health
 */
export function redirectChecks(merged, existing, health) {
  const failing = new Set(['network', 'http']);
  return [
    ...merged,
    ...[...existing.values()].filter((e) => failing.has(health[e.id]?.history?.at(-1)?.result)),
  ].filter((e) => !isStaticEntry(e));
}

/** An empty never-list, the default for callers that have none. */
const NOTHING_EXCLUDED = { ids: new Map(), urls: new Map() };

/** Whether an id was removed by the never-list: listed by id, or tombstoned when removed by URL. */
const isExcludedId = (id, tombstones, excluded) => excluded.ids.has(id) || tombstones[id]?.reason === 'excluded';

/**
 * The entry a duplicate tombstone leads to through retired kept entries, or
 * null. An entry removed by the never-list (a listed id, or an `excluded`
 * tombstone) still counts as kept, so its copies stay out with it.
 */
function keptOf(t, existing, tombstones, excluded = NOTHING_EXCLUDED) {
  const kept = (id) => existing.has(id) || isExcludedId(id, tombstones, excluded);
  const seen = new Set();
  let id = t.of;
  while (!kept(id) && tombstones[id]?.reason === 'duplicate' && !seen.has(id)) {
    seen.add(id);
    id = tombstones[id].of;
  }
  return kept(id) ? id : null;
}

/**
 * Release copies retired as duplicates of an entry that is now dead or gone:
 * their tombstones are dropped, so discovery adds them again under their own
 * id and URL and the probe judges them afresh. Run by the harvest before
 * discovery (an entry it removes releases its copies before a catalogue
 * offers them) and by the probe after retiring dead entries (an entry retired
 * that run has no health left). Updates `tombstones` in place.
 * @returns {string[]} ids released
 */
export function releaseDuplicates(health, existing, tombstones, excluded = NOTHING_EXCLUDED) {
  const released = Object.keys(tombstones).filter((id) => {
    if (tombstones[id].reason !== 'duplicate') return false;
    const kept = keptOf(tombstones[id], existing, tombstones, excluded);
    if (kept && isExcludedId(kept, tombstones, excluded)) return false;
    return !kept || !health[kept] || health[kept].status === 'dead';
  });
  for (const id of released) delete tombstones[id];
  return released;
}

/**
 * Normalized URLs of entries retired as duplicates of an entry still in the
 * directory: a copy stays out under any id another catalogue gives its URL,
 * over http or https (a plain-http feed moves to https only after merging).
 * A kept entry later retired as a duplicate of a third passes the block on to
 * that one. Once no kept entry is left, the URL may come back.
 */
export function duplicateUrlsOf(existing, tombstones, excluded = NOTHING_EXCLUDED) {
  const urls = new Set();
  for (const t of Object.values(tombstones))
    if (t.reason === 'duplicate' && t.url && keptOf(t, existing, tombstones, excluded))
      // Normalized first, so a default port (`:80`, `:443`) goes before the scheme changes.
      for (const scheme of ['http:', 'https:']) urls.add(normalizeUrl(normalizeUrl(t.url).replace(/^https?:/i, scheme)));
  return urls;
}

/**
 * The tombstone of an entry the never-list removed: the URLs it matched by
 * (access URL, GBFS discovery URL, permalinks), so it can be released when
 * the list no longer names it.
 */
function excludedTombstone(entry, now) {
  return {
    url: entry.access.url,
    gbfs: entry.access.related?.gbfs ?? null,
    via: entry.provenance.filter((p) => p.startsWith('via:')),
    at: now,
    reason: 'excluded',
  };
}

/**
 * Release entries the never-list removed that it no longer names (an item
 * deleted or listed by mistake): their tombstones are dropped, so discovery
 * may add them again under their own id. Copies retired as their duplicates
 * are released in turn by releaseDuplicates. Updates `tombstones` in place.
 * @returns {string[]} ids released
 */
export function releaseUnlisted(tombstones, excluded) {
  const released = Object.keys(tombstones).filter((id) => {
    const t = tombstones[id];
    if (t.reason !== 'excluded') return false;
    const entry = { id, access: { url: t.url, related: t.gbfs ? { gbfs: t.gbfs } : undefined }, provenance: t.via ?? [] };
    return excludedReason(entry, excluded) === null;
  });
  for (const id of released) delete tombstones[id];
  return released;
}

/**
 * Remove entries on the never-list, whichever catalogue or hand-written
 * module listed them, and tombstone each (`reason: 'excluded'`): its id stays
 * out, and copies retired as its duplicates stay out with it even when the
 * list names only its URL. Updates `existing` and `tombstones` in place.
 * @returns {Array<[string, string]>} removed ids and their reasons
 */
export function dropExcluded(existing, excluded, tombstones, now, remove = removeEntry) {
  const dropped = [];
  for (const [id, e] of existing) {
    const reason = excludedReason(e, excluded);
    if (reason === null) continue;
    remove(id);
    existing.delete(id);
    tombstones[id] = excludedTombstone(e, now);
    dropped.push([id, reason]);
  }
  return dropped;
}

export function mergeCandidates(existing, candidates, tombstones, excluded = NOTHING_EXCLUDED) {
  const urls = new Set([...existing.values()].map((e) => normalizeUrl(e.access.url)));
  for (const url of duplicateUrlsOf(existing, tombstones, excluded)) urls.add(url);
  const added = [];
  for (const entry of candidates) {
    const url = normalizeUrl(entry.access.url);
    if (existing.has(entry.id) || urls.has(url) || tombstones[entry.id] || excludedReason(entry, excluded) !== null) continue;
    urls.add(url);
    added.push(entry);
  }
  return added;
}

/**
 * Normalized access, GBFS discovery and permalink (`via:`) URLs of the
 * directory's entries, and the URLs blocked as duplicates (duplicateUrlsOf)
 * or by the never-list, so catalogue harvesters don't check those again every run.
 */
export function knownUrlsOf(entries, tombstones = {}, excluded = NOTHING_EXCLUDED) {
  const urls = duplicateUrlsOf(entries, tombstones, excluded);
  for (const url of excluded.urls.keys()) urls.add(url);
  for (const e of entries.values()) {
    urls.add(normalizeUrl(e.access.url));
    if (e.access.related?.gbfs) urls.add(normalizeUrl(e.access.related.gbfs));
    for (const p of e.provenance) if (p.startsWith('via:')) urls.add(normalizeUrl(p.slice(4)));
  }
  return urls;
}

/**
 * Remember checked catalogue feeds that didn't survive deduplication (a
 * duplicate of an earlier source, or tombstoned) so later runs don't check
 * them again: the Mobility Database's untagged feeds and every Atlas,
 * Transitous and transport.data.gouv.fr entry.
 * @param {{mdb: {checked: object[]}, atlas: {entries: object[]}, transitous: {entries: object[]},
 *   transportGouv: {entries: object[]}}} sources
 * @param {object[]} deduped entries kept this run
 * @param {Record<string, {reason: string, at: number}>} rejects updated in place
 */
export function rememberDuplicates({ mdb, atlas, transitous, transportGouv }, deduped, rejects, now) {
  const dedupedIds = new Set(deduped.map((e) => e.id));
  for (const e of [...mdb.checked, ...atlas.entries, ...transitous.entries, ...transportGouv.entries])
    if (!dedupedIds.has(e.id)) {
      const gbfsUrl = e.access.related?.gbfs;
      const key = gbfsUrl ? outputKey(gbfsUrl, e.domain === VEHICLES ? 'vehicles' : 'stations') : e.access.url;
      rejects[key] = { reason: 'duplicate', at: now };
    }
}

export async function harvest(now = Math.floor(Date.now() / 1000)) {
  const existing = readEntries();
  // An entry with a URL that carries a credential is not keyless: drop it (it
  // may predate a stricter credential check).
  for (const [id, e] of existing)
    if (entryHasCredential(e)) {
      removeEntry(id);
      existing.delete(id);
      console.log(`harvest: removed ${id}: URL carries a credential`);
    }
  // Peer-to-peer car sharing is left out (user decision); an entry added before
  // its operator was recognised as peer-to-peer goes too.
  for (const [id, e] of existing)
    if (e.access.related?.gbfs && isPeerToPeer({ provider: e.provider, name: e.name, discoveryUrl: e.access.related.gbfs })) {
      removeEntry(id);
      existing.delete(id);
      console.log(`harvest: removed ${id}: peer-to-peer car sharing`);
    }
  // Debug switches came in with catalogue URLs: drop them from existing entries.
  for (const [id, e] of existing) {
    const clean = withoutDebugSwitch(e);
    if (clean === e) continue;
    existing.set(id, clean);
    writeEntry(clean);
    console.log(`harvest: ${id}: debug switch dropped from its URL`);
  }
  const excluded = readExcluded();
  const tombstones = readState('tombstones.json', {});
  const unlisted = releaseUnlisted(tombstones, excluded);
  for (const id of unlisted) console.log(`harvest: released ${id}: no longer on the never-list`);
  const dropped = dropExcluded(existing, excluded, tombstones, now);
  for (const [id, reason] of dropped) console.log(`harvest: removed ${id}: on the never-list (${reason})`);
  const health = readState('health.json', {});
  const released = releaseDuplicates(health, existing, tombstones, excluded);
  for (const id of released) console.log(`harvest: released ${id}: the entry it duplicated is dead or gone`);
  if (released.length || unlisted.length || dropped.length) writeState('tombstones.json', tombstones);
  const rejects = readState('harvest-rejects.json', {});
  // Expired rejects are retried anyway; drop them so the file doesn't grow forever.
  for (const key of Object.keys(rejects)) if (!recentlyRejected(rejects, key, now)) delete rejects[key];
  // Listed feeds count as known, so the GBFS resolvers don't fetch them every run.
  const knownIds = new Set([...existing.keys(), ...excluded.ids.keys()]);
  const knownOutputs = knownOutputsOf(existing);
  for (const url of excluded.urls.keys()) for (const kind of ['stations', 'vehicles']) knownOutputs.add(outputKey(url, kind));
  // Vehicle systems resolved beyond what the add limit can take are thrown away, so cap them.
  const vehicleSize = [...existing.values()].filter((e) => e.domain === VEHICLES).length;
  const vehicleBudget = 2 * addLimit(vehicleSize || existing.size);
  // Vehicle checks and GBFS resolving each have their own budget, spent only while they run.
  const checkPhase = { leftMs: CHECK_PHASE_MS };
  const gbfsPhase = { leftMs: GBFS_PHASE_MS };
  const knownSystems = knownSystemKeysOf(existing);
  const vehiclesOnly = { count: 0 };
  const gbfsOptions = { knownIds, knownOutputs, knownSystems, tombstones, rejects, now, vehicleBudget, vehiclesOnly, gbfsPhase, checkPhase };
  const mdb = await harvestMobilityDatabase({ knownUrls: knownUrlsOf(existing, tombstones, excluded), rejects, now, checkPhase });
  // Atlas, Transitous and transport.data.gouv.fr see the Mobility Database's
  // feeds as known, so they only check URLs that would be new.
  const knownUrls = knownUrlsOf(new Map([...existing, ...mdb.entries.map((e) => [e.id, e])]), tombstones, excluded);
  const atlas = await harvestAtlas({ knownUrls, rejects, now, checkPhase });
  for (const e of atlas.entries) knownUrls.add(normalizeUrl(e.access.url));
  const transitous = await harvestTransitous({ ...gbfsOptions, knownUrls });
  for (const e of transitous.entries) knownUrls.add(normalizeUrl(e.access.url));
  const transportGouv = await harvestTransportGouv({ ...gbfsOptions, knownUrls });
  const gbfs = await harvestGbfs(gbfsOptions);
  const cameras = await harvestCameras({ knownIds });
  const merged = mergeCandidates(
    existing,
    // Vehicles last, so a large first batch doesn't take the transit additions' slots.
    [
      ...USGS_ENTRIES,
      ...GDACS_ENTRIES,
      ...FIRMS_ENTRIES,
      ...PERIMETER_ENTRIES,
      ...AIRQUALITY_ENTRIES,
      ...cameras,
      ...mdb.entries,
      ...gbfs.filter((e) => e.domain !== VEHICLES),
      ...atlas.entries,
      ...transitous.entries.filter((e) => e.domain !== VEHICLES),
      ...transportGouv.entries.filter((e) => e.domain !== VEHICLES),
      ...gbfs.filter((e) => e.domain === VEHICLES),
      ...transitous.entries.filter((e) => e.domain === VEHICLES),
      ...transportGouv.entries.filter((e) => e.domain === VEHICLES),
    ].map(withoutDebugSwitch),
    tombstones,
    excluded,
  );
  // New entries, and existing ones whose last probe failed, may be permalinks
  // that redirect to another domain: point them at the final URL. Two
  // catalogues can reach one feed through different permalinks, so new
  // entries are deduplicated again on their final URLs.
  const toCheck = redirectChecks(merged, existing, health);
  const redirected = new Map((await resolveRedirects(toCheck)).map((e) => [e.id, e]));
  const deduped = mergeCandidates(existing, merged.map((e) => redirected.get(e.id) || e), tombstones, excluded);
  // Transit entries need a bbox: fill missing ones from their vehicles. A new
  // entry still without one waits for a later run; an existing one keeps trying.
  // Existing GBFS entries with a broken box are rebuilt from their stations.
  // Plain-http feeds move to https when it serves the same data.
  const upgraded = await upgradeToHttps(
    [...deduped, ...[...existing.values()].map((e) => redirected.get(e.id) || e)],
    { rejects, now },
  );
  const fresh = deduped.map((e) => upgraded.get(e.id) || e);
  const updated = [...existing.values()].map((e) => upgraded.get(e.id) || redirected.get(e.id) || e);
  const covered = new Map([...(await fillTransitCoverage([...fresh, ...updated])), ...(await fillGbfsCoverage(updated))]);
  // Transit entries with no licence (or only a borrowed one) take Atlas's.
  const licensed = withAtlasLicences([...fresh, ...updated].map((e) => covered.get(e.id) || e), atlas.licences, atlas.readFeeds);
  const ready = fresh
    .map((e) => licensed.get(e.id) || covered.get(e.id) || e)
    .filter((e) => e.domain !== 'transit.vehicles' || e.coverage.bbox);
  const added = withinAddLimits(ready, existing);
  // A catalogue country that the feed's own coverage misses is dropped; an
  // entry left without one takes the country holding most of its bbox.
  for (const entry of added) if (!entryHasCredential(entry)) writeEntry(withInferredCountries(withCoveredCountries(withAsciiUrls(entry))));
  let countried = 0;
  for (const entry of updated) {
    const next = licensed.get(entry.id) || covered.get(entry.id) || entry;
    // A redirect or https upgrade can land an existing entry on a listed URL.
    const reason = excludedReason(next, excluded);
    if (reason !== null) {
      removeEntry(entry.id);
      tombstones[entry.id] = excludedTombstone(next, now);
      writeState('tombstones.json', tombstones);
      console.log(`harvest: removed ${entry.id}: its new URL is on the never-list (${reason})`);
      continue;
    }
    const filled = withInferredCountries(next);
    if (filled !== next) countried += 1;
    if (filled !== next || redirected.has(entry.id) || upgraded.has(entry.id) || covered.has(entry.id) || licensed.has(entry.id)) writeEntry(filled);
  }
  rememberDuplicates({ mdb, atlas, transitous, transportGouv }, deduped, rejects, now);
  writeState('harvest-rejects.json', rejects);
  console.log(
    `harvest: mobility database ${mdb.entries.length} keyless vp (rejected ${mdb.rejected.keyed} keyed, ${mdb.rejected.inactive} inactive; ${mdb.untagged} untagged candidates), ` +
      `atlas ${atlas.entries.length}/${atlas.candidates} checked ok (${atlas.skipped} feed files skipped), transitous ${transitous.entries.length}/${transitous.candidates} (${transitous.skipped} feed files skipped), ` +
      `transport.data.gouv.fr ${transportGouv.entries.length}/${transportGouv.candidates}, ` +
      `gbfs ${gbfs.length} resolved (${gbfs.filter((e) => e.domain === VEHICLES).length} vehicles), usgs ${USGS_ENTRIES.length}, gdacs ${GDACS_ENTRIES.length}, firms ${FIRMS_ENTRIES.length}, perimeters ${PERIMETER_ENTRIES.length}, air quality ${AIRQUALITY_ENTRIES.length}, cameras ${cameras.length}; ${added.length} new entries (${ready.length - added.length} staged for later runs), ${redirected.size} redirected to their final URL, ${upgraded.size} moved to https, ${covered.size} bboxes filled, ${countried} countries filled, ${[...licensed.keys()].filter((id) => existing.has(id)).length} licences from Atlas,${Object.keys(rejects).length} catalogue URLs rejected`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await harvest();
