// Message Notify — Cloudflare Worker
// API + lưu lịch (D1) + scheduler (Cron mỗi phút) + Web Push (VAPID, viết bằng Web Crypto).
// Không cần cài thư viện nào.

const enc = new TextEncoder();
const MAX_PER_RUN = 10;       // số lịch xử lý tối đa mỗi phút
const MAX_SUBREQUESTS = 40;   // Workers Free: tối đa 50 subrequest / lần chạy
const MAX_ATTEMPTS = 3;
const STALE_SENDING_MS = 5 * 60 * 1000;

/* ---------- tiện ích base64url ---------- */
export function b64u(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function unb64u(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  s += "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const concat = (...arrs) => {
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
};

/* ---------- database ---------- */
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY, sender TEXT NOT NULL, message TEXT NOT NULL, avatar TEXT,
      when_ts INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL, claimed_at INTEGER, sent_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0, error TEXT)`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_due ON schedules(status, when_ts)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS subscriptions (
      endpoint TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`),
  ]);
  schemaReady = true;
}

/* ---------- VAPID keys (tự tạo ở lần chạy đầu, lưu trong D1) ---------- */
let vapidCache = null;
async function getVapid(env) {
  if (vapidCache) return vapidCache;
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
    // Dùng khóa có sẵn (định dạng của `web-push generate-vapid-keys`)
    const pub = unb64u(env.VAPID_PUBLIC_KEY);
    const jwk = {
      kty: "EC", crv: "P-256", ext: true,
      x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33, 65)), d: env.VAPID_PRIVATE_KEY,
    };
    vapidCache = { pub: env.VAPID_PUBLIC_KEY, jwk };
    return vapidCache;
  }
  let row = await env.DB.prepare("SELECT value FROM settings WHERE key='vapid'").first();
  if (!row) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
    const pub = concat(new Uint8Array([4]), unb64u(jwk.x), unb64u(jwk.y));
    const value = JSON.stringify({ pub: b64u(pub), jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d, ext: true } });
    await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('vapid', ?)").bind(value).run();
    row = await env.DB.prepare("SELECT value FROM settings WHERE key='vapid'").first();
  }
  vapidCache = JSON.parse(row.value);
  return vapidCache;
}

async function vapidJwt(env, audience, cache) {
  if (cache[audience]) return cache[audience];
  const { jwk } = await getVapid(env);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const header = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64u(enc.encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || "mailto:admin@example.com",
  })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${header}.${payload}`));
  return (cache[audience] = `${header}.${payload}.${b64u(sig)}`);
}

/* ---------- mã hóa payload Web Push (RFC 8291, aes128gcm) ---------- */
export async function encryptPayload(subscription, plaintext) {
  const uaPublic = unb64u(subscription.keys.p256dh);
  const authSecret = unb64u(subscription.keys.auth);

  const asKeys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asKeys.privateKey, 256);

  const hkdf = async (ikm, salt, info, bytes) => {
    const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
  };

  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(new Uint8Array(ecdh), authSecret, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, enc.encode("Content-Encoding: nonce\0"), 12);

  const data = concat(enc.encode(plaintext), new Uint8Array([2])); // 0x02 = bản ghi cuối
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, data));

  const header = new Uint8Array(21 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, cipher);
}

async function sendPush(env, subscription, payloadObj, jwtCache) {
  const { pub } = await getVapid(env);
  const audience = new URL(subscription.endpoint).origin;
  const jwt = await vapidJwt(env, audience, jwtCache);
  const body = await encryptPayload(subscription, JSON.stringify(payloadObj));
  const res = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${jwt}, k=${pub}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "high",
    },
    body,
  });
  if (res.status >= 200 && res.status < 300) return { ok: true };
  const text = await res.text().catch(() => "");
  return { ok: false, status: res.status, error: `HTTP ${res.status} ${text}`.slice(0, 200) };
}

/* ---------- scheduler ---------- */
function notificationPayload(item) {
  // Giống Messenger thật: tiêu đề = tên người gửi, nội dung = tin nhắn.
  return {
    title: item.sender,
    body: item.message,
    icon: "/messenger-icon-192.png",
    badge: "/messenger-icon-192.png",
    tag: item.id,
    data: { url: "/" },
  };
}

async function loadSubscriptions(env) {
  const { results } = await env.DB.prepare("SELECT endpoint, data FROM subscriptions").all();
  return results.map((r) => JSON.parse(r.data));
}

export async function dispatchDue(env, now = Date.now()) {
  await ensureSchema(env);
  // Lịch kẹt ở "đang gửi" quá lâu (worker bị ngắt giữa chừng) → trả về hàng chờ
  await env.DB.prepare("UPDATE schedules SET status='pending' WHERE status='sending' AND claimed_at < ?")
    .bind(now - STALE_SENDING_MS).run();

  const { results: due } = await env.DB.prepare(
    "SELECT * FROM schedules WHERE status='pending' AND when_ts <= ? ORDER BY when_ts, created_at, rowid LIMIT ?"
  ).bind(now, MAX_PER_RUN).all();
  if (!due.length) return { processed: 0 };

  const subs = await loadSubscriptions(env);
  const jwtCache = {};
  let subrequests = 0, processed = 0;

  for (const item of due) {
    if (subrequests + Math.max(subs.length, 1) > MAX_SUBREQUESTS) break; // phần còn lại để phút sau
    // Giành quyền xử lý: chỉ một tiến trình thắng → không gửi trùng
    const claim = await env.DB.prepare(
      "UPDATE schedules SET status='sending', claimed_at=?, attempts=attempts+1 WHERE id=? AND status='pending'"
    ).bind(now, item.id).run();
    if (claim.meta.changes !== 1) continue;
    processed++;

    if (!subs.length) {
      await env.DB.prepare("UPDATE schedules SET status='failed', error=? WHERE id=?")
        .bind("Chưa có thiết bị nào đăng ký nhận thông báo.", item.id).run();
      continue;
    }

    let delivered = 0, transient = false, lastError = "";
    for (const sub of subs) {
      subrequests++;
      try {
        const r = await sendPush(env, sub, notificationPayload(item), jwtCache);
        if (r.ok) delivered++;
        else {
          lastError = r.error;
          if (r.status === 404 || r.status === 410) {
            await env.DB.prepare("DELETE FROM subscriptions WHERE endpoint=?").bind(sub.endpoint).run();
          } else if (r.status >= 500 || r.status === 429) transient = true;
        }
      } catch (e) { lastError = String(e.message || e); transient = true; }
    }

    if (delivered > 0) {
      await env.DB.prepare("UPDATE schedules SET status='sent', sent_at=?, error=NULL WHERE id=?").bind(Date.now(), item.id).run();
    } else if (transient && item.attempts + 1 < MAX_ATTEMPTS) {
      await env.DB.prepare("UPDATE schedules SET status='pending', error=? WHERE id=?").bind(lastError, item.id).run();
    } else {
      await env.DB.prepare("UPDATE schedules SET status='failed', error=? WHERE id=?").bind(lastError || "Gửi thất bại", item.id).run();
    }
  }
  return { processed };
}

/* ---------- HTTP API ---------- */
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

const toDto = (r) => ({
  id: r.id, sender: r.sender, message: r.message, avatar: r.avatar || "💬",
  when: r.when_ts, status: r.status, sentAt: r.sent_at, error: r.error,
});

async function handleApi(request, env, url) {
  await ensureSchema(env);
  const { pathname } = url;
  const method = request.method;

  if (pathname === "/api/config" && method === "GET") {
    const { pub } = await getVapid(env);
    return json({ pushReady: true, publicKey: pub, authRequired: Boolean(env.ADMIN_KEY) });
  }

  if (env.ADMIN_KEY && request.headers.get("x-admin-key") !== env.ADMIN_KEY) {
    return json({ error: "Sai hoặc thiếu khóa quản trị." }, 401);
  }

  if (pathname === "/api/schedules" && method === "GET") {
    const { results } = await env.DB.prepare("SELECT * FROM schedules ORDER BY when_ts, created_at, rowid LIMIT 500").all();
    return json(results.map(toDto));
  }

  if (pathname === "/api/schedules" && method === "POST") {
    const b = await request.json().catch(() => ({}));
    const sender = String(b.sender || "").trim().slice(0, 80);
    const message = String(b.message || "").trim().slice(0, 500);
    const avatar = String(b.avatar || "💬").trim().slice(0, 8);
    const when = new Date(b.when).getTime();
    if (!sender || !message || !Number.isFinite(when)) {
      return json({ error: "Vui lòng nhập tên người gửi, nội dung và thời gian hợp lệ." }, 400);
    }
    if (when <= Date.now()) return json({ error: "Thời gian phải ở tương lai." }, 400);
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO schedules (id, sender, message, avatar, when_ts, status, created_at) VALUES (?,?,?,?,?,'pending',?)")
      .bind(id, sender, message, avatar, when, Date.now()).run();
    return json({ id }, 201);
  }

  const del = pathname.match(/^\/api\/schedules\/([\w-]+)$/);
  if (del && method === "DELETE") {
    const r = await env.DB.prepare("DELETE FROM schedules WHERE id=?").bind(del[1]).run();
    if (!r.meta.changes) return json({ error: "Không tìm thấy lịch." }, 404);
    return json({ ok: true });
  }

  if (pathname === "/api/push/subscribe" && method === "POST") {
    const sub = await request.json().catch(() => ({}));
    if (!sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth || !String(sub.endpoint).startsWith("https://")) {
      return json({ error: "Subscription không hợp lệ." }, 400);
    }
    await env.DB.prepare("INSERT OR REPLACE INTO subscriptions (endpoint, data, created_at) VALUES (?,?,?)")
      .bind(sub.endpoint, JSON.stringify({ endpoint: sub.endpoint, keys: sub.keys }), Date.now()).run();
    return json({ ok: true });
  }

  if (pathname === "/api/push/test" && method === "POST") {
    const subs = await loadSubscriptions(env);
    if (!subs.length) return json({ error: "Thiết bị chưa đăng ký nhận thông báo. Hãy bật thông báo trước." }, 400);
    const cache = {};
    let ok = 0, err = "";
    for (const sub of subs) {
      try {
        const r = await sendPush(env, sub, notificationPayload({ id: "test-" + Date.now(), sender: "Messenger", message: "Thông báo thử: push đã kết nối!" }), cache);
        if (r.ok) ok++;
        else {
          err = r.error;
          if (r.status === 404 || r.status === 410) await env.DB.prepare("DELETE FROM subscriptions WHERE endpoint=?").bind(sub.endpoint).run();
        }
      } catch (e) { err = String(e.message || e); }
    }
    return ok ? json({ ok: true }) : json({ error: "Push lỗi: " + err }, 500);
  }

  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await handleApi(request, env, url); }
      catch (e) { return json({ error: "Lỗi server: " + (e.message || e) }, 500); }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatchDue(env).catch((e) => console.error("dispatchDue", e)));
  },
};
