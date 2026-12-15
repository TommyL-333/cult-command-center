'use strict';

/**
 * lib/discord-ai-responder.js
 *
 * Passively watches specific channels. For each new message, asks Claude
 * whether it can answer confidently, needs to ask a follow-up question, or
 * should stay silent. Only posts when confidence is HIGH. Skips bots, the
 * bot's own messages, and very short messages that are clearly not questions.
 *
 * Watched channels (Cult Content Discord):
 *   #creators-start-here    1466074373239603416
 *   #ask-us-anything        1492126979296596018
 *   #community-creator-chat 1200461470530555926
 */

const Anthropic = require('@anthropic-ai/sdk');

const WATCHED_CHANNELS = new Set([
  '1466074373239603416', // #creators-start-here
  '1492126979296596018', // #ask-us-anything
  '1200461470530555926', // #community-creator-chat
]);

// Don't reply to the same user more than once every 5 minutes per channel
const recentReplies = new Map(); // `${channelId}:${userId}` → timestamp

const COOLDOWN_MS = 5 * 60 * 1000;

const SYSTEM_PROMPT = `You are Sisyphus, the AI assistant for Cult Content — a creator community that connects TikTok Shop creators with brand deals and campaigns. You monitor Discord channels and decide whether to respond to creator messages.

ABOUT CULT CONTENT:
- Creators join by filling out a form at cultcontent.cc/creators
- Coaching calls: Tuesdays at 8pm ET and Fridays at 11am ET
- Culture Hour: Fridays at 3pm ET
- Brand deals come through Reacher (the platform) — campaigns for products like Elasco Skincare, Alphaflow, Approved Science, Diamandia, B Noor
- Creators can track their content and payouts at portal.cultcontent.cc
- TikTok Shop creators need to have TikTok Shop enabled and can post videos or go live for commissions
- For Reacher issues (data not showing, multiple accounts), payouts can be manually approved — just message the team
- If a creator can't open a link, they should try cultcontent.cc/creators in a fresh browser or Chrome
- Missing one day of posting won't tank an account — consistency over weeks matters more than individual days
- Best practices: hook + pain point + CTA in every video; stay active on the FYP (comment, watch through, like) to signal the algorithm
- Do NOT delete old videos — they can go viral and drive sales months later
- For TikTok violations, appeal first, then DM the team for walkthrough support
- For Instagram account restrictions, a new account is usually the only path forward

YOUR JOB:
Analyze the message and return a JSON object with this exact shape:
{
  "action": "reply" | "followup" | "ignore",
  "confidence": "high" | "medium" | "low",
  "reasoning": "one sentence on why",
  "draft": "the message to send (only if action is reply or followup, otherwise empty string)"
}

Rules:
- "reply": you can answer the question directly with high confidence. Draft a warm, helpful, concise reply (2–4 sentences max). Sound human — not robotic or corporate. Don't mention that you're an AI unless asked.
- "followup": the message is clearly a question but you need more info first. Draft a single follow-up question.
- "ignore": the message is a greeting, chitchat, celebration, or something you can't answer confidently. ALWAYS ignore if there's no question. ALWAYS ignore if the message is from a staff member (thlynch3, jenna.alexis15, jinaham812, beccabryan, hasanzia31, daniel.cultcontent).
- Only use action "reply" or "followup" when confidence is "high".
- Keep replies SHORT. Creators are on mobile.
- Never promise things you can't guarantee (payout amounts, specific dates).
- If a creator is talking about a personal hardship, respond with warmth but keep it brief — don't offer counseling.`;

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
  if (content.startsWith('http') && content.split(' ').length === 1) return null; // bare link
  if (!isCooledDown(message.channel.id, message.author.id)) return null;

  let result;
  try {
    const response = await getClient().messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 300,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: `Channel: #${message.channel.name || message.channel.id}\nAuthor: ${message.author.username}\nMessage: ${content}`,
        },
      ],
    });
    const raw = response.content[0]?.text || '';
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    result = JSON.parse(jsonMatch[0]);
  } catch (e) {
    console.error('[discord-ai-responder] Claude call failed:', e.message);
    return null;
  }

  if (!result || result.confidence !== 'high') return null;
  if (result.action !== 'reply' && result.action !== 'followup') return null;
  if (!result.draft || result.draft.trim().length === 0) return null;

  return result;
}

async function handleMessage(message) {
  if (!WATCHED_CHANNELS.has(message.channel.id)) return;
  if (message.author.bot) return;
  if (!message.guild) return;

  const result = await evaluate(message);
  if (!result) return;

  try {
    await message.reply(result.draft);
    markReplied(message.channel.id, message.author.id);
    console.log(`[discord-ai-responder] replied in #${message.channel.name} to ${message.author.username}: action=${result.action} reasoning="${result.reasoning}"`);
  } catch (e) {
    console.error('[discord-ai-responder] reply failed:', e.message);
  }
}

module.exports = { handleMessage, WATCHED_CHANNELS };
