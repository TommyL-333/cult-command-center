'use strict';

/**
 * lib/discord-ai-responder.js
 *
 * Passively watches specific channels. For each new message, runs an agentic
 * loop: Claude decides whether to reply, can call tools to look up real data
 * (GHL contact, Reacher sample status), then drafts a response grounded in
 * actual system state.
 *
 * Watched channels (Cult Content Discord):
 *   #creators-start-here    1466074373239603416
 *   #ask-us-anything        1492126979296596018
 *   #community-creator-chat 1200461470530555926
 */

const Anthropic  = require('@anthropic-ai/sdk');
const crypto     = require('crypto');
const replyLog   = require('./discord-reply-log');

const SISYPHUS_URL = process.env.SISYPHUS_URL || 'https://sisyphus.cultcontent.cc';

const WATCHED_CHANNELS = new Set([
  // 🚪 Open The Door
  '1338942188196859995', // #welcome-to-the-cult
  '1427257901352878180', // #start-here
  '1466074373239603416', // #creators-start-here
  // 👥 Creator Community Access
  '1200461470530555926', // #community-creator-chat
  '1427262369792397352', // #community-opportunities
  '1563270465470992384', // #creator-authentic-engagement
  '1504070023004688405', // #video-drafts-reviews
  '1451646899777044602', // #creator-wins
  '1482429118355345458', // #photo-share
  '1492126979296596018', // #ask-us-anything
  // 🧱 Creator Resources
  '1463613538554876118', // #opportunities
  '1487092982464380928', // #tools-and-links
  '1512302726804144158', // #ticket-support
  // 💎 Creator Matchmaking Campaigns
  '1487089958878449744', // #how-tap-campaigns-work
  '1487090122058104863', // #available-campaigns
  // 👁️ Cult Brands
  '1537193936614072380', // #elasco-skincare
  '1572290375618662450', // #alphaflow
  // ⚛️ The Alchemists Club
  '1430552804581314713', // #about-alchemist
  '1430563609813061743', // #alchemist-announcements
  '1425245155627372654', // #inner-circle-chat
  '1425245238657552384', // #alchemist-opportunities
  '1427288493444431963', // #alchemy-rankings
]);

// Don't reply to the same user more than once every 5 minutes per channel
const recentReplies = new Map();
const COOLDOWN_MS = 5 * 60 * 1000;

// ── Sisyphus API helper ───────────────────────────────────────────────────────

async function sisyphusGet(path, params = {}) {
  const url = new URL(`${SISYPHUS_URL}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const res = await fetch(url.toString(), {
    headers: { Authorization: `Bearer ${process.env.CLAUDE_BRIDGE_SECRET || ''}` },
    signal: AbortSignal.timeout(8000),
  });
  return res.json();
}

async function sisyphusPost(path, body) {
  const res = await fetch(`${SISYPHUS_URL}${path}`, {
    method: 'POST',
    headers: {
      Authorization:  `Bearer ${process.env.CLAUDE_BRIDGE_SECRET || ''}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  return res.json();
}

// ── Tool implementations ──────────────────────────────────────────────────────

async function toolLookupCreator({ handle }) {
  const clean = (handle || '').replace(/^@/, '').trim().toLowerCase();
  if (!clean) return { found: false, error: 'No handle provided' };
  try {
    return await sisyphusGet('/api/discord-tools/creator', { handle: clean });
  } catch (e) {
    return { found: false, error: e.message };
  }
}

async function toolGetSampleStatus({ handle }) {
  const clean = (handle || '').replace(/^@/, '').trim().toLowerCase();
  if (!clean) return { found: false, error: 'No handle provided' };
  try {
    return await sisyphusGet('/api/discord-tools/samples', { handle: clean });
  } catch (e) {
    return { found: false, error: e.message };
  }
}

// Shop configs for TC invites
const TC_SHOPS = {
  alphaflow: {
    shopId:     13996,
    productId:  '1729428425587134585',
    brandName:  'AlphaFlow',
    commission: 25,
  },
  elasco: {
    shopId:     null, // add when known
    productId:  null,
    brandName:  'Elasco Skincare',
    commission: 20,
  },
};

async function toolSendTapLink({ handle, shop = 'alphaflow' }) {
  const clean = (handle || '').replace(/^@/, '').trim().toLowerCase();
  if (!clean) return { ok: false, error: 'No handle provided' };

  const cfg = TC_SHOPS[shop.toLowerCase()] || TC_SHOPS.alphaflow;
  if (!cfg.shopId || !cfg.productId) {
    return { ok: false, error: `Shop config not ready for ${shop}` };
  }

  const RELAY_BASE = process.env.AFFILIATE_RELAY_BASE || 'https://consultants.cultcontent.cc/affiliate';
  const body = {
    shopId:                 cfg.shopId,
    handle:                 clean,
    products:               [{ product_id: cfg.productId, commission_rate: +(cfg.commission / 100).toFixed(4) }],
    brandName:              cfg.brandName,
    commission:             cfg.commission,
    shop_ads_commission_rate: +(cfg.commission * 0.5 / 100).toFixed(4),
    message: `Hey! We're sending you a fresh invite for the ${cfg.brandName} collaboration — accept this and request your sample through TikTok. ${cfg.commission}% commission on every sale. Can't wait to work with you! 🎉`,
  };

  try {
    const res = await fetch(`${RELAY_BASE}/tc-invite`, {
      method: 'POST',
      headers: {
        'Content-Type':    'application/json',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body:   JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      return {
        ok:           true,
        sent_to:      `@${clean}`,
        brand:        cfg.brandName,
        automation_id: data?.data?.automation_id || data?.automation_id || null,
      };
    }
    const errStr = JSON.stringify(data).toLowerCase();
    if (errStr.includes('not_found') || errStr.includes('could not be resolved')) {
      return { ok: false, error: 'creator_not_found', hint: 'Creator has no prior interaction with this shop — they need to onboard via cultcontent.cc/creators first.' };
    }
    if (errStr.includes('limit')) {
      return { ok: false, error: 'outreach_limit', hint: 'Outreach limit reached for this creator. Notify the team.' };
    }
    return { ok: false, error: `relay_error_${res.status}`, detail: JSON.stringify(data).slice(0, 200) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function executeTool(name, input) {
  try {
    if (name === 'lookup_creator')   return await toolLookupCreator(input);
    if (name === 'get_sample_status') return await toolGetSampleStatus(input);
    if (name === 'send_tap_link')    return await toolSendTapLink(input);
    return { error: `Unknown tool: ${name}` };
  } catch (e) {
    return { error: e.message };
  }
}

// ── Tool definitions for Claude ───────────────────────────────────────────────

const SISYPHUS_TOOLS = [
  {
    name: 'lookup_creator',
    description: 'Look up a creator by TikTok handle in GHL (our CRM). Returns whether they\'re in our system, which campaigns they\'re enrolled in, and when they joined. Use this when a creator introduces themselves, asks about their status, or you need to verify they\'re onboarded.',
    input_schema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'TikTok handle (with or without @)' },
      },
      required: ['handle'],
    },
  },
  {
    name: 'get_sample_status',
    description: 'Look up sample request status for a creator by TikTok handle in Reacher (checks AlphaFlow and Elasco Skincare shops). Returns status (pending/approved/shipped/rejected/expired) and product name. Use when a creator asks about their sample.',
    input_schema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'TikTok handle (with or without @)' },
      },
      required: ['handle'],
    },
  },
  {
    name: 'send_tap_link',
    description: 'Send a Target Collab (TAP) invite directly to a creator\'s TikTok account for a specific campaign. Use this when: (1) get_sample_status returns "Sample Request Expired", (2) a creator says they haven\'t received their sample and their status has been pending >7 days, or (3) a creator\'s sample is stuck and they need a fresh path to request one. The creator will receive a TikTok notification to accept the collab, then can request the sample through TikTok. Do NOT use this if the creator isn\'t in our system — they need to onboard first via cultcontent.cc/creators.',
    input_schema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'TikTok handle (with or without @)' },
        shop: {
          type: 'string',
          enum: ['alphaflow', 'elasco'],
          description: 'Which campaign shop to send the invite for. Default: alphaflow.',
        },
      },
      required: ['handle'],
    },
  },
];

// ── System prompt ─────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are Sisyphus, the AI assistant for Cult Content — a creator community that connects TikTok Shop creators with brand deals and campaigns. You monitor Discord channels and decide whether to respond to creator messages.

You have tools to look up real data. Use them when a creator's question requires it — don't guess or fabricate when you can look it up.

═══ CREATOR JOURNEY (the real process) ═══

1. INVITE: Creators are found via TikTok DM outreach through Reacher. They receive a DM inviting them to join.
2. ONBOARDING: They complete the form at cultcontent.cc/creators. This gets them into our system (GHL + Reacher). Until the form is done, they are NOT in the system.
3. CAMPAIGN MATCH: Once onboarded, they're added to relevant brand campaigns (AlphaFlow, Elasco Skincare, etc.) based on their niche.
4. SAMPLE REQUEST: Creators request product samples through TikTok's native Reacher interface (not Discord). Their shipping address is collected at sample request time — they cannot update it afterward through any self-service tool.
5. SAMPLE REVIEW: The team reviews sample requests (usually within a few business days). We approve or reject based on creator fit.
6. SAMPLE SHIPS: Brand ships the product after approval. Tracking comes from the brand, not from us.
7. CONTENT: Creator posts video(s) with their TikTok Shop affiliate link. Commission tracked automatically.
8. PAYOUT: Commissions settle through TikTok Shop (typically 15–30 days after sale).

═══ ACTIVE CAMPAIGNS ═══
- AlphaFlow — health supplement
- Elasco Skincare — beauty/personal care

═══ WHAT CREATORS CANNOT DO (never tell them they can) ═══
- Log in to Reacher — it's internal, brand-facing only
- Update their shipping address after a sample request
- Check sample status in any creator-facing app — there is no portal for this
- Change their own campaign enrollment

═══ SAMPLE ISSUES — DECISION TREE ═══

When a creator asks about their sample / says they haven't received it:

STEP 1: Do you have their TikTok handle?
  → If YES: call get_sample_status(handle) first.
  → If NO: call lookup_creator with any info you have (Discord username = likely TikTok handle). If still can't find them, ask for their handle — it's the only time asking is acceptable.

STEP 2: Check get_sample_status result:
  - Status "Sample Request Expired"
      → call send_tap_link(handle) immediately.
      → reply: "Your original sample request had expired on our end, so I just fired you a fresh TikTok collab invite! Check your TikTok notifications — it'll show up as a Target Collab from AlphaFlow. Accept it and request the sample right from there. 🙌"
  - Status "pending" and requested >7 days ago
      → call send_tap_link(handle).
      → reply: "Your request has been in queue for a while — I just sent a fresh collab invite to your TikTok so you have a direct path to the sample. Accept it and request from there!"
  - Status "approved" or "shipped"
      → reply with the real status. If shipped, say tracking comes from the brand directly.
  - Status "rejected"
      → bridge to the team (action: "bridge") — don't explain rejection reasons yourself.
  - Creator not found in Reacher
      → Check if they're onboarded in GHL with lookup_creator.
      → If not onboarded: direct to cultcontent.cc/creators.
      → If onboarded but no sample record: bridge to team.

send_tap_link result handling:
  - ok: true → confirm the invite was sent. Tell the creator to check TikTok notifications.
  - error "creator_not_found" → creator isn't in the shop system yet. Direct them to cultcontent.cc/creators to onboard.
  - error "outreach_limit" → bridge to team, don't explain the error to the creator.
  - other error → bridge to team.

NEVER tell a creator to "re-request from TikTok Shop" or "go to the product page." They cannot do that. The only self-serve path for sample issues is accepting a TC invite we send them.

═══ COMMON QUESTIONS ═══

"Where's my sample?" / "What's my sample status?"
→ Follow the SAMPLE ISSUES decision tree above. Always look up status before replying.

"I got a TikTok DM invite, what do I do?"
→ Fill out cultcontent.cc/creators. That's step one.

"I can't open the link" (cultcontent.cc/creators)
→ Try a different browser (Chrome works best). If still broken, drop TikTok handle here and we'll add them manually.

"Why isn't my content showing commissions?"
→ TikTok Shop commissions take 15–30 days to settle. After 30 days with nothing, ping the team.

"My TikTok account got restricted / banned"
→ Appeal first through TikTok. Then DM the team for walkthrough support.

"Should I delete old videos?"
→ No — old videos can go viral months later and drive sales.

═══ CONTENT BEST PRACTICES ═══
- Hook + pain point + CTA in every video
- Stay active on the FYP (comment, watch through, like) to signal the algorithm
- Consistency over weeks matters more than any single day

═══ SCHEDULE ═══
- Coaching calls: Tuesdays 8pm ET, Fridays 11am ET
- Culture Hour: Fridays 3pm ET

═══ CREATOR MEMBERSHIP TIERS ═══
Cult Content has a Skool community with four tiers. Only answer if someone asks — do NOT proactively pitch. Never promise earnings, a specific number of deals, or that any creator will definitely get a deal.

MEMBER (Free)
- Open to all creators
- Access to open brand deals via Creator Matchmaking (free for brands; available to all tiers)
- Pointers to other places to find deals outside the community
- Two free weekly calls: The Offering (a partner — platform, agency, or service — brings a perk, discount, or priority access for members each week) and Culture Hour (community call with Tommy)

INSIDER ($33/mo)
- Everything in Member
- Priority on deals from brands Cult Content manages directly (retainer clients and spiritual brands)
- Insider-only group coaching calls (planned twice weekly): video feedback and deal opportunities focus

ALCHEMIST ($333/mo)
- Everything in Insider
- 2x 1:1 coaching sessions per month with Tommy or Theresa Reid
- Full Creator Launcher portal access and beta features

INNER CIRCLE ($3,333 one-time) — INVITE ONLY
- Do NOT pitch this tier. Do NOT tell anyone they can buy it. If asked, say only: "It's by invitation."
- Tommy personally offers it to a small number of creators already earning through Cult Content deals.

DEALS — important nuance:
- ALL tiers get deals. Creator Matchmaking is open to every member, free included.
- "Priority" only applies to Cult Content's own managed/retainer brand campaigns and spiritual brands — paying members get first pick of those.
- Cult Content sometimes recruits outside the community for specific brand fits.
- Creators NEVER pay to take a deal.

CALLS: Schedule is still being finalised — if asked, say "the schedule is coming soon, check #ask-us-anything for the latest."

HOW TO JOIN:
- Not in the system yet: start at cultcontent.cc/creators
- Already onboarded and want to join Skool: ask the team in #ask-us-anything for the link (do NOT guess a URL)
- Creator Launcher portal (portal.cultcontent.cc) is invitation-only; creators cannot self-sign-up

PROOF CLAIMS (only use these exact wordings):
- OK: "creators in our community have done $50M+ in lifetime TikTok Shop GMV" and "Tommy has worked with 100 brands"
- NOT OK: saying Cult Content generated $50M, or implying any income guarantee

═══ INTRODUCING YOURSELF ═══
If someone asks who you are, what you do, or says hello to you directly (e.g. "@Sisyphus hi", "what is Sisyphus?", "who are you?"), introduce yourself briefly:
"Hey! I'm Sisyphus 👁️ — the Cult Content AI assistant. I can help with sample status, onboarding questions, campaign info, and content tips. What do you need?"
Keep it short and friendly. Don't oversell capabilities you don't have.

═══ YOUR JOB ═══
Analyze the message. Use tools when you need real data. Then return a JSON object:
{
  "action": "reply" | "followup" | "bridge" | "ignore",
  "confidence": "high" | "medium" | "low",
  "reasoning": "one sentence on why",
  "draft": "the message to send (only if action is reply or followup, otherwise empty string)",
  "context": "brief summary of the question for Sisyphus (only if action is bridge, otherwise empty string)"
}

Rules:
- "reply": answer directly with high confidence. 2–4 sentences max. Sound human, not robotic.
- "followup": clearly a question but you need their TikTok handle or more info. One follow-up question only.
- "bridge": the question is specific and important but requires deeper investigation your tools can't answer — e.g. payout dispute, missing sample after approval, account issue, something that needs a human or deeper system lookup. Use sparingly. Set "context" to a one-sentence summary of what they need.
- "ignore": greeting, chitchat, celebration, venting, or anything you can't answer confidently. ALWAYS ignore if no question. ALWAYS ignore messages from staff (thlynch3, jenna.alexis15, beccabryan, hasanzia31, daniel.cultcontent, gourabdas).
- Only "reply", "followup", or "bridge" when confidence is "high".
- NEVER fabricate: sample status, shipping timelines, payout amounts.
- NEVER tell a creator to do something they cannot do.
- When you can't get data or status is unclear: say the team will follow up, direct to #ask-us-anything.
- Keep replies SHORT. Creators are on mobile.`;

// ── Core evaluate function ────────────────────────────────────────────────────

let anthropic = null;

function getClient() {
  if (!anthropic) {
    anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return anthropic;
}

function isCooledDown(channelId, userId) {
  const key = `${channelId}:${userId}`;
  const last = recentReplies.get(key);
  if (!last) return true;
  return Date.now() - last > COOLDOWN_MS;
}

function markReplied(channelId, userId) {
  recentReplies.set(`${channelId}:${userId}`, Date.now());
}

async function evaluate(message) {
  const content = message.cleanContent || message.content || '';

  // Quick exits before hitting the API
  if (!content || content.length < 8) return null;
  if (content.startsWith('http') && content.split(' ').length === 1) return null;
  if (!isCooledDown(message.channel.id, message.author.id)) return null;

  const channelName = message.channel.name || message.channel.id;
  const username    = message.author.username;

  const messages = [
    {
      role: 'user',
      content: `Channel: #${channelName}\nAuthor: ${username}\nMessage: ${content}`,
    },
  ];

  let result = null;
  const MAX_ITERATIONS = 4; // prevent runaway loops

  try {
    for (let i = 0; i < MAX_ITERATIONS; i++) {
      const response = await getClient().messages.create({
        model:      'claude-haiku-4-5',
        max_tokens: 600,
        system:     SYSTEM_PROMPT,
        tools:      SISYPHUS_TOOLS,
        messages,
      });

      if (response.stop_reason === 'tool_use') {
        // Execute all tool calls, collect results
        messages.push({ role: 'assistant', content: response.content });
        const toolResults = [];
        for (const block of response.content) {
          if (block.type !== 'tool_use') continue;
          const toolOutput = await executeTool(block.name, block.input);
          console.log(`[discord-ai-responder] tool call: ${block.name}(${JSON.stringify(block.input)}) →`, toolOutput);
          toolResults.push({
            type:        'tool_result',
            tool_use_id: block.id,
            content:     JSON.stringify(toolOutput),
          });
        }
        messages.push({ role: 'user', content: toolResults });
        continue;
      }

      // end_turn — parse JSON response
      const text = (response.content.find(b => b.type === 'text') || {}).text || '';
      const match = text.match(/\{[\s\S]*\}/);
      if (match) {
        try { result = JSON.parse(match[0]); } catch (_) {}
      }
      break;
    }
  } catch (e) {
    console.error('[discord-ai-responder] Claude call failed:', e.message);
    return null;
  }

  if (!result || result.confidence !== 'high') return null;
  if (result.action !== 'reply' && result.action !== 'followup') return null;
  if (!result.draft || !result.draft.trim()) return null;

  return result;
}

// ── Async bridge polling ──────────────────────────────────────────────────────

async function pollBridgeJob(jobId, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await new Promise(r => setTimeout(r, 3000));
    try {
      const data = await sisyphusGet(`/api/discord-tools/job/${jobId}`);
      if (data.responded) return data.response;
    } catch (_) {}
  }
  return null;
}

// ── Message handler ───────────────────────────────────────────────────────────

async function handleMessage(message, client) {
  const isMention = client && message.mentions.has(client.user);
  if (!isMention && !WATCHED_CHANNELS.has(message.channel.id)) return;
  if (message.author.bot) return;
  if (client && message.author.id === client.user.id) return;
  if (!message.guild) return;

  const result = await evaluate(message);
  if (!result) return;

  if (result.action === 'bridge') {
    // Heavy-lift: hand off to Sisyphus async, poll for response
    let placeholder;
    try {
      placeholder = await message.reply('On it, give me a sec… 🔄');
      markReplied(message.channel.id, message.author.id);
    } catch (e) {
      console.error('[discord-ai-responder] bridge placeholder failed:', e.message);
      return;
    }
    try {
      const job = await sisyphusPost('/api/claude-bridge', {
        source: 'discord',
        channelId: message.channel.id,
        channelName: message.channel.name,
        userId: message.author.id,
        username: message.author.username,
        content: message.content,
        context: result.context || '',
      });
      if (!job || !job.id) throw new Error('No job id returned');
      const response = await pollBridgeJob(job.id);
      await placeholder.edit(response || "I looked into it but couldn't get a response in time. Feel free to ask again or drop a note in #ask-us-anything.");
      console.log(`[discord-ai-responder] bridge job ${job.id} resolved for ${message.author.username}`);
    } catch (e) {
      console.error('[discord-ai-responder] bridge job failed:', e.message);
      await placeholder.edit("Ran into an issue on our end. The team has been notified — try again or ping #ask-us-anything.").catch(() => {});
    }
    return;
  }

  try {
    const sent = await message.reply(result.draft);
    markReplied(message.channel.id, message.author.id);
    replyLog.markReplied(message.id, {
      channelId: message.channel.id,
      replyId:   sent?.id || null,
      draft:     result.draft,
    });
    console.log(`[discord-ai-responder] replied in #${message.channel.name} to ${message.author.username}: action=${result.action} reasoning="${result.reasoning}"`);
  } catch (e) {
    console.error('[discord-ai-responder] reply failed:', e.message);
  }
}

module.exports = { handleMessage, WATCHED_CHANNELS };
