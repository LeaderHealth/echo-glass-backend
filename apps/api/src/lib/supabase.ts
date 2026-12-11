import type { Database } from "@crewtavo/core";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Env } from "../env";
import { HttpError } from "./http";

const AUTH_OPTIONS = { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } as const;

export function publishableKey(env: Env): string {
  const key = env.SUPABASE_PUBLISHABLE_KEY ?? env.SUPABASE_ANON_KEY;
  if (!env.SUPABASE_URL || !key) throw new HttpError(500, "Echo Glass isn't fully set up yet (missing the database settings). Ask whoever installed it to finish setup.");
  return key;
}

/** Acts as the signed-in user; Postgres RLS decides what it can see and change. */
export type Db = SupabaseClient<Database>;

export function userClient(env: Env, accessToken: string, headers: Record<string, string> = {}): Db {
  return createClient<Database>(env.SUPABASE_URL, publishableKey(env), {
    auth: AUTH_OPTIONS,
    global: { headers: { ...headers, Authorization: `Bearer ${accessToken}` } },
  });
}

/**
 * Acts as the signed-in user for Crewtavo's own AI chat: the database holds the request to its
 * guards against what an AI reads, as it does an assistant connected from outside
 * (private.ai_acting, 20261203100300_ai_chat_guards.sql).
 */
export const aiChatClient = (env: Env, accessToken: string): Db => userClient(env, accessToken, { "X-Crewtavo-AI": "chat" });

/**
 * Bypasses RLS. Only for work with no signed-in user (webhooks, cron, signed client links, public
 * booking forms) and for the encrypted secrets table. Always filter by company_id explicitly.
 */
export function adminClient(env: Env): Db {
  const key = env.SUPABASE_SECRET_KEY ?? env.SUPABASE_SERVICE_ROLE_KEY;
  if (!env.SUPABASE_URL || !key) throw new HttpError(500, "Echo Glass isn't fully set up yet (missing the database secret key). Ask whoever installed it to finish setup.");
  return createClient<Database>(env.SUPABASE_URL, key, { auth: AUTH_OPTIONS });
}
