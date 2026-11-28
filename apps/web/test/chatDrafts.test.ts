/**
 * Team chat's half-written messages (features/chat/drafts.ts): each person's own in each business
 * and each place, so the next person to sign in on the tab never finds one, and gone when the
 * person signs out on purpose.
 */
import { describe, expect, it } from "vitest";
import { draftKey, forgetChatDrafts, getDraft, hasDraft, keepDraft } from "../src/features/chat/drafts";

const words = (text: string) => ({ text, picked: [] });

describe("a half-written message", () => {
  it("is kept by person, business and place: a channel's apart from its thread's", () => {
    keepDraft(draftKey("u1", "c1", "ch1"), words("Gate code is"));
    keepDraft(draftKey("u1", "c1", "thread:root1"), words("Sounds good"));
    expect(getDraft(draftKey("u1", "c1", "ch1"))?.text).toBe("Gate code is");
    expect(getDraft(draftKey("u1", "c1", "thread:root1"))?.text).toBe("Sounds good");
    // Someone else signed in on the same tab, or the same person in another business, finds nothing.
    expect(getDraft(draftKey("u2", "c1", "ch1"))).toBeUndefined();
    expect(getDraft(draftKey("u1", "c2", "ch1"))).toBeUndefined();
  });

  it("goes once the box is empty", () => {
    const key = draftKey("u3", "c1", "ch1");
    keepDraft(key, words("On my way"));
    keepDraft(key, words(""));
    expect(hasDraft(key)).toBe(false);
    keepDraft(key, words("Running late"));
    keepDraft(key, null);
    expect(hasDraft(key)).toBe(false);
  });

  it("is forgotten when its person signs out, and only theirs", () => {
    keepDraft(draftKey("u4", "c1", "ch1"), words("Mine"));
    keepDraft(draftKey("u4", "c2", "thread:root2"), words("Also mine"));
    keepDraft(draftKey("u5", "c1", "ch1"), words("Someone else's"));
    forgetChatDrafts("u4");
    expect(hasDraft(draftKey("u4", "c1", "ch1"))).toBe(false);
    expect(hasDraft(draftKey("u4", "c2", "thread:root2"))).toBe(false);
    expect(getDraft(draftKey("u5", "c1", "ch1"))?.text).toBe("Someone else's");
  });

  it("of a person whose id begins another's isn't taken with theirs", () => {
    keepDraft(draftKey("u6", "c1", "ch1"), words("Short id"));
    keepDraft(draftKey("u66", "c1", "ch1"), words("Longer id"));
    forgetChatDrafts("u6");
    expect(getDraft(draftKey("u66", "c1", "ch1"))?.text).toBe("Longer id");
  });
});
