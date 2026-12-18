/** Chat limits (plans/16-chat.md, final decisions 17 Dec), in one place. */
export const CHAT = {
  maxTextChars: 4000,
  maxCaptionChars: 1000,
  previewChars: 80,
  /** Messages one user may send per minute, over all threads (REST + socket). */
  sendPerMinute: 30,
  /** New advocate ↔ advocate chats one advocate may start in any 24 hours. */
  newDirectPerDay: 10,
  /** Messages in a direct chat before the other person has replied once. */
  maxBeforeReply: 5,
  /** Own text messages can be edited this long after sending. */
  editWindowMs: 15 * 60_000,
  /** Own messages can be deleted for everyone this long after sending. */
  deleteWindowMs: 60 * 60_000,
  /** Socket `chat:typing`: the same state is relayed at most once per this many ms. */
  typingMinMs: 3000,
  typingFlipMinMs: 300,
  /** Module 16c groups: members (owner included), new groups per advocate per 24 h, adds per call. */
  groupMaxMembers: 50,
  groupsPerDay: 5,
  groupAddPerRequest: 20,
} as const;

/** One neutral answer for every reason (ended SOS, block, other account gone or suspended). */
export const READ_ONLY_MESSAGE = "You can't send messages in this chat.";
