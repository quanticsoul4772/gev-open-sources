/** One source that can't be read must not stop the harvest or damage existing entries. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { PbfWriter } from 'pbf';
import { ATLAS_ZIP_URL, harvestAtlas, withAtlasLicences } from '../src/harvest/atlas.js';
import { GBFS_SYSTEMS_URL, harvestGbfs } from '../src/harvest/gbfs.js';
import { harvestMobilityDatabase } from '../src/harvest/mobilitydatabase.js';
import { harvestTransitous } from '../src/harvest/transitous.js';
import { zipOf } from './fixtures/zip.mjs';

/** GTFS-RT FeedMessage bytes with one vehicle position. */
function vehicleFeed(lat, lon) {
  const pbf = new PbfWriter();
  pbf.writeMessage(1, (_, w) => w.writeStringField(1, '2.0'));
  pbf.writeMessage(2, (_, w) => {
    w.writeStringField(1, 'e1');
    w.writeMessage(4, (__, v) => {
      v.writeMessage(2, (___, p) => {
        p.writeFloatField(1, lat);
        p.writeFloatField(2, lon);
      });
      v.writeMessage(8, (___, d) => d.writeStringField(1, 'v1'));
    });
  });
  return pbf.finish();
}

const optionsWith = (fetchImpl) => ({
  knownIds: new Set(),
  knownUrls: new Set(),
  knownOutputs: new Set(),
  rejects: {},
  now: 1000,
  fetchImpl,
});

/** Lines warned while `run` ran, and its result. */
async function warned(t, run) {
  const warn = t.mock.method(console, 'warn', () => {});
  const result = await run();
  const warnings = warn.mock.calls.map((c) => c.arguments.join(' '));
  warn.mock.restore();
  return { result, warnings };
}

const CC_BY = { spdx_identifier: 'CC-BY-4.0' };
const CC_BY_URL = 'https://spdx.org/licenses/CC-BY-4.0';
const rt = (id, extra = {}) => ({ id, spec: 'gtfs-rt', urls: { realtime_vehicle_positions: `https://${id.replace(/\W/g, '-')}.example/vp` }, ...extra });
const op = (name, ...ids) => ({ name, associated_feeds: ids.map((id) => ({ feed_onestop_id: id })) });

/** Harvest an Atlas archive of feeds/<name>.dmfr.json files (objects are stringified); every feed serves one vehicle. */
async function harvestFiles(t, files) {
  const zip = zipOf(
    Object.fromEntries(
      Object.entries(files).map(([name, doc]) => [`transitland-atlas-main/feeds/${name}.dmfr.json`, typeof doc === 'string' ? doc : JSON.stringify(doc)]),
    ),
  );
  const options = optionsWith(async (url) => new Response(String(url) === ATLAS_ZIP_URL ? zip : vehicleFeed(48.8, 2.3)));
  return { ...(await warned(t, () => harvestAtlas(options))), rejects: options.rejects };
}

/** A directory entry for feed `id`'s URL that holds a licence. */
const held = (id, feedId, tag, url = CC_BY_URL) => ({
  id: feedId,
  domain: 'transit.vehicles',
  provider: 'Op',
  access: { url: rt(id).urls.realtime_vehicle_positions },
  licence: { id: null, url, display: true, commercial: null, attribution: 'Op' },
  provenance: ['mobilitydatabase:x', ...(tag ? [tag] : [])],
});

test('atlas: a file with invalid JSON is skipped and reported; the files around it are still read', async (t) => {
  const { result, warnings } = await harvestFiles(t, {
    'a.example': { feeds: [rt('f-a~rt')], operators: [op('A Transit', 'f-a~rt')] },
    'b.example': '{"feeds": [\n  {"id": "f-b"}.\n]}',
    'c.example': { feeds: [rt('f-c~rt')], operators: [op('C Transit', 'f-c~rt')] },
  });
  assert.deepEqual(result.entries.map((e) => e.provider).sort(), ['A Transit', 'C Transit']);
  assert.equal(result.skipped, 1);
  assert.deepEqual([...result.readFeeds].sort(), ['f-a~rt', 'f-c~rt']);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^harvest: atlas feeds\/b\.example\.dmfr\.json skipped: \S/);
  assert.doesNotMatch(warnings[0], /[\r\n]/, 'one line, even when the error quotes the file');
});

test('atlas: a file of the wrong shape is skipped as a whole and reported', async (t) => {
  const feed = rt('f-bad~rt');
  const bad = {
    null: 'null',
    array: '[]',
    text: '"feeds"',
    'feeds-object': { feeds: {} },
    'feeds-text': { feeds: 'f' },
    'null-feed': { feeds: [feed, null] },
    'array-feed': { feeds: [[]] },
    'no-id': { feeds: [{ spec: 'gtfs-rt', urls: feed.urls }] },
    'number-id': { feeds: [{ ...feed, id: 7 }] },
    'empty-id': { feeds: [{ ...feed, id: '' }] },
    'operators-object': { feeds: [feed], operators: {} },
    'null-operator': { feeds: [feed], operators: [null] },
    'associated-object': { feeds: [feed], operators: [{ name: 'x', associated_feeds: {} }] },
    'associated-null': { feeds: [feed], operators: [{ name: 'x', associated_feeds: [null] }] },
    'nested-operators': { feeds: [{ ...feed, operators: 'x' }] },
    'nested-null': { feeds: [{ ...feed, operators: [null] }] },
    'nested-associated': { feeds: [{ ...feed, operators: [{ name: 'x', associated_feeds: 5 }] }] },
  };
  const { result, warnings } = await harvestFiles(t, { ...bad, good: { feeds: [rt('f-good~rt')], operators: [op('Good', 'f-good~rt')] } });
  assert.deepEqual(result.entries.map((e) => e.provider), ['Good']);
  assert.equal(result.skipped, Object.keys(bad).length);
  assert.deepEqual([...result.readFeeds], ['f-good~rt']);
  for (const name of Object.keys(bad))
    assert.equal(warnings.filter((w) => w.startsWith(`harvest: atlas feeds/${name}.dmfr.json skipped: `)).length, 1, name);
});

test('atlas: good files, including ones without feeds or operators, are not reported', async (t) => {
  const { result, warnings } = await harvestFiles(t, {
    empty: {},
    nulls: { feeds: null, operators: null },
    'null-parts': { feeds: [{ id: 'f-n', spec: 'gtfs', operators: null }], operators: [{ name: 'N', associated_feeds: null }] },
    a: { feeds: [rt('f-a~rt')] },
  });
  assert.deepEqual(warnings, []);
  assert.equal(result.skipped, 0);
  assert.equal(result.readFeeds, null);
  assert.deepEqual(result.entries.map((e) => e.provider), ['a'], 'without a skipped file, a feed with no operator is still added');
});

test('atlas: with a file skipped, a new feed whose operator was not found waits and is not rejected', async (t) => {
  const { result, rejects } = await harvestFiles(t, {
    feeds: { feeds: [rt('f-lost~rt', { name: 'Lost' }), rt('f-found~rt'), rt('f-nested~rt', { operators: [{ name: 'Nested' }] })] },
    operators: { operators: [op('Found', 'f-found')] },
    broken: '{',
  });
  assert.deepEqual(result.entries.map((e) => e.provider).sort(), ['Found', 'Nested']);
  assert.equal(result.candidates, 2);
  assert.deepEqual(rejects, {});
});

test('atlas licences: an entry keeps a licence whose feed is not in the files read; others are judged as usual', async (t) => {
  const { result } = await harvestFiles(t, {
    readable: {
      feeds: [
        rt('f-withdrawn~rt'),
        rt('f-changed~rt', { license: { url: 'https://changed.example/terms' } }),
        rt('f-new~rt', { license: CC_BY }),
        rt('f-twin~rt'),
        { id: 'f-split', spec: 'gtfs', license: CC_BY },
        { id: 'f-both', spec: 'gtfs' },
        rt('f-both~rt'),
        rt('f-other~rt', { license: { url: 'https://other.example/terms' }, urls: rt('f-shared~rt').urls }),
      ],
    },
    broken: '{"feeds": [',
  });
  const out = withAtlasLicences(
    [
      held('f-lost~rt', 'own-unread', 'licence-atlas:f-lost~rt'),
      held('f-twin~rt', 'twin-unread', 'licence-borrowed:atlas:f-twin'),
      held('f-split~rt', 'realtime-unread', 'licence-borrowed:atlas:f-split'),
      held('f-both~rt', 'borrowed-withdrawn', 'licence-borrowed:atlas:f-both'),
      held('f-shared~rt', 'shared-url', 'licence-atlas:f-shared~rt'),
      held('f-withdrawn~rt', 'withdrawn', 'licence-atlas:f-withdrawn~rt'),
      held('f-changed~rt', 'changed', 'licence-atlas:f-changed~rt'),
      held('f-new~rt', 'missing', null, null),
      held('f-lost~rt', 'not-from-atlas', null, 'https://op.example/terms'),
    ],
    result.licences,
    result.readFeeds,
  );
  assert.deepEqual([...out.keys()].sort(), ['borrowed-withdrawn', 'changed', 'missing', 'withdrawn']);
  assert.equal(out.get('borrowed-withdrawn').licence.url, null, 'both feeds were read and neither has a licence any more');
  assert.equal(out.get('withdrawn').licence.url, null, 'its feed was read and has no licence any more');
  assert.equal(out.get('changed').licence.url, 'https://changed.example/terms');
  assert.equal(out.get('missing').licence.url, CC_BY_URL);
});

test('atlas licences: with every file read, a licence whose feed is gone is still taken back', async (t) => {
  const { result } = await harvestFiles(t, { a: { feeds: [rt('f-a~rt')] } });
  const out = withAtlasLicences([held('f-gone~rt', 'gone', 'licence-atlas:f-gone~rt')], result.licences, result.readFeeds);
  assert.equal(out.get('gone').licence.url, null);
});

/** Ways a list can fail to be read. */
const outages = {
  'HTTP 503': async () => new Response('busy', { status: 503 }),
  'network error': async () => {
    throw new TypeError('fetch\n  failed');
  },
  'an HTML page': async () => new Response('<html>\n<body>, maintenance</body></html>'),
  'an empty answer': async () => new Response(''),
};

test('atlas: an archive that cannot be read gives nothing, and every Atlas licence stays', async (t) => {
  const cases = { ...outages, 'no feed files': async () => new Response(zipOf({ 'transitland-atlas-main/README.md': 'moved' })) };
  for (const [name, fetchImpl] of Object.entries(cases)) {
    const { result, warnings } = await warned(t, () => harvestAtlas(optionsWith(fetchImpl)));
    assert.deepEqual([result.candidates, result.entries, result.licences.size, result.skipped], [0, [], 0, 0], name);
    assert.equal(warnings.length, 1, name);
    assert.match(warnings[0], /^harvest: atlas skipped: \S.*$/, name);
    const entries = [held('f-a~rt', 'own', 'licence-atlas:f-a~rt'), held('f-b~rt', 'borrowed', 'licence-borrowed:atlas:f-b')];
    assert.equal(withAtlasLicences(entries, result.licences, result.readFeeds).size, 0, name);
  }
});

test('gbfs: when systems.csv cannot be read, nothing is added and the lists that defer to it are not read', async (t) => {
  for (const [name, answer] of Object.entries(outages)) {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      return answer();
    };
    const { result, warnings } = await warned(t, () => harvestGbfs(optionsWith(fetchImpl)));
    assert.deepEqual(result, [], name);
    assert.deepEqual(calls, [GBFS_SYSTEMS_URL], name);
    assert.equal(warnings.length, 1, name);
    assert.match(warnings[0], /^harvest: gbfs systems\.csv skipped: \S.*$/, name);
  }
});

test('mobility database: a list that cannot be read gives nothing', async (t) => {
  for (const [name, fetchImpl] of Object.entries(outages)) {
    const { result, warnings } = await warned(t, () => harvestMobilityDatabase(optionsWith(fetchImpl)));
    assert.deepEqual(result, { entries: [], checked: [], untagged: 0, rejected: { keyed: 0, inactive: 0 } }, name);
    assert.equal(warnings.length, 1, name);
    assert.match(warnings[0], /^harvest: mobility database skipped: \S.*$/, name);
  }
});

test('transitous: an archive that cannot be read gives nothing', async (t) => {
  const cases = { ...outages, 'no feed files': async () => new Response(zipOf({ 'transitous-main/README.md': 'moved' })) };
  for (const [name, fetchImpl] of Object.entries(cases)) {
    const { result, warnings } = await warned(t, () => harvestTransitous(optionsWith(fetchImpl)));
    assert.deepEqual(result, { candidates: 0, entries: [], skipped: 0 }, name);
    assert.equal(warnings.length, 1, name);
    assert.match(warnings[0], /^harvest: transitous skipped: \S.*$/, name);
  }
});
