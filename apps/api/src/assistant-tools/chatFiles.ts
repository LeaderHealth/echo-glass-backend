/**
 * What only Tavo, the chat inside Crewtavo, can do: put a photo the person attached in the chat onto
 * a record. An assistant connected from outside (mcp.ts) has no chat, so it isn't offered this.
 * The photo is copied from the person's own chat folder (it stays in the chat too) into the
 * record's folder, and filed as the person, where their role lets them file one
 * (private.may_file_under); the storage limits count it as any upload.
 */
import { z } from "zod";
import { reserveStorage, snapshotsFrom } from "../lib/storageLimits";
import { adminClient } from "../lib/supabase";
import { removeStored } from "../services/planFiles";
import { friendly, one, tool } from "./tool";

const RECORDS = { quote: "quotes", job: "jobs", client: "clients", property: "properties", request: "requests", visit: "visits" } as const;

/** What a photo's first bytes say it is, whatever it's called; null for anything that isn't one. */
export function photoType(bytes: Uint8Array): "image/jpeg" | "image/png" | "image/gif" | "image/webp" | null {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

export const chatFileTools = {
  attach_chat_photo: tool({
    description:
      "Saves a photo the person attached in this chat onto a record: a quote, job, client, property, request or visit. It shows with that record's photos (a job's also shows its quote's). Name the photo as it was attached. Only photos; other files they add on the record's own page.",
    input: z.object({
      file_name: z.string().trim().min(1).max(200).describe("The photo's name, as it was attached."),
      kind: z.enum(["quote", "job", "client", "property", "request", "visit"]),
      id: z.uuid().describe("The record's id."),
    }),
    area: "records",
    run: async (ctx, a) => {
      if (!ctx.chatFiles) throw new Error("Only Echo Glass's own AI chat can do this, with a photo attached there.");
      const own = `${ctx.companyId}/ai-chat/${ctx.userId}/`;
      const files = ctx.chatFiles.filter((f) => f.path.startsWith(own)).reverse();
      const file = files.find((f) => f.name === a.file_name) ?? files.find((f) => f.name.toLowerCase() === a.file_name.toLowerCase());
      if (!file) throw new Error(`No photo called ${a.file_name} was attached in this chat. Attached: ${files.map((f) => f.name).join(", ") || "none"}.`);
      await one(ctx.db.from(RECORDS[a.kind]).select("id").eq("company_id", ctx.companyId).eq("id", a.id).maybeSingle(), `That ${a.kind}`);
      const admin = adminClient(ctx.env);
      const store = admin.storage.from("files");
      const got = await store.download(file.path);
      if (got.error || !got.data) throw new Error(`${file.name} couldn't be opened. They can attach it again.`);
      const bytes = new Uint8Array(await got.data.arrayBuffer());
      const type = photoType(bytes);
      if (!type) throw new Error(`${file.name} isn't a photo. Only photos go onto a record from the chat; other files they add on the record's own page.`);
      const held = await reserveStorage(snapshotsFrom(() => admin), { company: ctx.companyId, user: ctx.userId, folder: a.kind, bytes: bytes.byteLength, contentType: type, name: file.name });
      if (!held.ok) throw new Error(held.message);
      const path = `${ctx.companyId}/${a.kind}/${a.id}/${crypto.randomUUID()}.${type === "image/jpeg" ? "jpg" : type.slice(6)}`;
      const stored = await store.upload(path, bytes, { contentType: type, upsert: false });
      if (stored.error) {
        held.release();
        throw new Error("The photo couldn't be saved. Try again in a minute.");
      }
      const row = await ctx.db.from("attachments").insert({ company_id: ctx.companyId, owner_type: a.kind, owner_id: a.id, path, file_name: file.name, content_type: type, size_bytes: bytes.byteLength }).select("id").single();
      if (row.error) {
        held.release();
        await removeStored(store, [path]);
        throw new Error(friendly(row.error.message));
      }
      held.stored();
      return { attached: file.name, to: { kind: a.kind, id: a.id }, photo_id: row.data.id };
    },
  }),
};
