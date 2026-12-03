/**
 * PostgREST's two worker threads (twoRestThreads in services/railway.ts, part of the daily
 * "railway" task): GHCRTS=-N2 set once on the rest service through Crewtavo's Railway connection,
 * with Railway's API and PostgREST stubbed through fetch.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { encryptJson } from "../src/lib/crypto";
import { adminClient } from "../src/lib/supabase";
import { twoRestThreads } from "../src/services/railway";

const env: Env = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
  SUPABASE_SECRET_KEY: "sb_secret_test",
  ENCRYPTION_KEY: btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i * 7))),
  APP_URL: "https://app.arringtonpaving.com",
  RAILWAY_PROJECT_ID: "proj-1",
  RAILWAY_ENVIRONMENT_ID: "env-1",
  RAILWAY_SERVICE_ID: "svc-crewtavo",
  CREWTAVO_SINGLE_COMPANY: "1",
};

type Body = { query?: string; variables?: Record<string, any> };

/** Railway and PostgREST: `connected` decides whether Crewtavo holds Railway access; `ghcrts` is rest's GHCRTS, if any. */
async function serve({ connected = true, ghcrts = null as string | null, rest = true } = {}) {
  const secret = await encryptJson(env, { api_key: "project-token", extra: { method: "token" } });
  const railway: Body[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : {};
    if (url.host === "backboard.railway.com") {
      railway.push(body);
      const q = String(body.query);
      if (q.includes("project(")) return Response.json({ data: { project: { services: { edges: [{ node: { id: "svc-crewtavo", name: "crewtavo" } }, ...(rest ? [{ node: { id: "svc-rest", name: "rest" } }] : [])] } } } });
      if (q.includes("variables(")) return Response.json({ data: { variables: { PGRST_DB_SCHEMAS: "public,graphql_public", ...(ghcrts ? { GHCRTS: ghcrts } : {}) } } });
      return Response.json({ data: { ok: true } });
    }
    if (url.pathname.endsWith("/integrations")) return Response.json(connected ? [{ company_id: "co-1", status: "connected" }] : []);
    if (url.pathname.endsWith("/integration_secrets")) return Response.json(connected ? [{ ciphertext: secret }] : []);
    return Response.json([]);
  });
  return railway;
}
const changes = (railway: Body[]) => railway.filter((b) => /variableUpsert|serviceInstanceRedeploy/.test(b.query!));

afterEach(() => vi.unstubAllGlobals());

describe("PostgREST's worker threads on Railway", () => {
  it("sets GHCRTS=-N2 on rest and restarts rest, nothing else", async () => {
    const railway = await serve();
    expect(await twoRestThreads(env, adminClient(env))).toBe("set");
    expect(changes(railway).map((b) => b.variables)).toEqual([
      { input: { projectId: "proj-1", environmentId: "env-1", serviceId: "svc-rest", name: "GHCRTS", value: "-N2", skipDeploys: true } },
      { environmentId: "env-1", serviceId: "svc-rest" },
    ]);
  });

  it("leaves a GHCRTS that's there already alone, the owner's own included", async () => {
    for (const ghcrts of ["-N2", "-N4"]) {
      const railway = await serve({ ghcrts });
      expect(await twoRestThreads(env, adminClient(env))).toBe("already");
      expect(changes(railway)).toEqual([]);
    }
  });

  it("does nothing without the Railway connection, off Railway, or with no rest service", async () => {
    let railway = await serve({ connected: false });
    expect(await twoRestThreads(env, adminClient(env))).toBe("not connected");
    expect(railway).toEqual([]);

    railway = await serve();
    expect(await twoRestThreads({ ...env, RAILWAY_PROJECT_ID: undefined, RAILWAY_ENVIRONMENT_ID: undefined }, adminClient(env))).toBe("not on Railway");
    expect(railway).toEqual([]);

    railway = await serve({ rest: false });
    expect(await twoRestThreads(env, adminClient(env))).toBe("no rest");
    expect(changes(railway)).toEqual([]);
  });
});
