import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

import vercelHandler from '../api/master-locations.mjs';
import { createMasterLocationsHandler, DEFAULT_UPSTREAM_URL } from '../server/master-locations.mjs';
import {
  buildFileLocationMap,
  detectPicklistColumns,
  fetchMasterLocations,
  findNearestDonor,
  formatMasterLocationNotice,
  isValidMasterLocation,
  MasterLocationUnavailableError,
  refreshCatalogLocations,
  resolvePicklistLocations,
} from '../src/masterLocationHelpers.js';
import { MISSING_LOC_ZONE, NOLOC_ZONE, zoneOf, zoneOfItem } from '../src/units.js';
import { computeCatalogByPacker } from '../src/warehouseHelpers.js';

const SYNTHETIC_KEY = 'k'.repeat(43);
const SERVER_ENV = {
  ANIN_LOCATION_API_KEY: SYNTHETIC_KEY,
  ANIN_LOCATION_API_URL: DEFAULT_UPSTREAM_URL,
};

async function startProxy(t, options = {}) {
  const upstreamCalls = [];
  const handler = createMasterLocationsHandler({
    env: SERVER_ENV,
    fetchImpl: async (url, init) => {
      upstreamCalls.push({ url: new URL(url), init, body: JSON.parse(init.body) });
      return Response.json({
        data: {
          locations: {
            '700066': { sku: '700066', location: 'A31', zone: 'A', shelf: 3, level: 1, updatedAt: '2026-11-09T00:00:00Z' },
            '700583': null,
            '000123': { sku: '000123', location: 'COOL', zone: null, shelf: null, level: null, updatedAt: '2026-11-09T00:00:00Z' },
          },
        },
      });
    },
    ...options,
  });
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/api/master-locations`;
  return {
    baseUrl,
    upstreamCalls,
    post: (body, extraHeaders = {}, query = '') => fetch(`${baseUrl}${query}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
        ...extraHeaders,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  };
}

test('Vercel entry exports handler and proxies bulk SKU lookups securely', async t => {
  assert.equal(typeof vercelHandler, 'function');
  const { post, upstreamCalls } = await startProxy(t);

  const res = await post({ skus: [' 700066 ', '700583', '000123', '700066'] });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('vercel-cdn-cache-control'), 'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await res.json(), {
    data: {
      locations: {
        '700066': { sku: '700066', location: 'A31', zone: 'A', shelf: 3, level: 1, updatedAt: '2026-11-09T00:00:00Z' },
        '700583': null,
        '000123': { sku: '000123', location: 'COOL', zone: null, shelf: null, level: null, updatedAt: '2026-11-09T00:00:00Z' },
      },
    },
  });

  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].url.href, DEFAULT_UPSTREAM_URL);
  assert.equal(upstreamCalls[0].init.method, 'POST');
  assert.equal(upstreamCalls[0].init.headers.Authorization, `Bearer ${SYNTHETIC_KEY}`);
  assert.deepEqual(upstreamCalls[0].body, { skus: ['700066', '700583', '000123'] });
});

test('proxy blocks cross-origin requests, non-POST methods, bad bodies, and missing env before calling upstream', async t => {
  const { baseUrl, post, upstreamCalls } = await startProxy(t);

  const getRes = await fetch(baseUrl, { method: 'GET' });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST');

  const crossSite = await post({ skus: ['700066'] }, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossSite.status, 403);
  assert.equal((await crossSite.json()).error.code, 'FORBIDDEN');

  const wrongOrigin = await post({ skus: ['700066'] }, { Origin: 'https://evil.example' });
  assert.equal(wrongOrigin.status, 403);
  assert.equal((await wrongOrigin.json()).error.code, 'FORBIDDEN');

  const withQuery = await post({ skus: ['700066'] }, {}, '?sku=700066');
  assert.equal(withQuery.status, 400);
  assert.equal((await withQuery.json()).error.code, 'INVALID_QUERY');

  for (const invalid of ['', '{bad', '{}', { skus: [] }, { skus: [700066] }, { skus: ['ok'], extra: 1 }]) {
    const badRes = await post(invalid);
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).error.code, 'INVALID_BODY');
  }

  assert.equal(upstreamCalls.length, 0);

  const unconfigured = await startProxy(t, { env: { ANIN_LOCATION_API_KEY: 'short' } });
  const unconfRes = await unconfigured.post({ skus: ['700066'] });
  assert.equal(unconfRes.status, 503);
  assert.equal((await unconfRes.json()).error.code, 'API_NOT_CONFIGURED');
});

test('proxy sanitizes upstream 503/network errors and never leaks API key', async t => {
  const { post } = await startProxy(t, {
    fetchImpl: async () => new Response(`upstream secret ${SYNTHETIC_KEY}`, { status: 503 }),
  });
  const res = await post({ skus: ['700066'] });
  assert.equal(res.status, 503);
  const text = await res.text();
  assert.equal(text.includes(SYNTHETIC_KEY), false);
  assert.equal(JSON.parse(text).error.code, 'UPSTREAM_UNAVAILABLE');
});

test('isValidMasterLocation and zoneOf treat DELETE, blank, and Thai text as missing location', () => {
  for (const ok of ['A31', 'J61', 'A-03', 'COOL', 'PRE', 'L1', 'N', 'M', 'OFF', 'FREE']) {
    assert.equal(isValidMasterLocation(ok), true, ok);
    assert.notEqual(zoneOf(ok), MISSING_LOC_ZONE, ok);
  }
  for (const bad of ['', '   ', null, undefined, 'DELETE', 'delete', ' Delete ', 'กล่อง', 'โหล', 'แผง', '123']) {
    assert.equal(isValidMasterLocation(bad), false, String(bad));
    assert.equal(zoneOf(bad), MISSING_LOC_ZONE, String(bad));
  }

  assert.equal(zoneOf('A31'), 'A');
  assert.equal(zoneOf('COOL'), 'COOL');
  assert.equal(zoneOf('L1'), 'L');
  assert.equal(zoneOfItem({ sku: '700583', location: '' }), MISSING_LOC_ZONE);
  assert.equal(zoneOfItem({ sku: '700583', location: 'A31', urgent: true, branch: 'SRC' }), NOLOC_ZONE);
  assert.equal(zoneOfItem({ sku: '700583', location: '', urgent: true, branch: 'SRC' }), NOLOC_ZONE);
});

test('resolvePicklistLocations borrows nearest SKU location (700583 -> 700066 A31) and ignores invalid donors', () => {
  const items = [
    { no: '1', sku: '100001', name: 'Item 1', unit: 'กล่อง', qty: 1, location: 'OLD-1' },
    { no: '2', sku: '700066', name: 'Item 2', unit: 'กล่อง', qty: 2, location: 'OLD-2' },
    { no: '3', sku: '700583', name: 'Item 3', unit: 'กล่อง', qty: 1, location: 'OLD-3' },
    { no: '4', sku: '700584', name: 'Item 4', unit: 'กล่อง', qty: 1, location: 'OLD-4' },
    { no: '5', sku: '700585', name: 'Item 5', unit: 'กล่อง', qty: 1, location: 'OLD-5' },
    { no: '6', sku: 'S00126', name: 'Item 6', unit: 'กล่อง', qty: 1, location: 'OLD-6' },
    { no: '7', sku: 'S00130', name: 'Item 7', unit: 'กล่อง', qty: 1, location: 'OLD-7' },
  ];
  const masterMap = {
    '100001': { location: 'B11' },
    '700066': { location: 'A31' },
    '700583': null,
    '700584': { location: 'DELETE' },
    '700585': { location: 'กล่อง' },
    S00126: { location: 'D21' },
    S00130: null,
  };

  const resolved = resolvePicklistLocations(items, masterMap);
  assert.equal(resolved.matchedCount, 3);
  assert.equal(resolved.unresolved.length, 0);
  assert.equal(resolved.borrowed.length, 4);

  const bySku = Object.fromEntries(resolved.items.map(it => [it.sku, it.location]));
  assert.equal(bySku['100001'], 'B11');
  assert.equal(bySku['700066'], 'A31');
  assert.equal(bySku['700583'], 'A31');
  assert.equal(bySku['700584'], 'A31');
  assert.equal(bySku['700585'], 'A31');
  assert.equal(bySku['S00126'], 'D21');
  assert.equal(bySku['S00130'], 'D21');

  assert.equal(resolved.borrowed[0].sku, '700583');
  assert.equal(resolved.borrowed[0].borrowedFromSku, '700066');
  assert.equal(resolved.borrowed[0].borrowedLocation, 'A31');
  assert.equal(resolved.borrowed[1].rawLocation, 'DELETE');
  assert.equal(resolved.borrowed[2].rawLocation, 'กล่อง');
  assert.equal(resolved.borrowed[3].borrowedFromSku, 'S00126');

  const notice = formatMasterLocationNotice({
    borrowed: resolved.borrowed,
    unresolved: resolved.unresolved,
    totalCount: items.length,
    mode: 'import',
  });
  assert.match(notice, /SKU 700583 → ใช้ A31 \(ใกล้เคียง 700066\)/);
  assert.match(notice, /🔄 อัปเดต Location/);
});

test('when entire Picklist has 0 valid locations, normal items fall back to MISSING_LOC_ZONE separate from urgent NOLOC_ZONE', () => {
  const normalItems = [
    { no: '1', sku: '999001', name: 'New A', unit: 'กล่อง', qty: 1, location: 'OLD' },
    { no: '2', sku: '999002', name: 'New B', unit: 'กล่อง', qty: 1, location: '' },
  ];
  const resolved = resolvePicklistLocations(normalItems, { '999001': null, '999002': { location: 'DELETE' } });
  assert.equal(resolved.matchedCount, 0);
  assert.equal(resolved.borrowed.length, 0);
  assert.equal(resolved.unresolved.length, 2);
  assert.deepEqual(resolved.items.map(it => it.location), ['', '']);

  const mixedCatalog = [
    ...resolved.items,
    { no: '1', sku: '888001', name: 'Urgent X', unit: 'กล่อง', qty: 1, location: '', urgent: true, branch: 'KKL' },
  ];
  const packers = [{ code: 'EMP-01' }, { code: 'EMP-02' }];
  const distributed = computeCatalogByPacker(
    mixedCatalog,
    { 'EMP-01': [MISSING_LOC_ZONE], 'EMP-02': [NOLOC_ZONE] },
    packers,
  );
  assert.deepEqual(distributed['EMP-01'].map(it => it.sku), ['999001', '999002']);
  assert.deepEqual(distributed['EMP-02'].map(it => it.sku), ['888001']);
});

test('refreshCatalogLocations updates normal and urgent items in place without altering order or run IDs', () => {
  const catalog = [
    { sku: '700066', name: 'N1', unit: 'กล่อง', qty: 2, location: 'A31', picklistRunId: 'N-run-1', barcode: '111' },
    { sku: '700583', name: 'N2', unit: 'กล่อง', qty: 1, location: 'A31', picklistRunId: 'N-run-1', barcode: '222' },
    { sku: '800010', name: 'U1', unit: 'กล่อง', qty: 3, location: 'B11', picklistRunId: 'U-run-1', urgent: true, branch: 'SRC' },
    { sku: '800099', name: 'U2', unit: 'กล่อง', qty: 1, location: '', picklistRunId: 'U-run-1', urgent: true, branch: 'SRC' },
  ];

  const refreshed = refreshCatalogLocations(catalog, {
    '700066': { location: 'A31' },
    '700583': { location: 'C22' }, // newly added in AninMasterLocation
    '800010': { location: 'J11' },
    '800099': null, // borrows J11 from urgent donor 800010
  });

  assert.deepEqual(refreshed.items.map(it => it.sku), ['700066', '700583', '800010', '800099']);
  assert.deepEqual(refreshed.items.map(it => it.location), ['A31', 'C22', 'J11', 'J11']);
  assert.equal(refreshed.items[1].picklistRunId, 'N-run-1');
  assert.equal(refreshed.items[1].barcode, '222');
  assert.equal(refreshed.items[3].urgent, true);
  assert.equal(refreshed.items[3].branch, 'SRC');
  assert.equal(refreshed.changedCount, 3);
  assert.equal(refreshed.borrowed.length, 1);
  assert.equal(refreshed.borrowed[0].sku, '800099');
  assert.equal(refreshed.borrowed[0].borrowedFromSku, '800010');
});

test('detectPicklistColumns supports legacy layout and future files without LOCATION column', () => {
  assert.deepEqual(
    detectPicklistColumns(['ColA', 'ColB', 'ColC', 'ColD', 'ColE', 'ColF', 'ColG']),
    { no: 0, sku: 1, barcode: 2, name: 3, unit: 4, qty: 5, location: 6, abc: 7 },
  );
  assert.deepEqual(
    detectPicklistColumns(['NO', 'SKU', 'BARCODE', 'NAME', 'UNIT', 'Quantity', 'Location', 'ABC']),
    { no: 0, sku: 1, barcode: 2, name: 3, unit: 4, qty: 5, location: 6, abc: 7 },
  );
  assert.deepEqual(
    detectPicklistColumns(['NO', 'SKU', 'BARCODE', 'NAME', 'UNIT', 'Quantity', 'ABC']),
    { no: 0, sku: 1, barcode: 2, name: 3, unit: 4, qty: 5, location: -1, abc: 6 },
  );
});

test('fetchMasterLocations calls proxy and throws MasterLocationUnavailableError on 503 or transport failure', async t => {
  const { baseUrl } = await startProxy(t);
  const map = await fetchMasterLocations(['700066', '700583', '700066'], { endpoint: baseUrl });
  assert.equal(map['700066'].location, 'A31');
  assert.equal(map['700583'], null);

  await assert.rejects(
    () => fetchMasterLocations(['700066'], {
      fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'UPSTREAM_UNAVAILABLE' } }), { status: 503 }),
    }),
    err => err instanceof MasterLocationUnavailableError && err.code === 'UPSTREAM_UNAVAILABLE',
  );

  await assert.rejects(
    () => fetchMasterLocations(['700066'], {
      fetchImpl: async () => { throw new Error('offline'); },
    }),
    err => err instanceof MasterLocationUnavailableError && err.code === 'NETWORK_ERROR',
  );

  const fileMap = buildFileLocationMap([
    { sku: '700066', location: 'A31' },
    { sku: '700583', location: '' },
  ]);
  assert.equal(fileMap['700066'], 'A31');
  assert.equal(Object.hasOwn(fileMap, '700583'), false);
  assert.equal(findNearestDonor('700583', [{ sku: '700066', location: 'A31' }])?.sku, '700066');
});
