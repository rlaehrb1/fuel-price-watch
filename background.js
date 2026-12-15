import {
  BACKUP_KEYS,
  DEFAULT_SETTINGS,
  SAFE_LIMIT,
  areaBackfillDate,
  badgeInfo,
  bumpCalls,
  createCallReservation,
  callsPerCheck,
  callsToday,
  changeScope,
  completeHistory,
  defaultWatched,
  detailBudget,
  detailQueue,
  emptyDetails,
  emptyHistory,
  emptyState,
  eventText,
  kstDate,
  mergeArea,
  mergeSnapshot,
  parseAreaDaily,
  parseAverages,
  parseDetail,
  parseStations,
  recordDay,
  shouldFetch,
  slotsLeftToday,
  stationEventText,
  watchedEvents
} from './lib.js';

const API_BASE = 'https://www.opinet.co.kr/api/';
const ALARM_NAME = 'price-check';
const ALARM_PERIOD_MINUTES = 15;
const MANUAL_GAP_MS = 5 * 60 * 1000;
const PARTIAL_RETRY_MS = 15 * 60 * 1000;
const NOTIFICATION_ID = 'price-change';
const STATION_NOTIFICATION_ID = 'station-change';
const AREA_RETRY_MS = 60 * 60 * 1000;
const MAX_BACKFILL_CALLS = 14;

let inflight = null;
const reserveCall = createCallReservation(chrome.storage.local);

chrome.runtime.onInstalled.addListener(() => queueChange(start));
chrome.runtime.onStartup.addListener(() => queueChange(start));

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  return isPaused().then((paused) => {
    if (!paused) return refresh({ force: false });
    return undefined;
  }).catch(() => {});
});

chrome.notifications.onClicked.addListener((id) => {
  chrome.notifications.clear(id);
  chrome.action.openPopup().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) => sendResponse({ ok: false, error: describe(error) }));
  return true;
});

async function handleMessage(message) {
  switch (message && message.type) {
    case 'refresh':
      return refresh({ force: true });
    case 'seen':
      return markSeen();
    case 'seenStations':
      return markStationsSeen();
    case 'restore':
      return queueChange(async () => {
        if (message.data.history) {
          message.data.history = completeHistory(message.data.history, message.data.state || {}, message.data.settings, Date.now());
        }
        const missing = BACKUP_KEYS.filter(key => message.data[key] === undefined);
        await chrome.storage.local.set(message.data);
        if (missing.length) await chrome.storage.local.remove(missing);
        await chrome.notifications.clear(NOTIFICATION_ID);
        await updateBadge(await getState(), await getSettings());
        return (await isPaused()) ? {} : runRefresh({ force: false });
      });
    case 'setPaused':
      return setPaused(Boolean(message.paused));
    case 'toggleWatch':
      return toggleWatch(message.id);
    case 'searchStation':
      return { stations: await searchStation(message.name, message.apiKey) };
    case 'listAreas':
      return { areas: await listAreas(message.sido, message.apiKey) };
    case 'settingsChanged':
      return queueChange(async () => {
        const previous = await getSettings();
        const settings = { ...message.settings };
        settings.watched = previous.station?.id === settings.station?.id ? previous.watched : null;
        const scoped = changeScope(await getState(), await getHistory(), previous, settings);
        await chrome.storage.local.set({ ...scoped, settings });
        await updateBadge(scoped.state, settings);
        return runRefresh({ force: true, ignoreGap: true });
      });
    default:
      throw new Error('알 수 없는 요청입니다.');
  }
}

async function start() {
  const settings = await ensureSettings();
  const history = await getHistory();
  if (Object.keys(history.days).length) {
    const completed = completeHistory(history, await getState(), settings, Date.now());
    if (JSON.stringify(completed.days) !== JSON.stringify(history.days)) {
      await chrome.storage.local.set({ history: completed });
    }
  }
  const alarm = await chrome.alarms.get(ALARM_NAME);
  if (!alarm) await chrome.alarms.create(ALARM_NAME, { periodInMinutes: ALARM_PERIOD_MINUTES });
  if (!(await isPaused())) await runRefresh({ force: false }).catch(() => {});
  else await updateBadge(await getState(), await getSettings());
}

// 자동 조회 중지 여부. 설정 화면이 저장할 때 덮어쓰지 않도록 settings와 따로 둔다.
async function isPaused() {
  const { paused } = await chrome.storage.local.get('paused');
  return paused === true;
}

async function setPaused(paused) {
  await chrome.storage.local.set({ paused });
  if (!paused) {
    // 다시 시작하면 갱신 시각과 관계없이 바로 한 번 확인한다.
    try {
      const result = await refresh({ force: true, ignoreGap: true });
      return { paused, ...result };
    } finally {
      await updateBadge(await getState(), await getSettings());
    }
  }
  await updateBadge(await getState(), await getSettings());
  return { paused };
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function getHistory() {
  const { history } = await chrome.storage.local.get('history');
  return { ...emptyHistory(), ...(history || {}) };
}

async function getState() {
  const { state } = await chrome.storage.local.get('state');
  return { ...emptyState(), ...(state || {}) };
}

// 처음 설치했을 때 local-config.json(저장소에 올리지 않는 파일)이 있으면 그 값으로 시작한다.
async function ensureSettings() {
  const settings = await getSettings();
  const { settings: saved } = await chrome.storage.local.get('settings');
  // 조사 중심 항목이 없던 이전 버전의 설정이면 local-config.json의 값을 한 번 가져온다.
  const centersUnset = !saved || saved.extraCenters === undefined;
  if (settings.apiKey && settings.station && !centersUnset) return settings;
  try {
    const response = await fetch(chrome.runtime.getURL('local-config.json'));
    const local = response.ok ? await response.json() : {};
    const merged = { ...settings };
    for (const key of ['apiKey', 'station', 'city', 'taxfreeArea']) {
      if (!merged[key] && local[key]) merged[key] = local[key];
    }
    if (saved?.radius == null && local.radius > 0) merged.radius = local.radius;
    if (centersUnset && Array.isArray(local.extraCenters)) merged.extraCenters = local.extraCenters;
    await chrome.storage.local.set({ settings: merged });
    return merged;
  } catch {
    return settings;
  }
}

async function callApi(path, params, apiKey) {
  await reserveCall();
  const url = new URL(path, API_BASE);
  url.search = new URLSearchParams({ code: apiKey, out: 'json', ...params }).toString();
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`오피넷 응답 오류 (${response.status})`);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('오피넷 응답을 읽지 못했습니다. API 키와 호출 한도를 확인해 주세요.');
  }
}

// 이전 조회가 끝난 뒤에만 설정/백업을 교체한다. 중간에 온 일반 조회는 합친다.
function queueChange(work) {
  const pending = (inflight || Promise.resolve()).catch(() => {}).then(work).finally(() => {
    if (inflight === pending) inflight = null;
  });
  inflight = pending;
  return pending;
}

function refresh(options) {
  return inflight || queueChange(() => runRefresh(options));
}

async function runRefresh({ force, ignoreGap = false }) {
  const settings = await ensureSettings();
  const state = await getState();
  const now = Date.now();
  if (!settings.apiKey || !settings.station) {
    return { skipped: true, reason: '설정에서 API 키와 내 주유소를 먼저 정해 주세요.' };
  }
  const retry = !force && !shouldFetch(state.attemptedAt || state.fetchedAt, now);
  if (retry && (state.retried || now - state.attemptedAt < PARTIAL_RETRY_MS ||
      (!Object.keys(state.gaps).length && !state.missingAverages.length && !state.lastError))) {
    return { skipped: true };
  }
  if (force && !ignoreGap && now - (state.attemptedAt || state.fetchedAt) < MANUAL_GAP_MS) {
    return { skipped: true, reason: '방금 확인했습니다. 5분 뒤에 다시 눌러 주세요.' };
  }

  const products = [...settings.products, ...(settings.taxfreeArea ? settings.taxfreeProducts : [])];
  const requested = retry && !state.lastError ? Object.keys(state.gaps) : products;
  const needAverage = Boolean(settings.city && (!retry || state.lastError || state.missingAverages.length));
  if (retry) {
    const { calls } = await chrome.storage.local.get('calls');
    const needed = callsPerCheck({
      ...settings, products: requested.filter(p => settings.products.includes(p)),
      taxfreeProducts: requested.filter(p => settings.taxfreeProducts.includes(p))
    }) - (settings.city && !needAverage ? 1 : 0);
    if (callsToday(calls, now) + needed + slotsLeftToday(now) * callsPerCheck(settings) > SAFE_LIMIT) {
      return { skipped: true };
    }
  }

  const fetched = await fetchAll(settings, requested, needAverage, state);
  if (retry && needAverage && !state.lastError) {
    fetched.average = { ...state.average, ...fetched.average };
  }
  const hasData = Object.values(fetched.lists).some(({ near, top }) => near.length || top.length);
  const current = await getState(); // 수집 중 사용자가 읽은 알림 개수를 반영한다.
  const attempt = { attemptedAt: now, retried: retry };
  if (!hasData && requested.length && (!retry || state.lastError)) {
    const message = Object.values(fetched.gaps)[0] || '오피넷에서 가격을 받지 못했습니다.';
    const failed = { ...current, ...attempt, lastError: { at: now, message } };
    await chrome.storage.local.set({ state: failed });
    await updateBadge(failed, settings);
    throw new Error(message);
  }

  const { state: next, events, stationEvents } = mergeSnapshot(current, fetched, now);
  Object.assign(next, attempt, { gaps: fetched.gaps });
  if (needAverage) {
    next.averageAt = now;
    next.missingAverages = settings.products.filter(prod => !next.average[prod]);
  }
  const latest = await getSettings();
  const initialize = !Array.isArray(latest.watched) && settings.products.some(prod => fetched.lists[prod]?.near.length);
  const watched = initialize ? defaultWatched(next, settings.station.id) : latest.watched;
  const active = { ...latest, watched };
  const alerts = watchedEvents(events, watched);
  next.unseen += alerts.length;
  next.unseenStations += stationEvents.length;
  const history = recordDay(await getHistory(), next, active, now);
  const updates = { state: next, history };
  if (initialize) updates.settings = active;
  await chrome.storage.local.set(updates);
  await updateBadge(next, active);
  if (active.notify && alerts.length) notify(alerts);
  if (active.notify && stationEvents.length) notifyStations(stationEvents);
  const partial = Object.keys(next.gaps).length > 0 || next.missingAverages.length > 0;
  if (!retry) {
    await updateAreaHistory(active, now).catch(() => {});
    await updateDetails(active, now).catch(() => {});
  }
  return { changed: events.length, partial };
}

// 가격을 받은 제품은 다른 제품이나 시 평균의 실패와 무관하게 반영한다.
async function fetchAll(settings, requested, needAverage, state) {
  const { apiKey, station, city } = settings;
  const lists = {};
  const gaps = {};
  for (const prod of requested) {
    const regular = settings.products.includes(prod);
    const near = [];
    const coverage = [];
    let top = [];
    const read = async (path, params, origin) => {
      try {
        return parseStations(await callApi(path, { ...params, prodcd: prod }, apiKey), origin);
      } catch (error) {
        gaps[prod] = describe(error);
        return [];
      }
    };
    if (regular) {
      const centers = [station, ...settings.extraCenters];
      for (const [index, center] of centers.entries()) {
        const rows = await read('aroundAll.do', {
          x: center.x, y: center.y, radius: settings.radius, sort: 2
        }, center === station ? null : station);
        const expected = state.centerCoverage[prod]?.[index] ?? Boolean(index === 0 && state.prices[prod]?.[station.id]);
        if (!rows.length && expected) gaps[prod] ??= '반경 가격 미수신';
        coverage.push(rows.length > 0 || expected);
        near.push(...rows);
      }
      if (city) top = await read('lowTop10.do', { area: city.code, cnt: 20 }, station);
      // 시 최저가만으로 반경 가격표를 교체하지 않는다.
      if (!near.length && (gaps[prod] || state.nearIds?.[prod]?.length)) top = [];
      if (city && !top.length) gaps[prod] ??= '시·군 최저가 미수신';
    } else {
      top = await read('taxfreeLowTop20.do', { area: settings.taxfreeArea.code, cnt: 20 }, station);
    }
    if (!near.length && !top.length) gaps[prod] ??= '가격 미수신';
    lists[prod] = { coverage, near, top };
  }
  let average;
  if (needAverage) {
    const params = { sido: city.code.slice(0, 2), sigun: city.code };
    try {
      average = parseAverages(await callApi('avgSigunPrice.do', params, apiKey));
    } catch {
      average = {};
    }
  }
  return { lists, average, gaps, products: settings.products };
}

// 시·군 일일 평균(오피넷 확정값). 하루 한 번 최근 7일을 받고, 처음에는 90일 전까지 7일씩 거슬러 채운다.
async function updateAreaHistory(settings, now) {
  if (!settings.city || !settings.apiKey) return;
  const { calls } = await chrome.storage.local.get('calls');
  let budget = SAFE_LIMIT - callsToday(calls, now) - callsPerCheck(settings) * (slotsLeftToday(now) + 1);
  if (budget <= 0) return;
  const code = settings.city.code;
  const today = kstDate(now);
  let history = await getHistory();
  if (history.areaCode !== code) history = mergeArea(history, {}, code);
  const needsRecent = history.areaUpdatedOn !== today;
  if (!needsRecent && !areaBackfillDate(history, now)) return;
  if (history.areaTriedAt && now - history.areaTriedAt < AREA_RETRY_MS) return;
  history = { ...history, areaTriedAt: now };
  await chrome.storage.local.set({ history });
  try {
    if (needsRecent) {
      budget -= 1;
      const daily = parseAreaDaily(await callApi('areaAvgRecentPrice.do', { area: code }, settings.apiKey));
      if (Object.keys(daily).length) history = { ...mergeArea(history, daily, code), areaUpdatedOn: today };
    }
    for (let calls = 0; calls < Math.min(MAX_BACKFILL_CALLS, budget); calls += 1) {
      const date = areaBackfillDate(history, now);
      if (!date) break;
      const daily = parseAreaDaily(await callApi('dateAreaAvgRecentPrice.do', { area: code, date }, settings.apiKey));
      const before = Object.keys(history.area).length;
      history = mergeArea(history, daily, code);
      // 더 오래된 날짜가 오지 않으면 오피넷에 남은 자료가 없는 것으로 보고 그만 채운다.
      if (Object.keys(history.area).length === before) {
        history = { ...history, areaBackfillDone: true };
        break;
      }
    }
  } finally {
    // 그사이 저장된 하루 기록(days)은 살리고 평균만 바꾼다.
    const latest = await getHistory();
    await chrome.storage.local.set({ history: { ...history, days: latest.days } });
  }
}

async function getDetails() {
  const { stationDetails } = await chrome.storage.local.get('stationDetails');
  return { ...emptyDetails(), ...(stationDetails || {}) };
}

// 반경 안 주유소의 상세 정보(전화번호, 세차장·편의점 등). 주유소마다 한 번 받고 90일 뒤에 다시 받는다.
// 하루 한도를 지키려고 한 번에 12곳, 하루 60곳까지만 받고 나머지는 다음 확인으로 미룬다.
async function updateDetails(settings, now) {
  if (!settings.apiKey) return;
  const state = await getState();
  const store = await getDetails();
  const queue = detailQueue(state.roster, store.items, { watched: settings.watched, stations: state.stations, now });
  if (!queue.length) return;
  const { calls } = await chrome.storage.local.get('calls');
  const allowed = detailBudget({
    callsToday: callsToday(calls, now),
    detailsToday: callsToday(store.calls, now),
    perCheck: callsPerCheck(settings),
    now
  });
  const items = { ...store.items };
  let detailCalls = store.calls;
  try {
    for (const id of queue.slice(0, allowed)) {
      const json = await callApi('detailById.do', { id }, settings.apiKey);
      detailCalls = bumpCalls(detailCalls, now);
      items[id] = parseDetail(json, now) || { at: now, missing: true };
    }
  } finally {
    await chrome.storage.local.set({ stationDetails: { items, calls: detailCalls } });
  }
}

function notifyStations(list) {
  const lines = list.slice(0, 4).map(stationEventText);
  if (list.length > 4) lines.push(`외 ${list.length - 4}건`);
  chrome.notifications.create(STATION_NOTIFICATION_ID, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: `주변 주유소 변화 ${list.length}건`,
    message: lines.join('\n'),
    priority: 1
  });
}

async function markStationsSeen() {
  const state = await getState();
  if (state.unseenStations) {
    state.unseenStations = 0;
    await chrome.storage.local.set({ state });
  }
  return {};
}

async function updateBadge(state, settings) {
  if (await isPaused()) {
    await chrome.action.setBadgeText({ text: '중지' });
    await chrome.action.setBadgeBackgroundColor({ color: '#80868b' });
    await chrome.action.setTitle({ title: '주유소 가격 감시: 자동 조회 중지됨' });
    return;
  }
  const badge = badgeInfo(state, settings);
  await chrome.action.setBadgeText({ text: badge.text });
  await chrome.action.setBadgeBackgroundColor({ color: badge.alert ? '#c5221f' : '#5f6368' });
  await chrome.action.setTitle({ title: badge.title });
}

function notify(alerts) {
  const lines = alerts.slice(0, 4).map(eventText);
  if (alerts.length > 4) lines.push(`외 ${alerts.length - 4}건`);
  chrome.notifications.create(NOTIFICATION_ID, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title: `가격 변동 ${alerts.length}건`,
    message: lines.join('\n'),
    priority: 1
  });
}

async function markSeen() {
  const state = await getState();
  if (state.unseen) {
    state.unseen = 0;
    await chrome.storage.local.set({ state });
  }
  await updateBadge(state, await getSettings());
  return {};
}

async function toggleWatch(id) {
  const settings = await getSettings();
  const watched = new Set(settings.watched || []);
  if (watched.has(id)) watched.delete(id);
  else watched.add(id);
  const next = { ...settings, watched: [...watched] };
  await chrome.storage.local.set({ settings: next });
  await updateBadge(await getState(), next);
  return { watched: next.watched };
}

async function searchStation(name, apiKey) {
  const settings = await getSettings();
  settings.apiKey = apiKey ?? settings.apiKey;
  if (!settings.apiKey) throw new Error('API 키를 먼저 저장해 주세요.');
  const json = await callApi('searchByName.do', { osnm: String(name || '').trim() }, settings.apiKey);
  const list = (json.RESULT && json.RESULT.OIL) || [];
  return list.map((raw) => ({
    id: raw.UNI_ID,
    name: String(raw.OS_NM || '').trim(),
    addr: String(raw.NEW_ADR || raw.VAN_ADR || '').trim(),
    sigun: raw.SIGUNCD,
    x: Number(raw.GIS_X_COOR),
    y: Number(raw.GIS_Y_COOR)
  }));
}

async function listAreas(sido, apiKey) {
  const settings = await getSettings();
  settings.apiKey = apiKey ?? settings.apiKey;
  if (!settings.apiKey) throw new Error('API 키를 먼저 저장해 주세요.');
  const json = await callApi('areaCode.do', sido ? { area: sido } : {}, settings.apiKey);
  const list = (json.RESULT && json.RESULT.OIL) || [];
  return list.map((raw) => ({ code: raw.AREA_CD, name: String(raw.AREA_NM || '').trim() }));
}

function describe(error) {
  return error && error.message ? error.message : String(error);
}
