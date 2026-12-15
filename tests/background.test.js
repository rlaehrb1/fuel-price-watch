import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, SAFE_LIMIT, emptyState, emptyHistory, kstDate } from '../lib.js';

test('worker initialization uses the configured radius and preserves a saved radius', async (t) => {
  let message;
  const listener = { addListener() {} };
  const data = {};
  globalThis.chrome = {
    runtime: {
      onInstalled: listener, onStartup: listener,
      onMessage: { addListener(fn) { message = fn; } },
      getURL: (path) => path
    },
    alarms: { onAlarm: listener },
    notifications: { onClicked: listener },
    storage: { local: {
      async get(key) { return { [key]: data[key] }; },
      async set(values) { Object.assign(data, values); }
    } }
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'local-config.json');
    return { ok: true, json: async () => ({ radius: 3000 }) };
  });
  await import('../background.js');
  const refresh = () => new Promise(resolve => message({ type: 'refresh' }, {}, resolve));
  assert.equal((await refresh()).skipped, true);
  assert.equal(data.settings.radius, 3000);
  data.settings.radius = 1500;
  assert.equal((await refresh()).skipped, true);
  assert.equal(data.settings.radius, 1500);
});

const at = Date.parse('2026-12-15T12:10:00+09:00');
const oil = (...rows) => ({ ok: true, text: async () => JSON.stringify({ RESULT: { OIL: rows } }) });
const prices = () => oil({ UNI_ID: 'ME', PRICE: 1700 }, { UNI_ID: 'R', PRICE: 1670 });
const unavailable = { ok: false, status: 503 };

async function worker(t, respond) {
  let now = at;
  t.mock.method(Date, 'now', () => now);
  const data = {
    settings: { ...DEFAULT_SETTINGS, station: { id: 'ME', x: 1, y: 1 }, apiKey: 'mock', watched: ['R'], products: ['B027'] },
    state: { ...emptyState(), prices: { B027: { ME: 1700, R: 1690 } }, fetchedAt: at - 86400e3 },
    history: { ...emptyHistory(), areaCode: '0601', areaUpdatedOn: kstDate(at), areaBackfillDone: true },
    stationDetails: { items: { ME: { at }, R: { at } } }
  };
  const trace = [], notifications = [];
  const noop = async () => {};
  const listener = { addListener() {} };
  let message, alarm, startup;
  globalThis.chrome = {
    runtime: { onInstalled: listener, onStartup: { addListener(fn) { startup = fn; } }, getURL: p => p, onMessage: { addListener(fn) { message = fn; } } },
    alarms: { get: noop, create: noop, onAlarm: { addListener(fn) { alarm = fn; } } },
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    notifications: { onClicked: listener, clear: noop, create: (id, content) => notifications.push(content) },
    storage: { local: {
      async get(key) { return { [key]: structuredClone(data[key]) }; },
      async set(values) { Object.assign(data, structuredClone(values)); },
      async remove(keys) { for (const key of keys) delete data[key]; }
    } }
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, 'fetch', async url => {
    const path = url.pathname.split('/').pop();
    const prod = url.searchParams.get('prodcd');
    trace.push([path, prod]);
    return respond(path, prod, url.searchParams);
  });
  await import(`../background.js?test=${encodeURIComponent(t.name)}`);
  const send = payload => new Promise(resolve => message(payload, {}, resolve));
  const tick = (minutes = 15) => {
    now += minutes * 60000;
    return alarm({ name: 'price-check' });
  };
  return { data, trace, notifications, send, tick, startup };
}

test('한 제품이 비면 이전 확인 시각을 유지하고 누락 제품만 다시 조회한다', async t => {
  let missing = true;
  const { data, trace, send, tick } = await worker(t, (_, prod) => prod === 'B027' && missing ? oil() : prices());
  data.settings.products.push('D047');
  delete data.state.checked; // 1.5 저장 형식
  assert.equal((await send({ type: 'refresh' })).partial, true);
  assert.equal(data.state.checked.B027, at - 86400e3);
  assert.equal(data.state.checked.D047, at);
  assert.equal(data.state.prices.B027.R, 1690);
  assert.equal(data.history.days[kstDate(at)].B027, undefined);
  assert.equal(data.history.days[kstDate(at)].D047.p.R, 1670);
  assert.equal((await send({ type: 'refresh' })).skipped, true);
  missing = false;
  await tick(10);
  assert.equal(trace.length, 2);
  await tick(5);
  assert.deepEqual(trace.map(x => x[1]), ['B027', 'D047', 'B027']);
  assert.deepEqual(data.state.gaps, {});
  assert.equal(data.state.checked.B027, at + 15 * 60000);
  assert.equal(data.history.days[kstDate(at)].B027.p.R, 1670);
  assert.equal(data.state.rosterKey, 'B027,D047');
  assert.equal(data.state.events.length, 1);
});

test('평균 503에도 가격·알림을 저장하고 평균만 재시도한다', async t => {
  let failed = true;
  const { data, trace, notifications, send, tick } = await worker(t, path =>
    path !== 'avgSigunPrice.do' ? prices() : failed ? unavailable : oil({ PRODCD: 'B027', PRICE: 1750 }));
  data.settings.city = { code: '0601' };
  data.state.average = { B027: { price: 1800 } };
  assert.deepEqual(await send({ type: 'refresh' }), { ok: true, partial: true, changed: 1 });
  assert.equal(data.state.prices.B027.R, 1670);
  assert.equal(data.state.average.B027, undefined);
  assert.deepEqual(data.state.missingAverages, ['B027']);
  assert.equal(notifications.length, 1);
  failed = false;
  await tick();
  assert.deepEqual(trace.slice(3), [['avgSigunPrice.do', null]]);
  assert.deepEqual(data.state.missingAverages, []);
  assert.equal(data.state.fetchedAt, at);
  assert.equal(data.state.roster.R.lastSeen, at);
  assert.equal(data.history.days[kstDate(at)].B027.avg, 1750);
  assert.equal(notifications.length, 1);
});

test('반경 변경 뒤 503이어도 기록을 보존하고 재시작 오류를 전파한다', async t => {
  const { data, trace, send, tick } = await worker(t, () => unavailable);
  const yesterday = kstDate(at - 86400e3);
  data.history.days[yesterday] = { B027: { p: { ME: 1700 } } };
  data.state.events.push({ at: at - 86400e3, id: 'R', prod: 'B027', from: 1680, to: 1690 });
  const settings = { ...data.settings, radius: 3000, watched: [] };
  const result = await send({ type: 'settingsChanged', settings });
  assert.equal(result.ok, false);
  assert.equal(data.settings.radius, 3000);
  assert.deepEqual(data.settings.watched, ['R']);
  assert.equal(data.history.days[yesterday].B027.p.ME, 1700);
  assert.equal(data.state.events.length, 1);
  assert.deepEqual(data.state.prices, {});
  await tick();
  await tick();
  assert.equal(trace.length, 2);
  await send({ type: 'setPaused', paused: true });
  const resumed = await send({ type: 'setPaused', paused: false });
  assert.equal(resumed.ok, false);
  assert.match(resumed.error, /503/);
  assert.equal(data.paused, false);
});

test('진행 중인 조회 뒤 설정을 적용하고 변경 전 가격표가 덮어쓰지 않게 한다', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { data, send } = await worker(t, async (_, __, params) => {
    if (params.get('radius') === '5000') {
      started.resolve();
      await release.promise;
      return prices();
    }
    return oil({ UNI_ID: 'ME', PRICE: 1710 });
  });
  const first = send({ type: 'refresh' });
  await started.promise;
  const saved = send({ type: 'settingsChanged', settings: { ...data.settings, radius: 1000 } });
  release.resolve();
  assert.equal((await first).ok, true);
  assert.equal((await saved).ok, true);
  assert.equal(data.settings.radius, 1000);
  assert.deepEqual(data.state.prices.B027, { ME: 1710 });
  assert.deepEqual(data.state.events.map(e => [e.id, e.from, e.to]), [
    ['ME', 1700, 1710], ['R', 1690, 1670]
  ]);
});

test('추가 중심 누락 시 이전 순위를 숨기고 복구된 감시 주유소의 변동을 한 번만 알린다', async t => {
  let missing = true;
  const { data, send, tick, notifications } = await worker(t, (_, __, params) => {
    if (params.get('x') === '1') return oil({ UNI_ID: 'ME', PRICE: 1700 });
    return missing ? oil() : oil({ UNI_ID: 'R', PRICE: 1670 });
  });
  data.settings.extraCenters = [{ id: 'R', x: 2, y: 2 }];
  data.state.centerCoverage = { B027: [true, true] };
  data.state.rosterKey = 'B027';
  data.state.roster = { ME: { lastSeen: at }, R: { lastSeen: at - 3 * 86400e3 } };
  assert.equal((await send({ type: 'refresh' })).partial, true);
  assert.equal(data.state.prices.B027.R, undefined);
  assert.equal(data.state.roster.R.gone, undefined);
  assert.equal(notifications.length, 0);
  missing = false;
  await tick();
  assert.equal(data.state.prices.B027.R, 1670);
  assert.equal(data.state.events[0].from, 1690);
  assert.equal(notifications.length, 1);
  assert.deepEqual(data.state.pendingPrices, {});
});

test('중지된 백업을 복원할 때 기존 호출 수는 유지하고 가격을 재조회하지 않는다', async t => {
  const { data, send, trace } = await worker(t, () => prices());
  data.calls = { date: kstDate(at), count: 90 };
  const result = await send({ type: 'restore', data: {
    settings: data.settings, paused: true, state: { prices: { B027: { ME: 1685 } } }
  } });
  assert.equal(result.ok, true);
  assert.equal(data.calls.count, 90);
  assert.equal(data.state.prices.B027.ME, 1685);
  assert.equal(data.history, undefined);
  assert.equal(trace.length, 0);
});

test('확장 시작 시 기존 기록을 보완하고 다시 시작해도 동일하게 유지한다', async t => {
  const { data, trace, startup } = await worker(t, () => unavailable);
  data.state.fetchedAt = at;
  data.history.days['2026-12-13'] = { B027: { p: { ME: 1700, R: 1710 } } };
  await startup();
  assert.deepEqual(data.history.days['2026-12-14'].B027.p, { ME: 1700 });
  const saved = structuredClone(data.history);
  await startup();
  assert.deepEqual(data.history, saved);
  assert.deepEqual(trace, []);
});

test('기존 백업의 두 토요일 공백을 API 호출이나 변동 알림 없이 채운다', async t => {
  const { data, send, trace, notifications } = await worker(t, () => unavailable);
  const day = { B027: { p: { ME: 1799, R: 1788 } } };
  const history = { days: {
    '2026-11-27': day, '2026-11-29': day, '2026-12-04': day, '2026-12-06': day
  } };
  const result = await send({ type: 'restore', data: { settings: data.settings, paused: true, state: emptyState(), history } });
  assert.equal(result.ok, true);
  for (const date of ['2026-11-28', '2026-12-05']) {
    assert.deepEqual(data.history.days[date].B027.p, day.B027.p);
  }
  assert.deepEqual(data.state.events, []);
  assert.deepEqual(notifications, []);
  assert.deepEqual(trace, []);
});

test('정기 조회 예산이 부족하면 재시도를 생략하고 한도 이후 송신하지 않는다', async t => {
  const { data, send, trace, tick } = await worker(t, () => unavailable);
  data.calls = { date: kstDate(at), count: SAFE_LIMIT - 2 };
  await send({ type: 'refresh' });
  await tick();
  assert.equal(trace.length, 1);
  data.calls.count = SAFE_LIMIT;
  const result = await send({ type: 'refresh' });
  assert.match(result.error, /180/);
  assert.equal(trace.length, 1);
});
