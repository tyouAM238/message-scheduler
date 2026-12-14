const $ = id => document.getElementById(id);
let config = {};

const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const b64ToBytes = s => { const p = "=".repeat((4 - s.length % 4) % 4); return Uint8Array.from(atob((s + p).replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)); };

async function api(url, opts = {}, retried = false) {
  const headers = { "Content-Type": "application/json" };
  const key = localStorage.getItem("adminKey");
  if (key) headers["x-admin-key"] = key;
  const r = await fetch(url, { ...opts, headers });
  const d = await r.json().catch(() => ({}));
  if (r.status === 401 && !retried) {
    const k = prompt("Nhập khóa quản trị (ADMIN_KEY):");
    if (k) { localStorage.setItem("adminKey", k.trim()); return api(url, opts, true); }
  }
  if (!r.ok) throw Error(d.error || "Có lỗi xảy ra");
  return d;
}

const STATUS = { pending: "Đang chờ", sending: "Đang gửi…", sent: "Đã gửi thông báo", failed: "Thất bại" };

async function refresh() {
  const list = await api("/api/schedules");
  $("schedules").innerHTML = list.length ? list.map(x => `
    <div class="schedule"><div class="emoji">${esc(x.avatar)}</div>
      <div class="details"><strong>${esc(x.sender)}</strong><p>${esc(x.message)}</p>
        <time>${new Date(x.when).toLocaleString("vi-VN")}</time>
        <div class="state">${STATUS[x.status] || x.status}</div>
        ${x.status === "failed" && x.error ? `<div class="err">${esc(x.error)}</div>` : ""}
      </div>
      <button class="delete" data-delete="${esc(x.id)}">Xóa</button></div>`).join("")
    : `<p class="hint">Chưa có lịch thông báo nào.</p>`;
  document.querySelectorAll("[data-delete]").forEach(b => b.onclick = async () => {
    if (confirm("Xóa lịch thông báo này?")) { await api("/api/schedules/" + b.dataset.delete, { method: "DELETE" }); refresh(); }
  });
}

async function setupPush() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    $("pushStatus").textContent = "Cần mở từ app đã thêm vào Màn hình chính";
    return;
  }
  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const opts = { userVisibleOnly: true, applicationServerKey: b64ToBytes(config.publicKey) };
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe(opts);
  }
  await api("/api/push/subscribe", { method: "POST", body: JSON.stringify(sub) });
  $("pushStatus").textContent = "Thiết bị đã đăng ký nhận thông báo";
}

$("scheduleForm").onsubmit = async e => {
  e.preventDefault();
  try {
    await api("/api/schedules", { method: "POST", body: JSON.stringify({
      sender: $("sender").value, message: $("message").value, avatar: $("avatar").value,
      when: new Date($("when").value).toISOString() }) });
    $("message").value = ""; $("previewMessage").textContent = "Nội dung thông báo sẽ hiện ở đây.";
    await refresh(); alert("Đã lưu lịch thông báo.");
  } catch (err) { alert(err.message); }
};
$("enablePush").onclick = async () => {
  try {
    const p = await Notification.requestPermission();
    if (p !== "granted") throw Error("Bạn chưa cho phép thông báo.");
    await setupPush(); alert("Đã đăng ký thiết bị nhận thông báo.");
  } catch (err) { alert(err.message); }
};
$("testPush").onclick = async () => {
  try { await api("/api/push/test", { method: "POST", body: "{}" }); alert("Đã gửi thông báo thử."); }
  catch (err) { alert(err.message); }
};
$("refresh").onclick = () => refresh().catch(err => alert(err.message));
["sender", "message"].forEach(id => $(id).addEventListener("input", () => {
  $("previewSender").textContent = $("sender").value || "Tên người gửi";
  $("previewMessage").textContent = $("message").value || "Nội dung thông báo sẽ hiện ở đây.";
}));

(async () => {
  try {
    if (navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
    config = await api("/api/config");
    await refresh();
    if ("Notification" in window && Notification.permission === "granted") await setupPush();
    else $("pushStatus").textContent = "Chưa bật thông báo";
  } catch (err) { $("pushStatus").textContent = "Không kết nối được server"; }
})();
