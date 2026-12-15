// lib/monthly-report.js
// Monthly P&L + Earnings Mechanism report.
// Pure: no Express, no brands.json loading. Called from dashboard-server.js.
// All data comes from Reacher's public API v1 via the reacherClient factory
// that dashboard-server.js passes in.

'use strict';

const Anthropic = require('@anthropic-ai/sdk');

// ─── Helpers ──────────────────────────────────────────────────────────────────

const usd = (n, decimals = 0) =>
  n == null ? '—' : (n < 0 ? '-$' : '$') + Math.abs(Number(n)).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
const num = (n) => n == null ? '—' : Number(n).toLocaleString('en-US');
const pct = (n, decimals = 1) => n == null ? '—' : (n * 100).toFixed(decimals) + '%';
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ds = (ms) => new Date(ms).toISOString().slice(0, 10);

// ─── Reacher API fetchers ─────────────────────────────────────────────────────
// Each returns null on failure — callers note the gap but don't abort.

async function fetchPnlSummary(rc, start, end) {
  try {
    const { data } = await rc.get('/pnl/summary', { params: { start_date: start, end_date: end } });
    return data?.data || data || null;
  } catch (e) {
    console.error('[monthly-report] pnl/summary failed:', e.message);
    return null;
  }
}

async function fetchFinanceStatements(rc, start, end) {
  try {
    const { data } = await rc.get('/finance/statements', {
      params: { start_date: start, end_date: end, amounts_fields: 'full' },
    });
    return data?.data || data || null;
  } catch (e) {
    console.error('[monthly-report] finance/statements failed:', e.message);
    return null;
  }
}

async function fetchStatementTransactions(rc, statementId) {
  try {
    const { data } = await rc.get('/finance/statement_transactions', {
      params: { statement_id: statementId, amounts_fields: 'full' },
    });
    return data?.data || data || null;
  } catch (e) {
    console.error('[monthly-report] statement_transactions failed:', e.message);
    return null;
  }
}

async function fetchShopChannels(rc, start, end) {
  try {
    const { data } = await rc.get('/sc/shop/performance/channels', {
      params: { start_date: start, end_date: end },
    });
    return data?.data || data || null;
  } catch (e) {
    console.error('[monthly-report] sc/shop/performance/channels failed:', e.message);
    return null;
  }
}

async function fetchSamplesMetrics(rc, start, end) {
  try {
    const { data } = await rc.get('/samples/metrics', { params: { start_date: start, end_date: end } });
    return data?.data || data || null;
  } catch (e) {
    console.error('[monthly-report] samples/metrics failed:', e.message);
    return null;
  }
}

async function fetchSamplesPostRate(rc, start, end) {
  try {
    const { data } = await rc.get('/samples/post_rate', { params: { start_date: start, end_date: end } });
    return data?.data || data || null;
  } catch (e) {
    console.error('[monthly-report] samples/post_rate failed:', e.message);
    return null;
  }
}

async function fetchCampaigns(rc) {
  try {
    const { data } = await rc.get('/campaigns', { params: { page: 1, page_size: 100 } });
    return data?.data || data?.campaigns || data || [];
  } catch (e) {
    console.error('[monthly-report] campaigns fetch failed:', e.message);
    return [];
  }
}

async function fetchCampaignDetail(rc, campaignId) {
  try {
    const { data } = await rc.get(`/campaigns/${campaignId}`);
    return data?.data || data || null;
  } catch (e) {
    console.error(`[monthly-report] campaign ${campaignId} detail failed:`, e.message);
    return null;
  }
}

async function fetchCampaignCreators(rc, campaignId) {
  try {
    const { data } = await rc.get(`/campaigns/${campaignId}/creators`, {
      params: { page: 1, page_size: 200 },
    });
    return data?.data || data?.creators || data || [];
  } catch (e) {
    console.error(`[monthly-report] campaign ${campaignId} creators failed:`, e.message);
    return [];
  }
}

async function fetchCampaignContent(rc, campaignId, start, end) {
  try {
    const { data } = await rc.get(`/campaigns/${campaignId}/content`, {
      params: { start_date: start, end_date: end, page: 1, page_size: 200 },
    });
    return data?.data || data?.content || data || [];
  } catch (e) {
    console.error(`[monthly-report] campaign ${campaignId} content failed:`, e.message);
    return [];
  }
}

async function fetchCampaignPaymentsDeposits(rc, campaignId) {
  try {
    const { data } = await rc.get(`/campaigns/${campaignId}/payments/deposits`);
    return data?.data || data || null;
  } catch (e) {
    console.error(`[monthly-report] campaign ${campaignId} deposits failed:`, e.message);
    return null;
  }
}

async function fetchCampaignPaymentsWallet(rc, campaignId) {
  try {
    const { data } = await rc.get(`/campaigns/${campaignId}/payments/wallet_balance`);
    return data?.data || data || null;
  } catch (e) {
    console.error(`[monthly-report] campaign ${campaignId} wallet failed:`, e.message);
    return null;
  }
}

async function fetchCampaignPaymentsHistory(rc, campaignId) {
  try {
    const { data } = await rc.get(`/campaigns/${campaignId}/payments/history`);
    return data?.data || data || [];
  } catch (e) {
    console.error(`[monthly-report] campaign ${campaignId} payment history failed:`, e.message);
    return [];
  }
}

async function fetchCreatorVideos(rc, handle, start, end) {
  try {
    const { data } = await rc.get('/videos/performance', {
      params: { creator_handle: handle, start_date: start, end_date: end, page: 1, page_size: 200 },
    });
    return data?.data || data?.videos || data || [];
  } catch (e) {
    console.error(`[monthly-report] videos/performance for @${handle} failed:`, e.message);
    return [];
  }
}

// ─── Section A — P&L ─────────────────────────────────────────────────────────

function buildPnlContext(pnlSummary, statements, brandCfg) {
  // Pull fee/revenue lines from statement data (most authoritative source)
  const stmt = statements && statements[0]; // most recent statement in window
  const txns = stmt?.transactions || [];
  const field = (name) => {
    const t = txns.find(t => t.type === name || t.field === name);
    return t ? parseFloat(t.amount || t.value || 0) : 0;
  };

  const gmv           = parseFloat(pnlSummary?.gmv || pnlSummary?.total_gmv || 0);
  const referralFee   = field('fee_referral_fee_amount')   || parseFloat(pnlSummary?.referral_fee || 0);
  const processingFee = field('fee_transaction_fee_amount') + field('fee_credit_card_handling_fee_amount');
  const sellerDiscount = field('rev_seller_discount_amount') + field('supp_seller_cofunded_discount_amount');
  const creatorCommission = field('fee_affiliate_commission_amount') + field('fee_affiliate_ads_commission_amount');
  const shippingCost  = parseFloat(pnlSummary?.shipping_cost || 0);

  const ordersCount   = parseFloat(pnlSummary?.orders || 0);
  const cogsPerOrder  = brandCfg?.cogs ?? null;
  const cogsTotal     = cogsPerOrder != null && ordersCount > 0
    ? ordersCount * cogsPerOrder
    : null;

  const contribution  = gmv - referralFee - processingFee - sellerDiscount - creatorCommission - shippingCost - (cogsTotal || 0);

  return {
    gmv,
    orders: ordersCount,
    referralFee,
    processingFee,
    sellerDiscount,
    creatorCommission,
    shippingCost,
    cogs: cogsTotal,
    cogsEstimated: cogsPerOrder != null,
    contribution,
    hasStatements: !!stmt,
  };
}

function renderPnlSection(pnl, creatorSpendTotal, samplesSection, brandCfg) {
  const ccFeeBase   = brandCfg?.ccFee?.base ?? 0;
  const ccFeeGmv    = brandCfg?.ccFee?.pct  ?? 0;
  const ccFee       = ccFeeBase + (pnl.gmv || 0) * ccFeeGmv;
  const samplesCost = samplesSection?.totalCost ?? 0;
  const netProfit   = (pnl.contribution || 0) - (creatorSpendTotal || 0) - samplesCost - ccFee;

  const row = (label, value, indent, note) => `
    <tr class="${value < 0 ? 'neg' : ''}">
      <td style="padding-left:${indent ? '20px' : '0'}">${esc(label)}</td>
      <td class="val">${value == null ? '—' : usd(value)}</td>
      ${note ? `<td class="note-col">${esc(note)}</td>` : '<td></td>'}
    </tr>`;
  const divider = (label) => `<tr class="divider"><td colspan="3">${esc(label)}</td></tr>`;
  const total = (label, value, cls) => `
    <tr class="total ${cls||''}">
      <td>${esc(label)}</td>
      <td class="val">${value == null ? '—' : usd(value)}</td>
      <td></td>
    </tr>`;

  return `
<section class="report-section">
  <h2>A. Monthly P&amp;L (cash basis)</h2>
  <p class="note">Sales tax excluded — TikTok collects and remits (net zero). Creator spend booked on cash-out date.</p>
  <table class="pnl-table">
    <thead><tr><th>Line</th><th>Amount</th><th></th></tr></thead>
    <tbody>
      ${row('Gross GMV', pnl.gmv)}
      ${divider('TikTok fees')}
      ${row('TikTok referral fee (6%)', -pnl.referralFee, true)}
      ${row('Payment processing', pnl.processingFee === 0 ? 0 : -pnl.processingFee, true, pnl.processingFee === 0 ? 'Included in referral fee (US)' : '')}
      ${divider('Promotions')}
      ${row('Seller-funded discounts', pnl.sellerDiscount ? -pnl.sellerDiscount : 0, true)}
      ${divider('Creator costs')}
      ${row('Creator commissions (affiliate)', -pnl.creatorCommission, true)}
      ${divider('Logistics')}
      ${row('Shipping', pnl.shippingCost ? -pnl.shippingCost : 0, true)}
      ${divider('Product')}
      ${row('Product cost (COGS)', pnl.cogs != null ? -pnl.cogs : null, true, pnl.cogs != null ? (pnl.cogsEstimated ? 'estimated' : '') : 'not configured')}
      ${total('Contribution', pnl.contribution, pnl.contribution < 0 ? 'neg' : '')}
      ${divider('Creator investment (cash out)')}
      ${row('Creator spend — Reacher + direct', creatorSpendTotal != null ? -creatorSpendTotal : null, true)}
      ${row('Samples cost', samplesCost ? -samplesCost : 0, true, samplesSection?.count != null ? `${samplesSection.count} units` : '')}
      ${row('Cult Content fee', -ccFee, true, ccFeeBase ? `$${ccFeeBase.toLocaleString()} + ${(ccFeeGmv*100).toFixed(1)}% of GMV` : '')}
      ${total('Net profit (loss)', netProfit, netProfit < 0 ? 'neg' : 'pos')}
    </tbody>
  </table>
  <p class="note">Before income tax. Cumulative tracking coming in a future build.</p>
</section>`;
}

// ─── Section B — Earnings by creator group ───────────────────────────────────

async function buildCreatorGroupsContext(rc, campaigns, brandCfg, start, end) {
  const groups    = brandCfg?.creatorGroups || [];
  const manualSpend = brandCfg?.manualCreatorSpend || [];

  // Map campaignId → campaign detail + creators + content
  const campaignCache = {};
  const allCampaignIds = [...new Set(groups.flatMap(g => g.campaignIds || []))];
  await Promise.all(allCampaignIds.map(async (id) => {
    const [detail, creators, content] = await Promise.all([
      fetchCampaignDetail(rc, id),
      fetchCampaignCreators(rc, id),
      fetchCampaignContent(rc, id, start, end),
    ]);
    campaignCache[id] = { detail, creators, content };
  }));

  // Also fetch creators' video perf for handles configured in agency groups
  const agencyHandles = groups.filter(g => g.type === 'agency').flatMap(g => g.handles || []);
  const handleVidCache = {};
  await Promise.all(agencyHandles.map(async (h) => {
    handleVidCache[h] = await fetchCreatorVideos(rc, h, start, end);
  }));

  const result = [];
  const usedHandles = new Set();

  for (const g of groups) {
    if (g.type === 'retainer') {
      // Each campaignId is one creator's retainer campaign → one row
      for (const cid of (g.campaignIds || [])) {
        const { detail, creators, content } = campaignCache[cid] || {};
        const creator  = creators?.[0];
        const handle   = creator?.handle || creator?.creator_handle || `campaign-${cid}`;
        usedHandles.add(handle);
        const postsTarget = detail?.pricing?.posts || detail?.content_target || 5;
        const payPerPost  = detail?.pricing?.payment_per_creator || null;
        const totalDeal   = payPerPost != null && postsTarget ? payPerPost * postsTarget : null;
        const videos      = (content || []).filter(v => v.creator_handle === handle || !v.creator_handle);
        const videoCount  = videos.length;
        const totalViews  = videos.reduce((s, v) => s + (v.views || v.play_count || 0), 0);
        const avgViews    = videoCount > 0 ? Math.round(totalViews / videoCount) : null;
        const orders      = videos.reduce((s, v) => s + (v.orders || 0), 0);
        const gmv         = videos.reduce((s, v) => s + parseFloat(v.gmv || 0), 0);
        const joined      = !!(creator && creator.status !== 'invited' && creator.status !== 'pending');

        result.push({
          type:        'retainer',
          groupName:   g.name || `Retainer (${cid})`,
          campaignId:  cid,
          handle,
          joined,
          deal:        totalDeal,
          payPerPost,
          postsTarget,
          videoCount,
          avgViews,
          orders,
          gmv,
        });
      }
    } else if (g.type === 'challenge') {
      // All campaigns aggregated as a group
      let totalCreatorsJoined = 0, totalPosted = 0, totalVideos = 0;
      let totalViews = 0, totalOrders = 0, totalGmv = 0;
      let totalSpend = 0;
      for (const cid of (g.campaignIds || [])) {
        const { detail, creators, content } = campaignCache[cid] || {};
        const joined  = (creators || []).filter(c => c.status !== 'invited' && c.status !== 'pending').length;
        const posted  = (creators || []).filter(c => c.status === 'posted' || c.videos_count > 0).length;
        totalCreatorsJoined += joined;
        totalPosted   += posted;
        totalVideos   += (content || []).length;
        totalViews    += (content || []).reduce((s, v) => s + (v.views || v.play_count || 0), 0);
        totalOrders   += (content || []).reduce((s, v) => s + (v.orders || 0), 0);
        totalGmv      += (content || []).reduce((s, v) => s + parseFloat(v.gmv || 0), 0);
        totalSpend    += parseFloat(detail?.total_spend || detail?.budget || 0);
        (creators || []).forEach(c => usedHandles.add(c.handle || c.creator_handle));
      }
      result.push({
        type:            'challenge',
        groupName:       g.name,
        campaignIds:     g.campaignIds,
        creatorsJoined:  totalCreatorsJoined,
        creatorsPosted:  totalPosted,
        videoCount:      totalVideos,
        totalViews,
        orders:          totalOrders,
        gmv:             totalGmv,
        spend:           totalSpend,
      });
    } else if (g.type === 'agency') {
      const handleRows = [];
      for (const h of (g.handles || [])) {
        usedHandles.add(h);
        const vids = handleVidCache[h] || [];
        const orders = vids.reduce((s, v) => s + (v.orders || 0), 0);
        const gmv    = vids.reduce((s, v) => s + parseFloat(v.gmv || 0), 0);
        const views  = vids.reduce((s, v) => s + (v.views || v.play_count || 0), 0);
        handleRows.push({ handle: h, videoCount: vids.length, views, orders, gmv });
      }
      const manualTotal = manualSpend
        .filter(m => m.group === g.name)
        .reduce((s, m) => s + (m.amount || 0), 0);
      result.push({
        type:       'agency',
        groupName:  g.name,
        handles:    handleRows,
        spend:      manualTotal,
      });
    } else if (g.type === 'brand') {
      for (const h of (g.handles || [])) {
        usedHandles.add(h);
        const vids = await fetchCreatorVideos(rc, h, start, end);
        result.push({
          type:      'brand',
          groupName: g.name || h,
          handle:    h,
          videoCount: vids.length,
          orders:    vids.reduce((s, v) => s + (v.orders || 0), 0),
          gmv:       vids.reduce((s, v) => s + parseFloat(v.gmv || 0), 0),
        });
      }
    }
  }

  // Add unmatched manual spend as an extra line
  const unattributedManual = manualSpend
    .filter(m => !groups.some(g => g.name === m.group))
    .reduce((s, m) => s + (m.amount || 0), 0);

  // Open sampling — everything not in a group
  result.push({
    type:      'open-sampling',
    groupName: 'Open sampling',
    // We don't have a quick way to list all unknown-handle videos, so leave as null to show gap
    videoCount: null,
    orders: null,
    gmv: null,
  });

  // Total creator spend = sum of retainer deals delivered + challenge spend + agency manual spend + direct manual
  const retainerSpend = result
    .filter(r => r.type === 'retainer' && r.joined && r.deal != null)
    .reduce((s, r) => s + (r.deal || 0), 0);
  const challengeSpend = result
    .filter(r => r.type === 'challenge')
    .reduce((s, r) => s + (r.spend || 0), 0);
  const agencySpend = result
    .filter(r => r.type === 'agency')
    .reduce((s, r) => s + (r.spend || 0), 0);
  const directManual = manualSpend
    .filter(m => !m.group || !groups.some(g => g.name === m.group))
    .reduce((s, m) => s + (m.amount || 0), 0);

  const totalCreatorSpend = retainerSpend + challengeSpend + agencySpend + directManual + unattributedManual;

  return { groups: result, totalCreatorSpend };
}

function renderCreatorGroupsSection(groups) {
  const rows = groups.map(g => {
    if (g.type === 'retainer') {
      if (!g.joined) {
        return `<tr class="not-joined"><td>@${esc(g.handle)}</td><td colspan="6" class="dimmed">Not yet joined</td></tr>`;
      }
      return `<tr>
        <td>@${esc(g.handle)}<span class="badge-type">retainer</span></td>
        <td>${g.payPerPost != null ? usd(g.payPerPost) + ' × ' + g.postsTarget + ' posts' : '—'}</td>
        <td>${g.videoCount}/${g.postsTarget || '?'}</td>
        <td>${g.avgViews != null ? num(g.avgViews) : '—'}</td>
        <td>${g.orders != null ? num(g.orders) : '—'}</td>
        <td>${usd(g.gmv)}</td>
        <td>${g.deal != null ? usd(g.deal) : '—'}</td>
      </tr>`;
    }
    if (g.type === 'challenge') {
      return `<tr>
        <td>${esc(g.groupName)}<span class="badge-type">challenge</span></td>
        <td>${g.creatorsJoined} joined / ${g.creatorsPosted} posted</td>
        <td>${g.videoCount}</td>
        <td>${num(g.totalViews)}</td>
        <td>${num(g.orders)}</td>
        <td>${usd(g.gmv)}</td>
        <td>${g.spend > 0 ? usd(g.spend) : '—'}</td>
      </tr>`;
    }
    if (g.type === 'agency') {
      const handleSummary = g.handles.map(h =>
        `<tr class="sub"><td class="indent">@${esc(h.handle)}</td><td></td><td>${h.videoCount}</td><td>${num(h.views)}</td><td>${num(h.orders)}</td><td>${usd(h.gmv)}</td><td></td></tr>`
      ).join('');
      return `<tr class="group-header">
        <td>${esc(g.groupName)}<span class="badge-type">agency</span></td>
        <td colspan="5">${g.handles.length} creators</td>
        <td>${g.spend > 0 ? usd(g.spend) : '—'}</td>
      </tr>${handleSummary}`;
    }
    if (g.type === 'open-sampling') {
      return `<tr class="dimmed">
        <td>${esc(g.groupName)}</td>
        <td></td>
        <td>${g.videoCount != null ? g.videoCount : '—'}</td>
        <td>—</td>
        <td>${g.orders != null ? num(g.orders) : '—'}</td>
        <td>${g.gmv != null ? usd(g.gmv) : '—'}</td>
        <td>—</td>
      </tr>`;
    }
    return '';
  }).join('');

  return `
<section class="report-section">
  <h2>B. Earnings by creator group</h2>
  <table class="creator-table">
    <thead>
      <tr>
        <th>Creator / group</th>
        <th>Deal</th>
        <th>Videos</th>
        <th>Avg views</th>
        <th>Orders</th>
        <th>GMV</th>
        <th>Spend</th>
      </tr>
    </thead>
    <tbody>${rows || '<tr><td colspan="7" class="dimmed">No creator groups configured — all activity shows as open sampling</td></tr>'}</tbody>
  </table>
</section>`;
}

// ─── Section C — Samples ─────────────────────────────────────────────────────

function buildSamplesContext(samplesMetrics, samplesPostRate, brandCfg) {
  const m = samplesMetrics || {};
  const r = samplesPostRate || {};

  const requested  = m.requested   ?? m.total_requested ?? null;
  const shipped    = m.shipped      ?? m.total_shipped   ?? null;
  const posted     = m.posted       ?? r.posted          ?? null;
  const pending    = m.pending      ?? null;
  const unfulfilled = m.unfulfilled ?? null;
  const count      = shipped || requested;

  const cogs = brandCfg?.cogs ?? null;
  const shipEstimate = brandCfg?.shipPerOrder ?? 0;
  const costPerSample = cogs != null ? cogs + shipEstimate : null;
  const totalCost     = count != null && costPerSample != null ? count * costPerSample : null;

  const videosPerSample = (posted != null && count != null && count > 0)
    ? (posted / count).toFixed(2)
    : null;

  return { requested, shipped, posted, pending, unfulfilled, count, costPerSample, totalCost, videosPerSample };
}

function renderSamplesSection(s) {
  const stat = (label, value) => `<div class="stat-mini"><div class="stat-label">${esc(label)}</div><div class="stat-val">${value ?? '—'}</div></div>`;
  return `
<section class="report-section">
  <h2>C. Samples</h2>
  <div class="stats-row">
    ${stat('Requested', s.requested != null ? num(s.requested) : null)}
    ${stat('Shipped', s.shipped != null ? num(s.shipped) : null)}
    ${stat('Posted', s.posted != null ? num(s.posted) : null)}
    ${stat('Pending', s.pending != null ? num(s.pending) : null)}
    ${stat('Unfulfilled', s.unfulfilled != null ? num(s.unfulfilled) : null)}
    ${stat('Videos/sample', s.videosPerSample)}
    ${stat('Cost/sample', s.costPerSample != null ? usd(s.costPerSample, 2) : null)}
    ${stat('Total sample cost', s.totalCost != null ? usd(s.totalCost) : null)}
  </div>
  ${s.costPerSample == null ? '<p class="note">Configure COGS in brand settings to see sample cost.</p>' : ''}
</section>`;
}

// ─── Section D — Full funnel ──────────────────────────────────────────────────

function buildFunnelContext(shopChannels, pnlSummary, brandCfg) {
  // Affiliate-video channel is what we care about for creator funnel
  const ch = (shopChannels || []).find(c =>
    c.channel_type === 'affiliate_video' || c.channel_type === 'creator_video' || c.channel === 'affiliate_video'
  ) || (shopChannels && shopChannels[0]) || {};

  const videos     = ch.video_count   ?? null;
  const views      = ch.views         ?? ch.play_count ?? null;
  const impressions = ch.impressions  ?? null;
  const clicks     = ch.clicks        ?? null;
  const ordersRaw  = ch.orders != null ? ch.orders : parseFloat(pnlSummary?.orders || 0);
  const orders     = ordersRaw || null;
  const gmvRaw     = ch.gmv != null ? ch.gmv : parseFloat(pnlSummary?.gmv || 0);
  const gmv        = gmvRaw || null;

  const ft = brandCfg?.funnelTarget || {};
  const price = brandCfg?.price || null;

  // Rates
  const impPerView   = (impressions != null && views) ? impressions / views : null;
  const ctr          = (clicks != null && impressions) ? clicks / impressions : null;
  const cvr          = (orders != null && clicks) ? orders / clicks : null;

  // Break-even rate per 1,000 views
  const beImpPerView = ft.impPerView || null;
  const beCtr        = ft.ctr || null;
  const beCvr        = ft.cvr || null;
  const beRate       = (price && beImpPerView && beCtr && beCvr)
    ? beImpPerView * beCtr * beCvr * price * 1000
    : null;
  const actualRate   = (gmv && views) ? (gmv / views) * 1000 : null;

  // Gap analysis — find worst step vs target
  const gaps = [];
  if (beImpPerView && impPerView != null) gaps.push({ step: 'impressions per view', actual: impPerView, target: beImpPerView, gap: impPerView - beImpPerView });
  if (beCtr && ctr != null)              gaps.push({ step: 'click-through rate',    actual: ctr,        target: beCtr,        gap: ctr - beCtr });
  if (beCvr && cvr != null)              gaps.push({ step: 'conversion rate',        actual: cvr,        target: beCvr,        gap: cvr - beCvr });
  const worstGap = gaps.length ? gaps.reduce((a, b) => (a.gap < b.gap ? a : b)) : null;

  return { videos, views, impressions, clicks, orders, gmv, impPerView, ctr, cvr, beRate, actualRate, worstGap, ft };
}

function renderFunnelSection(f) {
  const step = (label, value, fmt, target, actual) => {
    const ok = target == null || actual == null || actual >= target;
    return `<tr class="${ok ? '' : 'gap'}">
      <td>${esc(label)}</td>
      <td class="val">${fmt(value)}</td>
      <td class="target">${target != null ? fmt(target) : '—'}</td>
      <td class="gap-cell">${!ok ? '▼ ' + fmt(Math.abs(actual - target)) + ' below target' : '✓'}</td>
    </tr>`;
  };

  return `
<section class="report-section">
  <h2>D. Full funnel vs break-even</h2>
  <table class="funnel-table">
    <thead><tr><th>Step</th><th>Actual</th><th>Target</th><th>Gap</th></tr></thead>
    <tbody>
      ${step('Videos', f.videos, num, null, null)}
      ${step('Views', f.views, num, null, null)}
      ${step('Impressions per view', f.impPerView, v => v != null ? (v * 100).toFixed(2) + '%' : '—', f.ft.impPerView, f.impPerView)}
      ${step('CTR (imp → click)', f.ctr, pct, f.ft.ctr, f.ctr)}
      ${step('CVR (click → order)', f.cvr, pct, f.ft.cvr, f.cvr)}
      ${step('Orders', f.orders, num, null, null)}
      ${step('GMV', f.gmv, v => usd(v), null, null)}
      ${step('Revenue per 1,000 views', f.actualRate, v => v != null ? usd(v, 2) : '—', f.beRate, f.actualRate)}
    </tbody>
  </table>
  ${f.worstGap ? `<div class="fix-first">🔍 <strong>What to fix first:</strong> ${esc(f.worstGap.step)} is furthest below target (${pct(f.worstGap.actual)} vs ${pct(f.worstGap.target)} target)</div>` : ''}
  ${f.beRate ? `<p class="note">Break-even rate: ${usd(f.beRate, 2)}/1,000 views</p>` : '<p class="note">Configure funnelTarget in brand settings to see break-even analysis.</p>'}
</section>`;
}

// ─── Section E — Narrative ───────────────────────────────────────────────────

async function generateMonthlyNarrative(context) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  try {
    const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const summary = {
      pnl: {
        gmv: context.pnl?.gmv,
        netProfit: context.netProfit,
        creatorSpend: context.totalCreatorSpend,
        contribution: context.pnl?.contribution,
      },
      topCreatorGroup: context.creatorGroups?.groups?.find(g => g.gmv > 0 || g.type === 'challenge'),
      funnel: {
        worstGap: context.funnel?.worstGap?.step,
        actualRate: context.funnel?.actualRate,
        beRate: context.funnel?.beRate,
      },
      samples: {
        count: context.samples?.count,
        postRate: context.samples?.videosPerSample,
      },
    };

    const msg = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 400,
      system: `You write a 3-5 sentence narrative for a monthly TikTok Shop client report.
RULES (do not break these):
- Only reference numbers that appear in the JSON provided. Never invent or round differently.
- If a figure is null, omit it rather than guessing.
- Be direct and honest. Do not spin losses as positives.
- Call out the single biggest lever to pull based on the funnel gap.
- No greeting or sign-off. Just the analysis.`,
      messages: [{
        role: 'user',
        content: `Client: ${context.brandName}
Period: ${context.start} to ${context.end}

Data:
${JSON.stringify(summary, null, 2)}`,
      }],
    });
    return msg.content?.[0]?.text || null;
  } catch (e) {
    console.error('[monthly-report] narrative failed:', e.message);
    return null;
  }
}

// ─── Full HTML render ─────────────────────────────────────────────────────────

function renderMonthlyReportHTML(context) {
  const { brandName, start, end, pnl, creatorGroups, samples, funnel, totalCreatorSpend, netProfit, narrative } = context;

  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(brandName)} — Monthly Report</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d0d14;color:#e2e8f0;min-height:100vh;padding:0}
.report-header{background:rgba(255,255,255,.03);border-bottom:1px solid rgba(255,255,255,.08);padding:28px 32px}
.report-header h1{font-size:1.5rem;font-weight:800;margin-bottom:4px}
.report-header .sub{color:#94a3b8;font-size:.85rem}
.hero{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;padding:24px 32px;background:rgba(255,255,255,.01);border-bottom:1px solid rgba(255,255,255,.06)}
.hero-stat{background:rgba(255,255,255,.04);border-radius:10px;padding:16px}
.hero-stat .label{font-size:.72rem;text-transform:uppercase;letter-spacing:.06em;color:#64748b;margin-bottom:6px}
.hero-stat .value{font-size:1.6rem;font-weight:800}
.hero-stat .value.neg{color:#f87171}
.hero-stat .value.pos{color:#4ade80}
.report-body{max-width:900px;margin:0 auto;padding:32px}
.report-section{margin-bottom:40px}
.report-section h2{font-size:1rem;font-weight:700;margin-bottom:14px;color:#cbd5e1;border-bottom:1px solid rgba(255,255,255,.07);padding-bottom:8px}
.narrative-box{background:rgba(255,255,255,.04);border-left:3px solid #a855f7;padding:14px 18px;margin-bottom:32px;font-size:.9rem;line-height:1.65;color:#cbd5e1}
/* P&L table */
.pnl-table{width:100%;border-collapse:collapse;font-size:.85rem}
.pnl-table th{text-align:left;color:#64748b;font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;padding:6px 0;border-bottom:1px solid rgba(255,255,255,.07)}
.pnl-table td{padding:5px 4px;border-bottom:1px solid rgba(255,255,255,.04)}
.pnl-table .val{text-align:right;font-variant-numeric:tabular-nums;font-weight:600}
.pnl-table .note-col{font-size:.75rem;color:#64748b;padding-left:12px}
.pnl-table .divider td{color:#64748b;font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;padding-top:10px;padding-bottom:2px;border-bottom:none}
.pnl-table .total td{font-weight:800;font-size:.95rem;border-top:2px solid rgba(255,255,255,.12);border-bottom:2px solid rgba(255,255,255,.12);padding:7px 4px}
.pnl-table .total.neg td{color:#f87171}
.pnl-table .total.pos td{color:#4ade80}
.pnl-table tr.neg td{color:#f87171}
/* Creator table */
.creator-table{width:100%;border-collapse:collapse;font-size:.82rem}
.creator-table th{text-align:left;color:#64748b;font-size:.7rem;text-transform:uppercase;letter-spacing:.04em;padding:5px 0;border-bottom:1px solid rgba(255,255,255,.07)}
.creator-table td{padding:5px 6px;border-bottom:1px solid rgba(255,255,255,.04)}
.creator-table .not-joined td{color:#64748b;font-style:italic}
.creator-table .group-header td{font-weight:700;padding-top:10px}
.creator-table .sub td{color:#94a3b8}
.creator-table .indent{padding-left:20px}
.creator-table .dimmed td{color:#64748b}
.badge-type{margin-left:6px;font-size:.65rem;background:rgba(168,85,247,.2);color:#a855f7;padding:1px 6px;border-radius:4px;text-transform:uppercase}
/* Stats row (samples) */
.stats-row{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.stat-mini{background:rgba(255,255,255,.03);border-radius:8px;padding:12px}
.stat-label{font-size:.7rem;text-transform:uppercase;letter-spacing:.04em;color:#64748b;margin-bottom:4px}
.stat-val{font-size:1.1rem;font-weight:700}
/* Funnel table */
.funnel-table{width:100%;border-collapse:collapse;font-size:.85rem}
.funnel-table th{text-align:left;color:#64748b;font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;padding:6px 0;border-bottom:1px solid rgba(255,255,255,.07)}
.funnel-table td{padding:5px 4px;border-bottom:1px solid rgba(255,255,255,.04)}
.funnel-table .val{text-align:right;font-weight:600}
.funnel-table .target{text-align:right;color:#64748b}
.funnel-table .gap-cell{font-size:.8rem;color:#f59e0b}
.funnel-table tr.gap .gap-cell{color:#f87171}
.funnel-table tr.gap td:first-child{color:#f87171}
.fix-first{background:rgba(248,113,113,.08);border:1px solid rgba(248,113,113,.2);border-radius:8px;padding:12px 16px;margin-top:14px;font-size:.88rem}
.note{font-size:.75rem;color:#64748b;margin-top:8px}
@media(max-width:600px){.hero{grid-template-columns:1fr 1fr}.stats-row{grid-template-columns:1fr 1fr}}
</style>
</head><body>
<div class="report-header">
  <h1>${esc(brandName)} — Monthly Report</h1>
  <div class="sub">${esc(start)} – ${esc(end)}</div>
</div>
<div class="hero">
  <div class="hero-stat">
    <div class="label">GMV</div>
    <div class="value">${pnl?.gmv != null ? usd(pnl.gmv) : '—'}</div>
  </div>
  <div class="hero-stat">
    <div class="label">Creator spend</div>
    <div class="value">${totalCreatorSpend != null ? usd(totalCreatorSpend) : '—'}</div>
  </div>
  <div class="hero-stat">
    <div class="label">Samples</div>
    <div class="value">${samples?.count != null ? num(samples.count) : '—'}</div>
  </div>
  <div class="hero-stat">
    <div class="label">Net profit</div>
    <div class="value ${netProfit < 0 ? 'neg' : 'pos'}">${netProfit != null ? usd(netProfit) : '—'}</div>
  </div>
</div>
<div class="report-body">
  ${narrative ? `<div class="narrative-box">${esc(narrative)}</div>` : ''}
  ${renderPnlSection(pnl, totalCreatorSpend, samples, context.brandCfg)}
  ${renderCreatorGroupsSection(creatorGroups?.groups || [])}
  ${renderSamplesSection(samples)}
  ${renderFunnelSection(funnel)}
</div>
</body></html>`;
}

// ─── Orchestrator ─────────────────────────────────────────────────────────────

// brandCfg shape: { price, cogs, shipPerOrder, commissionRate, ccFee, creatorGroups, manualCreatorSpend, funnelTarget }
async function generateMonthlyReport(brandId, brandName, shopId, start, end, brandCfg, reacherClientFactory) {
  const rc = reacherClientFactory(shopId);

  // Fetch everything in parallel (grouped by dependency)
  const [pnlSummaryRaw, statementsRaw, shopChannelsRaw, samplesMetricsRaw, samplesPostRateRaw, campaigns] =
    await Promise.all([
      fetchPnlSummary(rc, start, end),
      fetchFinanceStatements(rc, start, end),
      fetchShopChannels(rc, start, end),
      fetchSamplesMetrics(rc, start, end),
      fetchSamplesPostRate(rc, start, end),
      fetchCampaigns(rc),
    ]);

  // Build section contexts
  const pnl = buildPnlContext(pnlSummaryRaw, statementsRaw, brandCfg);
  const samples = buildSamplesContext(samplesMetricsRaw, samplesPostRateRaw, brandCfg);
  const funnel = buildFunnelContext(shopChannelsRaw, pnlSummaryRaw, brandCfg);
  const creatorGroups = await buildCreatorGroupsContext(rc, campaigns, brandCfg, start, end);

  const totalCreatorSpend = creatorGroups.totalCreatorSpend;
  const ccFee = (brandCfg?.ccFee?.base || 0) + (pnl.gmv || 0) * (brandCfg?.ccFee?.pct || 0);
  const netProfit = (pnl.contribution || 0) - (totalCreatorSpend || 0) - (samples.totalCost || 0) - ccFee;

  const context = {
    brandId, brandName, shopId, start, end, brandCfg,
    pnl, samples, funnel, creatorGroups, totalCreatorSpend, netProfit,
  };

  context.narrative = await generateMonthlyNarrative(context);
  context.html      = renderMonthlyReportHTML(context);

  return context;
}

module.exports = { generateMonthlyReport, renderMonthlyReportHTML };
