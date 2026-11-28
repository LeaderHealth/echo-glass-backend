/**
 * Half-written messages (Composer.tsx), kept for as long as the tab is open so one waits in its
 * channel or thread when you come back to it. Each is the person's own in one business: someone
 * else signing in on this tab never gets it, and signing out on purpose forgets them
 * (lib/offline.ts forgetOfflineCache). This loads with the app's sign-out, so it holds no screen.
 */
import type { MentionOption } from "./Composer";

export interface Draft {
  text: string;
  picked: MentionOption[];
}

const drafts = new Map<string, Draft>();
/** Between a key's parts: no id or channel has it. */
const SEP = "\u0000";

/** Where a draft is kept: whose, in which business, and where (a channel's id, or "thread:" and its root). */
export const draftKey = (userId: string, companyId: string, place: string) => [userId, companyId, place].join(SEP);

export const getDraft = (key: string) => drafts.get(key);
export const hasDraft = (key: string) => drafts.has(key);

/** Keeps what's in the box, or lets it go once there's nothing in it. */
export function keepDraft(key: string, draft: Draft | null) {
  if (draft && (draft.text || draft.picked.length)) drafts.set(key, draft);
  else drafts.delete(key);
}

/** Signed out on purpose: none of their half-written messages stay in the tab. */
export function forgetChatDrafts(userId: string) {
  for (const key of [...drafts.keys()]) if (key.startsWith(`${userId}${SEP}`)) drafts.delete(key);
}
