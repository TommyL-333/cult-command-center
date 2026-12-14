// Creator rate lookup for the public creative brief pages.
// A creator types their TikTok handle; we look them up on FastMoss and price a
// 7-video series with the Cult Content formula:
//   7 × (15% × GMV per product video + $0.01 × average views)
//
// Every lookup costs FastMoss credits (creator_search 1 + creator_profile_overview 2),
// so results are cached on disk and new lookups are capped per day.

const fs = require('fs');
const path = require('path');

const FASTMOSS_URL = 'https://mcp.fastmoss.com/mcp';
const COMMISSION = 0.15;     // earnings value
const PER_VIEW = 0.01;       // exposure value ($10 CPM)
const VIDEOS = 7;
const LOW_DATA_VIDEOS = 30;  // under this many product videos, rate gets a manual check
const CACHE_DAYS = 14;       // found creators
const MISS_CACHE_DAYS = 2;   // handles FastMoss doesn't track
const ALERT_AT = [50, 25, 10, 0]; // Lark alert when remaining FastMoss credits drop to or below each of these
const DAILY_CAP = parseInt(process.env.CREATOR_RATE_DAILY_CAP || '25', 10); // new FastMoss lookups per day

function createCreatorRate({ dataDir, apiKey, alert }) {
  const cacheFile = path.join(dataDir, 'creator-rate-cache.json');
  let store = { cache: {}, day: '', used: 0, credits: null, alerted: [] };
  try { store = { ...store, ...JSON.parse(fs.readFileSync(cacheFile, 'utf8')) }; } catch (_) {}
  const save = () => { try { fs.writeFileSync(cacheFile, JSON.stringify(store)); } catch (e) { console.error('[creator-rate] cache write failed', e.message); } };
  const inflight = new Map();

  async function rpc(method, params, session) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + apiKey };
    if (session) headers['Mcp-Session-Id'] = session;
    const r = await fetch(FASTMOSS_URL, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }), signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    const m = text.match(/^data: (.*)$/m);
    const body = m ? JSON.parse(m[1]) : JSON.parse(text);
    if (body.error) throw new Error('FastMoss: ' + (body.error.message || 'error'));
    return { body, session: r.headers.get('mcp-session-id') };
  }
  async function tool(name, args, session) {
    const { body } = await rpc('tools/call', { name, arguments: args }, session);
    const charge = body.result && body.result._meta && body.result._meta.charge;
    if (charge && typeof charge.remaining_credits === 'number') checkCredits(charge.remaining_credits);
    const c = body.result && body.result.content && body.result.content[0];
    if (body.result && body.result.isError) throw new Error('FastMoss: ' + (c ? c.text : 'tool error'));
    return c ? JSON.parse(c.text) : null;
  }

  // Alert once per threshold as credits fall; re-arm after a top-up.
  function checkCredits(left) {
    store.credits = left;
    store.alerted = (store.alerted || []).filter(t => left <= t);
    const hit = ALERT_AT.filter(t => left <= t && !store.alerted.includes(t));
    if (!hit.length) return;
    store.alerted.push(...hit);
    save();
    const perLookup = Math.floor(left / 3);
    const text = left <= 0
      ? '🔴 FastMoss credits are used up. The creator rate lookup on the creative brief is down until you top up: https://www.fastmoss.com'
      : `🟠 FastMoss credits are low: ${left} left (about ${perLookup} new creator lookups on the creative brief). Top up at https://www.fastmoss.com`;
    if (alert) Promise.resolve(alert(text)).catch(e => console.error('[creator-rate] alert failed', e.message));
  }

  async function fetchCreator(handle) {
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cc-portal', version: '1' } });
    const session = init.session;
    const found = await tool('creator_search', { filter: { unique_id: handle } }, session);
    const hit = (found && found.list || []).find(x => (x.creator.unique_id || '').toLowerCase() === handle);
    if (!hit) return { found: false };
    const prof = await tool('creator_profile_overview', { uid: hit.creator.uid }, session);
    const po = prof.performance_overview || {}, pr = prof.profile || {};
    return {
      found: true,
      name: pr.creator_name || hit.creator.nickname || handle,
      avatar: pr.avatar_url || hit.creator.avatar || '',
      followers: hit.creator.follower_count || 0,
      productVideos: po.video_total_count_with_product || 0,
      videoGmv: po.video_gmv || 0,
      avgViews: po.video_avg_play_count || 0,
      medianViews: po.video_median_play_count || 0,
    };
  }

  function price(d) {
    const gmvPerVideo = d.productVideos ? d.videoGmv / d.productVideos : 0;
    const earn = COMMISSION * gmvPerVideo, expo = PER_VIEW * d.avgViews;
    return {
      ...d, gmvPerVideo: Math.round(gmvPerVideo * 100) / 100,
      earn: Math.round(earn * 100) / 100, expo: Math.round(expo * 100) / 100,
      total: Math.round(VIDEOS * (earn + expo)),
      lowData: d.productVideos < LOW_DATA_VIDEOS,
      formula: { commission: COMMISSION, perView: PER_VIEW, videos: VIDEOS },
    };
  }

  // Returns { status, body } for the route to send.
  async function lookup(raw) {
    const handle = String(raw || '').trim().toLowerCase()
      .replace(/^https?:\/\/(www\.)?tiktok\.com\//, '').replace(/^@/, '').replace(/[/?#].*$/, '').replace(/^@/, '');
    if (!/^[a-z0-9._]{2,24}$/.test(handle)) return { status: 400, body: { error: 'Enter a TikTok handle, like @yourname.' } };

    const now = Date.now(), hit = store.cache[handle];
    if (hit && hit.expires > now) return { status: 200, body: { handle, cached: true, asOf: hit.asOf, ...(hit.data.found ? price(hit.data) : { found: false }) } };
    if (!apiKey) return { status: 503, body: { error: 'Rate lookup is not switched on yet.' } };

    const today = new Date().toISOString().slice(0, 10);
    if (store.day !== today) { store.day = today; store.used = 0; }
    if (store.used >= DAILY_CAP) return { status: 429, body: { error: 'We hit today’s lookup limit. Try again tomorrow, or message us for your rate.' } };

    if (!inflight.has(handle)) {
      store.used++;
      inflight.set(handle, fetchCreator(handle).finally(() => inflight.delete(handle)));
    }
    try {
      const data = await inflight.get(handle);
      const asOf = new Date().toISOString().slice(0, 10);
      store.cache[handle] = { data, asOf, expires: now + (data.found ? CACHE_DAYS : MISS_CACHE_DAYS) * 864e5 };
      save();
      return { status: 200, body: { handle, cached: false, asOf, ...(data.found ? price(data) : { found: false }) } };
    } catch (e) {
      console.error('[creator-rate]', handle, e.message);
      return { status: 502, body: { error: 'Couldn’t reach TikTok Shop data right now. Try again in a minute.' } };
    }
  }

  return { lookup };
}

module.exports = { createCreatorRate };
