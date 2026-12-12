// Abuse protection for the API: same-origin check, body size cap, per-IP rate
// limits, and a Turnstile-backed session cookie.
//
// Session flow: the page solves an (invisible) Turnstile challenge, POSTs the
// token to /session, and gets back an HMAC-signed, HttpOnly cookie valid for
// SESSION_TTL_S. /search requires that cookie, so each Turnstile solve covers
// many searches (tokens are single-use and slow to verify).
//
// Needs: SEARCH_LIMITER and SESSION_LIMITER rate limit bindings, secrets
// TURNSTILE_SECRET and SESSION_SECRET (random string used to sign cookies).

const SESSION_COOKIE = "sw_session";
const SESSION_TTL_S = 60 * 60;
const MAX_BODY_BYTES = 16 * 1024; // a 384-float vector is ~8 KB of JSON

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const clientIp = (request) => request.headers.get("CF-Connecting-IP") ?? "unknown";

// Browsers always send Origin on POST fetches; reject other sites' pages and
// clients that don't send it. (Non-browser clients can fake it, which is what
// the rate limits and Turnstile are for.)
export function checkRequest(request) {
  if (request.method !== "POST") throw new HttpError(405, "method not allowed");
  if (request.headers.get("Origin") !== new URL(request.url).origin) throw new HttpError(403, "forbidden");
  const length = Number(request.headers.get("Content-Length") ?? 0);
  if (length > MAX_BODY_BYTES) throw new HttpError(413, "request too large");
}

export async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "request too large");
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
}

export async function rateLimit(limiter, request) {
  const { success } = await limiter.limit({ key: clientIp(request) });
  if (!success) throw new HttpError(429, "too many requests, slow down");
}

// --- session cookie ---------------------------------------------------------

const encoder = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(request, name) {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

export async function requireSession(request, env) {
  const value = readCookie(request, SESSION_COOKIE);
  const [expires, sig] = value?.split(".") ?? [];
  const valid =
    expires && sig && Number(expires) > Date.now() / 1000 && timingSafeEqual(sig, await hmac(env.SESSION_SECRET, expires));
  if (!valid) throw new HttpError(401, "session expired");
}

async function verifyTurnstile(env, token, request) {
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  form.append("remoteip", clientIp(request));
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const outcome = await res.json();
  return outcome.success === true;
}

// POST /session { token } -> sets the session cookie.
export async function createSession(request, env) {
  const { token } = (await readJson(request)) ?? {};
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) throw new HttpError(400, "missing token");
  if (!(await verifyTurnstile(env, token, request))) throw new HttpError(403, "bot check failed");

  const expires = String(Math.floor(Date.now() / 1000) + SESSION_TTL_S);
  const cookie = `${SESSION_COOKIE}=${expires}.${await hmac(env.SESSION_SECRET, expires)}; Max-Age=${SESSION_TTL_S}; Path=/; HttpOnly; Secure; SameSite=Strict`;
  return Response.json({ expires: Number(expires) }, { headers: { "Set-Cookie": cookie } });
}
