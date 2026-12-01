/**
 * Pure, testable helper functions for Owner unread tracking, monotonic
 * read-watermark gating, and multi-tab notification deduplication.
 *
 * Zero database or network dependencies so every edge case can be verified offline.
 */

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const TAG_TYPE_LABELS = {
  wristband: 'Wristband',
  pet_tag: 'Pet Tag',
  luggage_tag: 'Luggage Tag',
  sticker: 'Smart Sticker',
};

export function formatGenericTagType(type) {
  return TAG_TYPE_LABELS[type] || 'Smart Tag';
}

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

/**
 * Parses an ISO timestamp into epoch milliseconds (or NaN if invalid/empty).
 */
export function parseTimestampMs(value) {
  if (!value) return Number.NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

/**
 * Determines whether a single message is unread for the Owner given the session's
 * persisted `owner_last_read_at` watermark.
 *
 * Only Finder messages count as unread for the Owner.
 */
export function isFinderMessageUnread(message, ownerLastReadAt) {
  if (!message || message.sender_type !== 'finder') return false;
  const msgMs = parseTimestampMs(message.created_at);
  if (!Number.isFinite(msgMs)) return false;

  const watermarkMs = parseTimestampMs(ownerLastReadAt);
  if (!Number.isFinite(watermarkMs)) return true;

  return msgMs > watermarkMs;
}

/**
 * Computes total unread Finder messages and per-session unread counts from
 * persisted `chat_sessions` rows and Finder `messages` rows.
 */
export function computeUnreadChatSummary(sessions = [], messages = []) {
  const sessionByKey = new Map();
  const unreadBySession = {};

  for (const session of sessions || []) {
    if (!session || !session.id || !session.tag_id || !session.finder_session_id) continue;
    const key = `${session.tag_id}::${session.finder_session_id}`;
    sessionByKey.set(key, session);
    unreadBySession[session.id] = 0;
  }

  let totalUnread = 0;
  for (const msg of messages || []) {
    if (!msg || msg.sender_type !== 'finder') continue;
    const key = `${msg.tag_id}::${msg.finder_session_id}`;
    const session = sessionByKey.get(key);
    if (!session) continue;

    if (isFinderMessageUnread(msg, session.owner_last_read_at)) {
      unreadBySession[session.id] = (unreadBySession[session.id] || 0) + 1;
      totalUnread += 1;
    }
  }

  return { totalUnread, unreadBySession };
}

/**
 * Returns the latest persisted Finder message actually rendered in a conversation
 * (ignoring owner messages and optimistic client-only temp IDs).
 */
export function getLatestDisplayedFinderMessage(messages = []) {
  let latest = null;
  let latestMs = Number.NEGATIVE_INFINITY;

  for (const msg of messages || []) {
    if (!msg || msg.sender_type !== 'finder') continue;
    if (!isValidUuid(msg.id)) continue;
    const ms = parseTimestampMs(msg.created_at);
    if (!Number.isFinite(ms)) continue;
    if (ms >= latestMs) {
      latestMs = ms;
      latest = msg;
    }
  }

  return latest;
}

/**
 * Monotonic watermark guard: ensures a read watermark can only move forward
 * and never backward.
 */
export function canAdvanceWatermark(currentWatermark, candidateTimestamp) {
  const candidateMs = parseTimestampMs(candidateTimestamp);
  if (!Number.isFinite(candidateMs)) return false;

  const currentMs = parseTimestampMs(currentWatermark);
  if (!Number.isFinite(currentMs)) return true;

  return candidateMs > currentMs;
}

/**
 * Strict gate determining whether the client should advance the read watermark
 * for a conversation.
 *
 * Guarantees:
 *   - Background / hidden tabs NEVER auto-mark messages as read.
 *   - Only marks when the user is on /dashboard/chat AND viewing that thread.
 *   - Only advances to an actual displayed persisted Finder message newer than
 *     the current watermark.
 */
export function shouldAdvanceDisplayedWatermark({
  documentVisibility,
  isOnChatPage,
  isThreadSelected,
  latestDisplayedFinderMessage,
  currentWatermark,
}) {
  if (documentVisibility !== 'visible') return false;
  if (!isOnChatPage || !isThreadSelected) return false;
  if (!latestDisplayedFinderMessage || !isValidUuid(latestDisplayedFinderMessage.id)) return false;
  return canAdvanceWatermark(currentWatermark, latestDisplayedFinderMessage.created_at);
}

/**
 * Checks whether an incoming Finder message has ALREADY been viewed by the Owner
 * according to the persisted `owner_last_read_at` watermark.
 *
 * Note: Opening an empty conversation earlier leaves `owner_last_read_at` null
 * (or older than the new message), so first-contact alerts are NEVER suppressed
 * unless the Owner actually viewed that exact message.
 */
export function hasOwnerAlreadyViewedMessage(ownerLastReadAt, messageCreatedAt) {
  const watermarkMs = parseTimestampMs(ownerLastReadAt);
  const msgMs = parseTimestampMs(messageCreatedAt);
  if (!Number.isFinite(watermarkMs) || !Number.isFinite(msgMs)) return false;
  return watermarkMs >= msgMs;
}
