# Message Notify (Cloudflare) — thông báo kiểu Messenger theo lịch

Đây là **thông báo đẩy của web app (Phương án A)**, không phải tin nhắn Messenger thật và không kết nối Facebook.

## Vì sao chuyển sang Cloudflare
- Cron mỗi phút của Cloudflare gọi scheduler → **không bị "ngủ"** như Render Free.
- Lịch lưu trong **D1 (database)** → không mất khi deploy lại.
- Khóa VAPID **tự tạo** ở lần chạy đầu → không cần chạy lệnh nào.
- Gói Free, không cần thẻ. Giờ gửi có độ trễ tối đa khoảng 1 phút (cron nhỏ nhất là 1 phút).

## Cấu trúc
- `src/worker.js` — API, scheduler, gửi push
- `public/` — giao diện, service worker, icon
- `wrangler.jsonc` — cấu hình (cron mỗi phút, database D1 tự tạo)

## Deploy từ iPhone
1. Đưa toàn bộ file lên một repo GitHub (giữ nguyên thư mục `public/` và `src/`). Xóa `server.js` cũ nếu có.
2. Tạo tài khoản tại dash.cloudflare.com → **Workers & Pages → Create → Import a repository** → chọn repo.
3. Giữ nguyên tên `message-notify`, bấm **Deploy**. Cloudflare tự tạo database D1 và cron.
4. Vào Worker → **Settings → Variables and Secrets → Add**, chọn loại **Secret**:
   - `ADMIN_KEY` = khóa bạn tự đặt (để người khác không dùng được app)
   - `VAPID_SUBJECT` = `mailto:email-that-cua-ban@gmail.com`
   Bấm **Deploy** lại nếu được hỏi.
5. Mở địa chỉ `https://message-notify.<tên-bạn>.workers.dev` bằng **Safari**.

## Nhận thông báo trên iPhone
1. Safari → Chia sẻ → **Thêm vào Màn hình chính** (tên mặc định "Messenger", có thể sửa).
2. Mở app từ biểu tượng mới, nhập ADMIN_KEY khi được hỏi.
3. Bấm **Bật thông báo trên thiết bị** → Cho phép → **Gửi thông báo thử**.
4. Nếu trước đó đã thêm bản cũ (Render), hãy xóa biểu tượng cũ rồi thêm lại, vì iOS giữ tên và icon cũ.

## Giới hạn
- iOS chỉ hiện thông báo web với icon và tên của app đã thêm vào Màn hình chính; không thể giống Messenger thật 100%.
- Cloudflare Free: 100.000 request/ngày, 100.000 lượt ghi D1/ngày — dư rất nhiều cho việc cá nhân.
- Không có thông báo nào là tin nhắn Messenger thật.
