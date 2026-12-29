import assert from 'node:assert/strict';
import test from 'node:test';
import { PbfWriter } from 'pbf';
import { harvestTransitous, TRANSITOUS_ZIP_URL } from '../src/harvest/transitous.js';
import { zipOf } from './fixtures/zip.mjs';

/** GTFS-RT FeedMessage bytes with one vehicle position. */
function vehicleFeed(lat, lon) {
  const pbf = new PbfWriter();
  pbf.writeMessage(1, (_, w) => {
    w.writeStringField(1, '2.0');
    w.writeVarintField(3, 1_700_000_000);
  });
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

const region = (name) => JSON.stringify({ sources: [{ name, type: 'url', spec: 'gtfs-rt', url: `https://${name}.example/vp` }] });

/** Harvest an archive of feeds/<name> files; every listed feed serves one vehicle. */
async function harvestFiles(t, files) {
  const warn = t.mock.method(console, 'warn', () => {});
  const zip = zipOf(Object.fromEntries(Object.entries(files).map(([name, text]) => [`transitous-main/feeds/${name}`, text])));
  const result = await harvestTransitous({
    knownIds: new Set(),
    knownUrls: new Set(),
    knownOutputs: new Set(),
    rejects: {},
    now: 1000,
    fetchImpl: async (url) => new Response(String(url) === TRANSITOUS_ZIP_URL ? zip : vehicleFeed(48.8, 2.3)),
  });
  return { result, warnings: warn.mock.calls.map((c) => c.arguments.join(' ')) };
}

const urlsOf = (result) => result.entries.map((e) => e.access.url).sort();

test('transitous: a feed file with invalid JSON is skipped and reported; the files around it are still read', async (t) => {
  const { result, warnings } = await harvestFiles(t, {
    'fr.json': region('lyon'),
    'us-ca.json': '{"sources": [\n  {"name": "a"}.\n]}',
    'us-ny.json': region('albany'),
  });
  assert.equal(result.candidates, 2);
  assert.deepEqual(urlsOf(result), ['https://albany.example/vp', 'https://lyon.example/vp']);
  assert.equal(result.skipped, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^harvest: transitous feeds\/us-ca\.json skipped: \S/);
  assert.doesNotMatch(warnings[0], /[\r\n]/, 'one line, even when the error quotes the file');
});

test('transitous: a feed file of the wrong shape is skipped as a whole and reported', async (t) => {
  const bad = {
    'null.json': 'null',
    'array.json': '[]',
    'text.json': '"sources"',
    'sources-object.json': '{"sources": {}}',
    'sources-null.json': '{"sources": null}',
    'null-source.json': '{"sources": [null]}',
    'text-source.json': '{"sources": ["https://a.example/vp"]}',
    'array-source.json': '{"sources": [[]]}',
    'mixed.json': '{"sources": [{"name": "m", "type": "url", "spec": "gtfs-rt", "url": "https://mixed.example/vp"}, null]}',
  };
  const { result, warnings } = await harvestFiles(t, { ...bad, 'fr.json': region('lyon') });
  assert.deepEqual(urlsOf(result), ['https://lyon.example/vp']);
  assert.equal(result.skipped, Object.keys(bad).length);
  for (const name of Object.keys(bad))
    assert.equal(warnings.filter((w) => w.startsWith(`harvest: transitous feeds/${name} skipped: `)).length, 1, name);
});

test('transitous: good files, including one without sources, are not reported', async (t) => {
  const { result, warnings } = await harvestFiles(t, { 'aa.json': '{"maintainers": []}', 'bb.json': '{"sources": []}', 'fr.json': region('lyon') });
  assert.equal(result.candidates, 1);
  assert.equal(result.skipped, 0);
  assert.deepEqual(warnings, []);
});

test('transitous: when every feed file is bad, each is reported and no entries are added', async (t) => {
  const { result, warnings } = await harvestFiles(t, { 'fr.json': '<html>', 'de.json': '' });
  assert.deepEqual([result.candidates, result.entries, result.skipped], [0, [], 2]);
  assert.equal(warnings.length, 2);
});
