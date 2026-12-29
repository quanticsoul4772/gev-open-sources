/**
 * Transitous (github.com/public-transport/transitous): one feeds/<region>.json
 * per region, each source with a `spec` (gtfs-rt | gbfs) and an SPDX licence.
 * Sources marked skip, or carrying headers, an api-key or a url-override, need
 * a credential or a fix-up and are left out; `mobility-database` and
 * `transitland-atlas` sources point back into catalogues read directly.
 * GTFS-RT sources don't say which entity they carry, so each is checked for
 * vehicle positions before it is added.
 */
import { fetchCapped } from '../util/http.js';
import { slugId } from '../util/ids.js';
import { readZipEntries } from '../util/zip.js';
import { catalogueLicenceUrl, resolveTransitCandidates } from './catalogue.js';
import { resolveGbfsSystems } from './gbfs.js';
import { isPlainObject, warnSkipped } from './source.js';

export const TRANSITOUS_ZIP_URL =
  'https://codeload.github.com/public-transport/transitous/zip/refs/heads/main';

/** ISO country of a Transitous region file name: `us-ca` → US; `eu` → none. */
export const regionCountry = (region) =>
  /^[a-z]{2}(-|$)/.test(region) && !region.startsWith('eu') ? region.slice(0, 2).toUpperCase() : null;

/**
 * A region document, or the reason it can't be read: a file that isn't valid
 * JSON, isn't an object, or whose `sources` isn't an array of objects, is
 * skipped as a whole. A missing `sources` is fine.
 * @returns {{doc: object} | {reason: string}}
 */
export function readFeedFile(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    return { reason: error.message };
  }
  if (!isPlainObject(doc)) return { reason: 'not a JSON object' };
  if (doc.sources !== undefined && !Array.isArray(doc.sources)) return { reason: 'sources is not an array' };
  if ((doc.sources || []).some((s) => !isPlainObject(s))) return { reason: 'sources holds something that is not an object' };
  return { doc };
}

/**
 * Keyless GTFS-RT and GBFS sources from region documents.
 * @param {Array<{region: string, doc: object}>} docs parsed feeds/*.json
 * @returns {{rt: object[], gbfs: object[]}} transit candidates and GBFS systems
 */
export function transitousSources(docs) {
  const rt = [];
  const gbfs = [];
  for (const { region, doc } of docs) {
    const country = regionCountry(region);
    const usedIds = new Set();
    for (const s of doc.sources || []) {
      if (s.type !== 'url' || s.skip || s.headers || s['api-key'] || s['url-override']) continue;
      if (!/^https:\/\//.test(s.url || '') && !(s.spec === 'gtfs-rt' && /^http:\/\//.test(s.url || ''))) continue;
      let id = slugId('transitous', `${region}-${s.name}`);
      if (usedIds.has(id)) id = slugId('transitous', `${region}-${s.name}-${s.url}`);
      usedIds.add(id);
      const licenceUrl = catalogueLicenceUrl(s.license?.['spdx-identifier'], s.license?.url);
      const provenance = [`transitous:${region}/${s.name}`];
      if (s.spec === 'gtfs-rt')
        rt.push({
          id,
          name: s.name,
          provider: s.license?.publisher || s.name,
          url: s.url,
          licenceUrl,
          attribution: s.license?.publisher || null,
          countries: country ? [country] : [],
          provenance,
        });
      else if (s.spec === 'gbfs')
        gbfs.push({
          id,
          vehicleId: slugId('transitous', `${id}-vehicles`),
          name: s.name,
          provider: s.license?.publisher || s.name,
          country,
          discoveryUrl: s.url,
          systemId: null,
          catalogueLicence: licenceUrl,
          provenance,
        });
    }
  }
  return { rt, gbfs };
}

/**
 * @param {{knownIds: Set<string>, knownUrls: Set<string>, knownOutputs: Set<string>, rejects: object,
 *   now: number, fetchImpl?: typeof fetch, vehicleBudget?: number, gbfsPhase?: {leftMs: number},
 *   checkPhase?: {leftMs: number}}} options An archive that can't be read gives nothing
 *   and leaves the rest of the harvest running.
 */
export async function harvestTransitous(options) {
  const { fetchImpl } = options;
  let files;
  try {
    const res = await fetchCapped(TRANSITOUS_ZIP_URL, { maxBytes: 64 * 2 ** 20, timeoutMs: 120_000, fetchImpl });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    files = readZipEntries(res.body, (name) => /^[^/]+\/feeds\/[^/]+\.json$/.test(name));
    if (files.size === 0) throw new Error('no feeds/*.json file');
  } catch (error) {
    warnSkipped('transitous', error.message);
    return { candidates: 0, entries: [], skipped: 0 };
  }
  const docs = [];
  let skipped = 0;
  for (const [name, bytes] of files) {
    const file = name.split('/').at(-1);
    const { doc, reason } = readFeedFile(new TextDecoder().decode(bytes));
    if (!doc) {
      skipped += 1;
      warnSkipped(`transitous feeds/${file}`, reason);
      continue;
    }
    docs.push({ region: file.replace(/\.json$/, ''), doc });
  }
  const { rt, gbfs } = transitousSources(docs);
  const rtEntries = await resolveTransitCandidates(rt, options);
  // GBFS: the stations and vehicles outputs each system still lacks (shared with systems.csv).
  const gbfsEntries = await resolveGbfsSystems(gbfs, { ...options, anyRedirect: true });
  return { candidates: rt.length + gbfs.length, entries: [...rtEntries, ...gbfsEntries], skipped };
}
