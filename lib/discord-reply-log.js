'use strict';

// lib/discord-reply-log.js
// Persists Sisyphus reply history across restarts so the triage dashboard
// stays accurate after deploys. Writes to DATA_DIR/discord-replies.json.
//
// Keyed by the original message ID Sisyphus replied to:
//   { [originalMessageId]: { channelId, replyId, draft, repliedAt } }

const fs   = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..');
const LOG_FILE = path.join(DATA_DIR, 'discord-replies.json');

let _cache = null;

function _load() {
  if (_cache) return _cache;
  try { _cache = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); }
  catch (_) { _cache = {}; }
  return _cache;
}

function _save() {
  try { fs.writeFileSync(LOG_FILE, JSON.stringify(_cache, null, 2)); }
  catch (e) { console.error('[discord-reply-log] save failed:', e.message); }
}

function markReplied(originalMessageId, { channelId, replyId, draft = '' } = {}) {
  _load();
  _cache[originalMessageId] = {
    channelId,
    replyId,
    draft,
    repliedAt: new Date().toISOString(),
  };
  _save();
}

function hasReplied(originalMessageId) {
  return !!_load()[originalMessageId];
}

function getLog() {
  return _load();
}

module.exports = { markReplied, hasReplied, getLog };
