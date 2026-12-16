'use strict';

// routes/discord-triage.js
// Discord comms triage — surfaces unresolved creator messages for the
// manifest.cultcontent.cc/discord-triage dashboard.
//
// Endpoints:
//   GET  /api/discord-triage/queue      — recent messages needing attention
//   POST /api/discord-triage/respond    — send a reply from the dashboard
//   POST /api/discord-triage/send-tap   — fire a TC invite for a creator

const crypto    = require('crypto');
const replyLog  = require('../lib/discord-reply-log');

const DISCORD_API = 'https://discord.com/api/v10';

// Staff accounts — messages from these are not surfaced as needing attention
const STAFF_USERNAMES = new Set([
  'thlynch3', 'gourab72', 'jenna.alexis15', 'beccabryan',
  'hasanzia31', 'daniel.cultcontent', 'Sisyphus',
]);

// Channel → brand mapping. Only brand-specific channels get a brand pill;
// community channels return brand: null.
const CHANNEL_BRANDS = {
  '1572290375618662450': { id: 'alphaflow',   name: 'AlphaFlow',      shop_id: 13996, product_id: '1729428425587134585', commission: 25 },
  '1537193936614072380': { id: 'elasco',       name: 'Elasco Skincare', shop_id: null,  product_id: null,                 commission: 20 },
};

// All watched channels (must stay in sync with lib/discord-ai-responder.js)
const WATCHED_CHANNELS = [
  { id: '1338942188196859995', name: 'welcome-to-the-cult' },
  { id: '1427257901352878180', name: 'start-here' },
  { id: '1466074373239603416', name: 'creators-start-here' },
  { id: '1200461470530555926', name: 'community-creator-chat' },
  { id: '1427262369792397352', name: 'community-opportunities' },
  { id: '1563270465470992384', name: 'creator-authentic-engagement' },
  { id: '1504070023004688405', name: 'video-drafts-reviews' },
  { id: '1451646899777044602', name: 'creator-wins' },
  { id: '1482429118355345458', name: 'photo-share' },
  { id: '1492126979296596018', name: 'ask-us-anything' },
  { id: '1463613538554876118', name: 'opportunities' },
  { id: '1487092982464380928', name: 'tools-and-links' },
  { id: '1512302726804144158', name: 'ticket-support' },
  { id: '1487089958878449744', name: 'how-tap-campaigns-work' },
  { id: '1487090122058104863', name: 'available-campaigns' },
  { id: '1537193936614072380', name: 'elasco-skincare' },
  { id: '1572290375618662450', name: 'alphaflow' },
  { id: '1430552804581314713', name: 'about-alchemist' },
  { id: '1430563609813061743', name: 'alchemist-announcements' },
  { id: '1425245155627372654', name: 'inner-circle-chat' },
  { id: '1425245238657552384', name: 'alchemist-opportunities' },
  { id: '1427288493444431963', name: 'alchemy-rankings' },
];

// ── Discord REST helper ───────────────────────────────────────────────────────

function discordHeaders() {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) throw new Error('DISCORD_BOT_TOKEN not set');
  return { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' };
}

async function discordFetch(path, opts = {}) {
  const res = await fetch(`${DISCORD_API}${path}`, {
    ...opts,
    headers: { ...discordHeaders(), ...(opts.headers || {}) },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Discord ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function isStaff(msg) {
  const u = msg.author?.username || '';
  // Sisyphus bot has a username like "Sisyphus" with a discriminator
  if (u === 'Sisyphus' || u.startsWith('Sisyphus#')) return true;
  return STAFF_USERNAMES.has(u);
}

function isSisyphusReply(msg) {
  const u = msg.author?.username || '';
  return u === 'Sisyphus' || u.startsWith('Sisyphus#') || msg.author?.bot;
}

// Given a channel's recent messages, determine which creator messages
// have been replied to by Sisyphus (either in-thread or in the reply log).
function annotateReplied(messages) {
  const log = replyLog.getLog();
  // Build set of message IDs that Sisyphus has referenced_message on
  const sisyphusRepliedTo = new Set();
  for (const m of messages) {
    if (isSisyphusReply(m) && m.referenced_message?.id) {
      sisyphusRepliedTo.add(m.referenced_message.id);
    }
  }
  return messages.map(m => ({
    ...m,
    _sisyphus_replied: sisyphusRepliedTo.has(m.id) || !!log[m.id],
  }));
}

// ── Route registration ────────────────────────────────────────────────────────

module.exports = function registerDiscordTriage(app, { requireAuth } = {}) {

  // GET /api/discord-triage/queue
  // Returns recent creator messages across watched channels, annotated with
  // sisyphus_replied status and brand metadata.
  app.get('/api/discord-triage/queue', requireAuth, async (req, res) => {
    const limit    = Math.min(parseInt(req.query.limit  || '25', 10), 50);
    const hours    = Math.min(parseInt(req.query.hours  || '48', 10), 168);
    const cutoff   = new Date(Date.now() - hours * 60 * 60 * 1000);
    const onlyOpen = req.query.only_open !== 'false'; // default true

    const results = [];

    await Promise.allSettled(WATCHED_CHANNELS.map(async (ch) => {
      try {
        const raw = await discordFetch(`/channels/${ch.id}/messages?limit=${limit}`);
        const annotated = annotateReplied(raw);
        for (const m of annotated) {
          if (isStaff(m)) continue;
          if (m.author?.bot) continue;
          if (new Date(m.timestamp) < cutoff) continue;
          if (onlyOpen && m._sisyphus_replied) continue;
          if (!m.content || m.content.length < 5) continue;

          results.push({
            id:               m.id,
            channel:          ch.name,
            channel_id:       ch.id,
            brand:            CHANNEL_BRANDS[ch.id] || null,
            author:           m.author?.username || '',
            author_id:        m.author?.id || '',
            content:          m.content,
            timestamp:        m.timestamp,
            sisyphus_replied: m._sisyphus_replied,
            reply_log:        replyLog.getLog()[m.id] || null,
          });
        }
      } catch (e) {
        console.warn(`[discord-triage] channel ${ch.name} fetch failed:`, e.message);
      }
    }));

    // Sort newest first
    results.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

    res.json({ messages: results, generated_at: new Date().toISOString() });
  });


  // POST /api/discord-triage/respond
  // Body: { channel_id, message_id, content }
  // Sends a reply and logs it to the reply store.
  app.post('/api/discord-triage/respond', requireAuth, async (req, res) => {
    const { channel_id, message_id, content } = req.body || {};
    if (!channel_id || !message_id || !content?.trim()) {
      return res.status(400).json({ error: 'channel_id, message_id, and content required' });
    }

    try {
      const sent = await discordFetch(`/channels/${channel_id}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          content:           content.trim(),
          message_reference: { message_id },
        }),
      });

      replyLog.markReplied(message_id, {
        channelId: channel_id,
        replyId:   sent.id,
        draft:     content.trim(),
      });

      res.json({ ok: true, reply_id: sent.id });
    } catch (e) {
      console.error('[discord-triage] respond failed:', e.message);
      res.status(500).json({ error: e.message });
    }
  });


  // POST /api/discord-triage/send-tap
  // Body: { handle, shop_id, product_id, commission, brand_name, message_id, channel_id }
  // Fires a TC invite via the relay and logs the reply.
  app.post('/api/discord-triage/send-tap', requireAuth, async (req, res) => {
    const {
      handle, shop_id, product_id, commission = 25, brand_name = 'AlphaFlow',
      message_id, channel_id,
    } = req.body || {};

    if (!handle || !shop_id || !product_id) {
      return res.status(400).json({ error: 'handle, shop_id, and product_id required' });
    }

    const clean = handle.replace(/^@/, '').trim().toLowerCase();
    const RELAY_BASE = process.env.AFFILIATE_RELAY_BASE || 'https://consultants.cultcontent.cc/affiliate';

    try {
      const relayRes = await fetch(`${RELAY_BASE}/tc-invite`, {
        method: 'POST',
        headers: {
          'Content-Type':    'application/json',
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({
          shopId:                   shop_id,
          handle:                   clean,
          products:                 [{ product_id, commission_rate: +(commission / 100).toFixed(4) }],
          brandName:                brand_name,
          commission,
          shop_ads_commission_rate: +(commission * 0.5 / 100).toFixed(4),
          message: `Hey! We're sending you a fresh collab invite for ${brand_name} — accept this and request your sample through TikTok. ${commission}% commission on every sale. 🎉`,
        }),
        signal: AbortSignal.timeout(30000),
      });

      const data = await relayRes.json().catch(() => ({}));

      if (!relayRes.ok) {
        const errStr = JSON.stringify(data).toLowerCase();
        if (errStr.includes('not_found') || errStr.includes('could not be resolved')) {
          return res.status(422).json({ error: 'creator_not_found', hint: 'Creator must onboard at cultcontent.cc/creators first.' });
        }
        return res.status(relayRes.status).json({ error: 'relay_error', detail: data });
      }

      // Optionally mark message as actioned
      if (message_id && channel_id) {
        replyLog.markReplied(message_id, {
          channelId: channel_id,
          replyId:   null,
          draft:     `[TAP invite sent to @${clean} for ${brand_name}]`,
        });
      }

      res.json({
        ok:            true,
        sent_to:       `@${clean}`,
        brand:         brand_name,
        automation_id: data?.data?.automation_id || data?.automation_id || null,
      });
    } catch (e) {
      console.error('[discord-triage] send-tap failed:', e.message);
      res.status(500).json({ error: e.message });
    }
  });

};
