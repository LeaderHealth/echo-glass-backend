/**
 * Gateway to the instance's Supabase services, in place of Supabase's own API gateway: the browser
 * and supabase-js use this server's address as the Supabase URL (server.ts mounts it in stack mode;
 * see lib/stack.ts).
 */
import type { HttpBindings } from "@hono/node-server";
import { Hono, type Context } from "hono";
import type { Env } from "../env";
import { STORAGE_PAUSED, storageWritesPaused } from "../services/storageBucket";
import { guardAssistant, guardConsent } from "./assistants";
import { EMAILED_SIGN_INS, signedInWithin } from "./auth";
import { authMetadata, signsIdTokens, withoutOpenId } from "./authMetadata";
import { allow } from "./limit";
import { authRoute, guardLink, guardSignIn, isGuessable, NO_AUTH_MAIL, readUpTo, sendsAuthMail } from "./signInGuard";
import type { Stack } from "./stack";
import { publicUploadsFrom, type PublicUploads } from "./publicUploads";
import { guardStorage, routedPath, snapshotsFrom, verifiedClaims, type SnapshotSource } from "./storageLimits";
import { adminClient } from "./supabase";
import { connectionOf, visitorIp } from "./visitor";

type Gateway = { Bindings: HttpBindings };

/**
 * `storage`: where the storage limits' numbers come from (the database, unless a test says
 * otherwise). `jwtSecret`: what the instance's services sign tokens with (JWT_SECRET, which stack
 * mode always has), so the limits know who's really uploading. `uploads`: the records and daily
 * counts that hold uploads through the links the server makes for people without an account
 * (lib/publicUploads.ts).
 */
export function gateway(
  env: Env,
  stack: Stack,
  {
    storage = snapshotsFrom(() => adminClient(env)),
    jwtSecret = (env as Env & { JWT_SECRET?: string }).JWT_SECRET,
    uploads = publicUploadsFrom(env),
  }: { storage?: SnapshotSource; jwtSecret?: string; uploads?: PublicUploads } = {},
) {
  const routes = new Hono<Gateway>();
  const visitor = (c: Context<Gateway>) => visitorIp(env, c.req.raw.headers, connectionOf(c.env));
  // Auth's discovery documents, fixed for AI assistants' connectors (lib/authMetadata.ts).
  for (const doc of ["oauth-authorization-server", "openid-configuration"]) {
    routes.get(`/auth/v1/.well-known/${doc}`, async (c) => {
      const issuer = `${(env.APP_URL ?? new URL(c.req.url).origin).replace(/\/$/, "")}/auth/v1`;
      const metadata = await authMetadata([`${stack.auth.replace(/\/$/, "")}/.well-known/${doc}`], stack.auth, issuer);
      if (!metadata) return c.json({ message: "This part of Echo Glass is still starting. Try again in a moment." }, 503);
      return c.json(metadata, 200, { "Cache-Control": "public, max-age=300" });
    });
  }
  // An AI assistant's token only reads here unless the person allowed it to change things, and never
  // changes their sign-in (lib/assistants.ts)...
  routes.all("/auth/v1/*", async (c) => {
    const address = visitor(c);
    const send = (request: Request) => forward(request, stack.auth, "/auth/v1", address);
    let incoming = c.req.raw;
    // A connector's sign-in asking for an ID token Auth can't sign goes ahead without one.
    const plain = c.req.method === "GET" && c.req.path === "/auth/v1/oauth/authorize" ? withoutOpenId(new URL(incoming.url)) : null;
    if (plain && !(await signsIdTokens(`${stack.auth.replace(/\/$/, "")}/.well-known/jwks.json`))) incoming = new Request(plain, incoming);
    // Signing an app up with Auth's OAuth server needs no sign-in: a few an hour from each visitor.
    if (registersApp(incoming) && !asServer(incoming, jwtSecret) && !(await allow(env, `oauth-register:ip:${address}`, APP_SIGN_UPS, 3600))) {
      return c.json({ code: 429, error_code: "over_request_rate_limit", msg: "Too many apps signed up from here. Try again in an hour." }, 429, { "Retry-After": "3600" });
    }
    return withinSize(incoming, MAX_AUTH_BODY, jwtSecret, "/auth/v1", (sized) =>
      // ...and only someone on a team connects one (a sub's sign-in can't).
      guardConsent(env, sized, "/auth/v1", (consented) =>
        guardAssistant(env, consented, "/auth/v1", async (request) => {
          const url = new URL(request.url);
          const route = authRoute(url, "/auth/v1");
          // An emailed link is redeemed only with this server's signature on its token, and Auth's
          // own emails (which would make tokens without one, or replace a link someone is waiting
          // on) are only ever asked for by this server (lib/signInGuard.ts).
          if (route === "/verify") return guardLink(env, request, send);
          if (sendsAuthMail(route) && !asServer(request, jwtSecret)) return Response.json({ code: 403, error_code: "validation_failed", msg: NO_AUTH_MAIL }, { status: 403 });
          return isGuessable(request.method, url, "/auth/v1") ? guardSignIn(env, request, send) : guardPasswordChange(request, jwtSecret, send);
        }),
      ),
    );
  });
  routes.all("/rest/v1/*", (c) =>
    withinSize(c.req.raw, MAX_REST_BODY, jwtSecret, "/rest/v1", (sized) => guardAssistant(env, sized, "/rest/v1", (request) => forward(request, stack.rest, "/rest/v1", visitor(c)))),
  );
  routes.all("/storage/v1/*", async (c) => {
    // While storage switches between the volume and a bucket, uploads are turned away for a minute
    // or two so none land in the place being left (services/storageBucket.ts). Opening files,
    // signing links to them, listing and deleting carry on.
    if (storageWritesPaused() && storesFile(c.req.raw)) {
      return c.json({ statusCode: "503", error: "Moving", message: STORAGE_PAUSED }, 503, { "Retry-After": "30" });
    }
    if (throughS3(c.req.raw)) {
      return c.json({ statusCode: "403", error: "Forbidden", message: NO_S3 }, 403);
    }
    if (copiesAsPerson(c.req.raw, jwtSecret)) {
      return c.json({ statusCode: "403", error: "Forbidden", message: "Echo Glass copies and moves stored files itself. Upload the file where you want it instead." }, 403);
    }
    if (unsizedUpload(c.req.raw)) {
      return c.json({ statusCode: "411", error: "Length Required", message: "Send the file's size (Content-Length) with the upload, or send it as a form." }, 411);
    }
    // The upload's size goes along: Storage checks a file sent as the bare body against
    // FILE_SIZE_LIMIT by it (a form's file it checks as it arrives).
    const request = c.req.raw;
    const send = (r: Request) => forward(r, stack.storage, "/storage/v1", visitor(c), { "x-forwarded-prefix": "/storage/v1" }, true);
    // A signed-in person's upload over the company's storage limit, or their own, is refused before
    // anything is stored (lib/storageLimits.ts); so is one through a link the server made for
    // someone without an account that's bigger than it was made for, or past the day's worth.
    const links = { uploads, visitor: visitor(c) };
    const res = await guardAssistant(env, request, "/storage/v1", (r) => (storesFile(r) ? guardStorage(storage, jwtSecret, r, send, links) : send(r)));
    return safeFile(request, res);
  });
  return routes;
}

/**
 * The most a request to the Data API or to Auth may send, from anyone but this server itself (which
 * reaches the services through this gateway in an instance). Far past the biggest the app sends (a
 * batch of an import, a drawing, a contract), and far short of what would tie the services up.
 * Storage has its own limits (lib/storageLimits.ts).
 */
export const MAX_REST_BODY = 20 * 1024 * 1024;
export const MAX_AUTH_BODY = 1024 * 1024;

/**
 * A request whose body is bigger than `max` is turned away before the service reads it: by its
 * Content-Length when it says one, or as it arrives when it doesn't.
 */
async function withinSize(request: Request, max: number, secret: string | undefined, prefix: string, next: (request: Request) => Promise<Response>): Promise<Response> {
  if (!request.body || asServer(request, secret)) return next(request);
  const tooLarge = () =>
    prefix === "/auth/v1"
      ? Response.json({ code: 413, error_code: "request_too_large", msg: "That request is too large." }, { status: 413 })
      : Response.json({ code: "PGRST413", message: "That's too much to send at once. Send it in smaller parts.", details: null, hint: null }, { status: 413 });
  const length = request.headers.get("content-length");
  if (length !== null) return Number(length) > max ? tooLarge() : next(request);
  let size = 0;
  let over = false;
  const counted = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size <= max) return controller.enqueue(chunk);
        over = true;
        controller.error(new Error("The request is too large."));
      },
    }),
  );
  const res = await next(new Request(request.url, { method: request.method, headers: request.headers, body: counted, duplex: "half" } as RequestInit)).catch((error: unknown) => {
    if (over) return null;
    throw error;
  });
  return over || !res ? tooLarge() : res;
}

/** Sign-ups of AI assistants' apps with Auth's OAuth server (which needs no sign-in) from one visitor, an hour. */
export const APP_SIGN_UPS = 30;

/** An app signing itself up with Auth's OAuth server (dynamic client registration), by any spelling of its path. */
const registersApp = (request: Request) => request.method.toUpperCase() === "POST" && authRoute(new URL(request.url), "/auth/v1") === "/oauth/clients/register";

/**
 * What a change to the signed-in person's account may carry (Auth's PUT /user). Never an email or
 * phone: Auth takes a new one at once (MAILER_AUTOCONFIRM), with nothing sent to the old address, so
 * whoever held a session for 15 minutes after a sign-in link could move the account to themselves
 * for good. Crewtavo itself never changes them there, and a request that asks for one is refused
 * (NO_SIGN_IN_CHANGE) rather than answered as done with the email or phone left out.
 */
const USER_FIELDS = ["password", "nonce", "data", "channel", "code_challenge", "code_challenge_method"];
/** How long after opening a reset, invitation or sign-in link a new password can be chosen. */
export const PASSWORD_LINK_SECONDS = 15 * 60;
export const PASSWORD_LINK_STALE = "That link was opened more than 15 minutes ago. Use Forgot password on the sign-in page to get a new one.";
export const PASSWORD_TOO_SHORT = "Use at least 8 characters for your password.";
export const NO_SIGN_IN_CHANGE = "Echo Glass doesn't change the email or phone someone signs in with.";

/**
 * A new password straight through Auth (PUT /auth/v1/user with a password) only within 15 minutes of
 * opening a reset, invitation or sign-in link (the app's "Choose a new password" screen). Anywhere
 * else it's changed in Crewtavo with the current one (POST /api/account/password), so a leftover or
 * stolen session can't set its own and then pass every password check (lib/auth.ts confirmPassword).
 * Auth reads the body's names whatever their case, so it gets exactly what was checked here, in a
 * body with one spelling of each field, as the sign-in guard does.
 */
async function guardPasswordChange(request: Request, secret: string | undefined, send: (request: Request) => Promise<Response>): Promise<Response> {
  let path = new URL(request.url).pathname.slice("/auth/v1".length);
  try {
    path = decodeURIComponent(path);
  } catch {
    // Auth turns away a path it can't read.
  }
  if (["GET", "HEAD", "OPTIONS"].includes(request.method) || path.replace(/\/+/g, "/").replace(/\/$/, "").toLowerCase() !== "/user") return send(request);
  const text = await readUpTo(request, 64 * 1024);
  let parsed: unknown = null;
  try {
    parsed = text === null ? null : JSON.parse(text);
  } catch {
    // Not JSON: refused below.
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return Response.json({ code: 400, error_code: "bad_json", msg: "Send the change as JSON." }, { status: 400 });
  // By any spelling, as Auth reads them; said, so nobody takes the rest going through for the change having been made.
  if (Object.keys(parsed).some((name) => ["email", "phone"].includes(name.toLowerCase()))) {
    return Response.json({ code: 403, error_code: "validation_failed", msg: NO_SIGN_IN_CHANGE }, { status: 403 });
  }
  const fields: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(parsed)) if (USER_FIELDS.includes(name.toLowerCase())) fields[name.toLowerCase()] = value;
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if ("password" in fields && !signedInWithin(verifiedClaims(token, secret), EMAILED_SIGN_INS, PASSWORD_LINK_SECONDS)) {
    return Response.json({ code: 403, error_code: "reauthentication_needed", msg: PASSWORD_LINK_STALE }, { status: 403 });
  }
  // As POST /api/account/password asks; an instance made before GOTRUE_PASSWORD_MIN_LENGTH still has Auth's 6.
  if (typeof fields.password === "string" && fields.password.length < 8) {
    return Response.json({ code: 422, error_code: "weak_password", msg: PASSWORD_TOO_SHORT }, { status: 422 });
  }
  return send(new Request(request.url, { method: request.method, headers: request.headers, body: JSON.stringify(fields) }));
}

/**
 * The POSTs to Storage that only read: a signed link to one file (sign/<bucket>/<name>) or to
 * several (sign/<bucket>), and a folder's listing (list/<bucket>, list-v2/<bucket>). Exactly these
 * routes and only as POSTs: Storage's router takes anything else under them (a PUT, or a longer
 * path) as an upload into a bucket named "sign" or "list".
 */
const READS_BY_POST = /^\/storage\/v1\/object\/(?:sign\/[^/]+(?:\/.+)?|list\/[^/]+|list-v2\/[^/]+)$/;

/**
 * Whether a request to Storage can put a file where Storage keeps them: an upload (POST or PUT to
 * object/<bucket>/<name>), a signed upload (object/upload/sign/...), a resumable one
 * (upload/resumable), a copy or a move (object/copy, object/move), and anything else that isn't
 * known to only read or delete. These wait while storage switches over. Opening a file (GET),
 * checking one or a resumable upload's progress (HEAD), signing links and listing (the POSTs
 * above), and deleting carry on. The path is checked as it's forwarded, still encoded, so a
 * disguised one never passes as a read; and a method named in X-HTTP-Method-Override is checked
 * too (Storage goes by the request's own method, but this only has to be cautious).
 */
export function storesFile(request: Request): boolean {
  const path = new URL(request.url).pathname;
  const override = request.headers.get("x-http-method-override");
  return [request.method, ...(override ? [override] : [])].some((method) => {
    const verb = method.trim().toUpperCase();
    if (["GET", "HEAD", "OPTIONS", "DELETE"].includes(verb)) return false;
    return !(verb === "POST" && READS_BY_POST.test(path));
  });
}

/** Storage's S3 address (s3/...), as Storage's router reads the path. */
const S3 = /^\/storage\/v1\/s3(?:\/|$)/;

export const NO_S3 = "Echo Glass doesn't use Storage's S3 address. Open and upload files in Echo Glass.";

/**
 * A request to Storage's S3 address, to read or to write. Storage takes those from anyone signed in
 * (their token as the S3 session token, with the public anon key). An upload there would go in past
 * the storage limits (lib/storageLimits.ts), and a file read there can be asked for as any type,
 * web page included, from this server's own address. Nothing in Crewtavo uses it, so it's closed.
 */
export function throughS3(request: Request): boolean {
  const path = routedPath(new URL(request.url).pathname);
  // A path that can't be decoded isn't one of Storage's routes at all: Storage turns it down.
  return path !== null && (S3.test(path) || S3.test(path.toLowerCase().replace(/\/+/g, "/")));
}

/** Whether a request carries this server's own key (the service role's), not a person's token. */
function asServer(request: Request, secret: string | null | undefined): boolean {
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  return verifiedClaims(token, secret)?.role === "service_role";
}

/** Storage's copy and move (object/copy, object/move), as its router reads the path. */
const COPY_OR_MOVE = /^\/storage\/v1\/object\/(?:copy|move)\/?$/;

/**
 * A copy or a move asked for by anyone but this server. Crewtavo copies and moves stored files only
 * as itself (Drive's restore from the Trash, for one), and a person's copy would put a file into a
 * folder the storage limits guard without the limits seeing it (lib/storageLimits.ts), so people
 * can't.
 */
export function copiesAsPerson(request: Request, secret: string | null | undefined): boolean {
  if (!storesFile(request)) return false;
  const path = routedPath(new URL(request.url).pathname);
  if (path === null || !COPY_OR_MOVE.test(path)) return false;
  return !asServer(request, secret);
}

/** Stored files a browser may show in place: PDFs and photos. Not SVG drawings, which can run scripts. */
const SHOWN_INLINE = new Set(["application/pdf", "image/jpeg", "image/png", "image/heic", "image/heif", "image/webp", "image/gif"]);

/**
 * A stored file, as served from this server's own address (where the app and its sign-in live).
 * Storage serves a file with whatever type it was uploaded with, so a file someone uploaded as a web
 * page (a sub's "paperwork", say) would run as the app when the office opened it. Every file is
 * served as exactly its type (nosniff); anything but a PDF or a photo downloads instead of opening,
 * and if it's opened anyway it runs in a sandbox with nothing allowed. (PDFs aren't sandboxed:
 * Chrome won't show a PDF in a sandboxed page.) Everything Storage answers a GET with is treated
 * this way, wherever under Storage it came from: which of its addresses serve files is Storage's
 * to change, and its own answers (lists, statuses) are read by code, which the headers don't touch.
 */
export function safeFile(request: Request, res: Response): Response {
  if (!["GET", "HEAD"].includes(request.method)) return res;
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  const type = (headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (res.ok && !SHOWN_INLINE.has(type)) {
    const named = headers.get("content-disposition")?.match(/;\s*filename\*?=.*$/i)?.[0] ?? "";
    headers.set("Content-Disposition", `attachment${named}`);
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * A file sent to Storage as the bare body, without saying how big it is (a chunked upload).
 * Storage would take it whatever its size, so it's refused here. Forms are fine without a length.
 */
export function unsizedUpload(request: Request): boolean {
  if (!["POST", "PUT", "PATCH"].includes(request.method) || !request.body) return false;
  if (request.headers.has("content-length")) return false;
  return !(request.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data");
}

/** `keepLength`: pass the body's length on (only where the body is passed on untouched). */
async function forward(request: Request, upstream: string, prefix: string, visitor: string, extra: Record<string, string> = {}, keepLength = false): Promise<Response> {
  const incoming = new URL(request.url);
  const target = new URL(upstream);
  target.pathname = target.pathname.replace(/\/$/, "") + (incoming.pathname.slice(prefix.length) || "/");
  target.search = incoming.search;
  const headers = new Headers(request.headers);
  // Hop-by-hop headers describe the browser's connection to this server, not the next one (fetch
  // refuses some of them outright, e.g. a chunked upload's transfer-encoding or expect: 100-continue).
  for (const name of ["host", "connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "expect", "proxy-authorization", "proxy-connection", "accept-encoding"]) headers.delete(name);
  // A guard may have put a different body in (the sign-in guard does), so the length goes along only
  // when asked; fetch then sends exactly that many bytes, or fails the request.
  if (!keepLength) headers.delete("content-length");
  headers.set("x-forwarded-host", incoming.host);
  headers.set("x-forwarded-proto", request.headers.get("x-forwarded-proto") ?? incoming.protocol.replace(":", ""));
  // The visitor's address as this deployment's proxy gave it, not whatever the visitor sent: Auth
  // records it with each sign-in (from the first X-Forwarded-For entry), and Storage logs it.
  headers.set("x-forwarded-for", visitor);
  headers.set("x-real-ip", visitor);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  const hasBody = !["GET", "HEAD"].includes(request.method);
  try {
    const res = await fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
      ...(hasBody ? { duplex: "half" } : {}),
    } as RequestInit);
    const out = new Headers(res.headers);
    // fetch already decoded the body.
    for (const name of ["content-encoding", "content-length", "transfer-encoding", "connection"]) out.delete(name);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
  } catch (error) {
    console.error(`Gateway: ${target.host} didn't answer`, (error as Error).message);
    return Response.json({ message: "This part of Echo Glass is still starting. Try again in a moment." }, { status: 503 });
  }
}
