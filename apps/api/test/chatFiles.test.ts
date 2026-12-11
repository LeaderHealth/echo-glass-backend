import { describe, expect, it } from "vitest";
import { chatFileTools, photoType } from "../src/assistant-tools/chatFiles";
import type { ToolContext } from "../src/assistant-tools/tool";

const run = chatFileTools.attach_chat_photo.run;
const ctx = (chatFiles?: ToolContext["chatFiles"]) => ({ companyId: "co1", userId: "u1", chatFiles }) as unknown as ToolContext;
const args = { file_name: "yard.jpg", kind: "quote" as const, id: "0b0c7d3e-5a40-4c6f-9b1e-2f1a3c4d5e6f" };

describe("putting a photo from the chat onto a record", () => {
  it("tells a photo by its first bytes, whatever it's called", () => {
    expect(photoType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(photoType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe("image/png");
    expect(photoType(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("image/webp");
    expect(photoType(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBeNull();
  });

  it("only from the chat, and only a photo the person attached there themselves", async () => {
    await expect(run(ctx(), args)).rejects.toThrow("Only Echo Glass's own AI chat");
    // Someone else's chat folder, or another company's, isn't theirs to file.
    const theirs = [{ path: "co1/ai-chat/u2/a.jpg", name: "yard.jpg", type: "image/jpeg", size: 1 }, { path: "co2/ai-chat/u1/b.jpg", name: "yard.jpg", type: "image/jpeg", size: 1 }];
    await expect(run(ctx(theirs), args)).rejects.toThrow("No photo called yard.jpg was attached in this chat. Attached: none.");
    await expect(run(ctx([{ path: "co1/ai-chat/u1/c.jpg", name: "front.jpg", type: "image/jpeg", size: 1 }]), args)).rejects.toThrow("Attached: front.jpg.");
  });
});
