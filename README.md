# UGPhone Remote Grid

Một app Node.js duy nhất: backend API + web UI để quản lý nhiều UGPhone remote device, xem video đã decode và điều khiển cảm ứng/phím.

## Chạy nhanh

```bash
npm install
npm start          # http://localhost:8080  (hoặc PORT=8090 npm start)
```

Mở `http://localhost:8080/`, bấm **+ Thêm cookie**, đặt tên và dán cookie → máy hiện dạng lưới.

## CLI (tuỳ chọn)

```bash
cp cookie.example.json cookie.json   # điền cookie thật
npm run cli -- cookie.json devices
npm run cli -- cookie.json session
npm run cli -- cookie.json remote
```

## Cấu trúc

```
server.js              # backend: API + static + decoder proxy
lib/ugphone.js         # module lõi: proxy API, RSA sign, AES decrypt, WS control
cli.js                 # CLI dùng lib/ugphone
public/
  index.html           # UI chính
  ug.html              # trang fullscreen /ug?token=...
  app.js               # cookie manager (localStorage), lưới, điều khiển
  player.html          # iframe player (mỗi device một SDK instance)
  style.css
  vendor/bgs-sdk.js    # SDK decode/control
cookie.example.json
```

## Tính năng

- Thêm/sửa/xóa nhiều cookie, lưu `localStorage` với tên gợi nhớ
- Lấy `deviceList` cho từng cookie; cấp `device_apply` riêng cho đúng thiết bị khi mở máy
- **Lưới thiết bị**: mỗi cookie/máy là một card, có ảnh snapshot cập nhật mỗi 15 giây, trạng thái online/offline và đồng hồ đếm ngược thời gian còn lại
- **Fullscreen bằng token**: bấm vào card để mở `/ug?token=ug-xxxxxxxxxxxxxx-xxxxxxxxxxxxxxx-xxxxxxxxxxxxx`; server giữ cookie trong bộ nhớ, URL không bao giờ chứa cookie
- **Stream tất cả**: bật một lần để mọi máy online cùng chạy iframe `player.html`, chạm/vuốt trực tiếp trên từng ô
- **Auto trial**: bật nút *Auto trial* để tự nhận gói trial miễn phí 4 giờ cho tài khoản chưa có máy (chỉ dùng `pay_channel=free`, kiểm tra giá 0đ trước khi thanh toán, có cooldown 10 phút)
- Điều khiển: chạm/vuốt, Home/Back/Menu, nhập chữ
- Tìm kiếm, lọc online/offline, tự làm mới, không làm rớt stream đang chạy
- Session treo/lỗi `700702`, `700710`, `700715` được báo rõ và có nút thử lại

## API

- `POST /api/devices` `{ cookie }` — danh sách máy
- `POST /api/session` `{ cookie, service_id }` — cấp session cho một máy
- `POST /api/trial` `{ cookie, region? }` — mua trial miễn phí rồi trả danh sách máy
- `POST /api/share` `{ cookie, service_id, device }` — tạo token fullscreen 12 giờ
- `POST /api/share/resolve` `{ token }` — thông tin thiết bị sau token
- `POST /api/share/session` `{ token }` — session cho trang `/ug`
- `GET /ug?token=...` — trang stream toàn màn hình

## Giao thức

- `secret_pkey` = RSA encrypt nonce 32 ký tự bằng `UGPHONE-PUBLICKEY`
- `sign` = `md5(timestamp + nonce + loginId + accessToken)`
- Response `code 2001` = AES-CBC key `SHA256(nonce)`, IV 16 byte đầu
- Remote: `wss://<controlIp>:<controlPort>`, handshake `ShakeOnline` (7-slot flatbuffer), input: keyboard=100, touch=200, string=0

## Lưu ý

- SDK là singleton → mỗi device phải nằm trong iframe riêng.
- Decoder tải từ CDN qua `/vendor/` để tránh CORS.
- Cookie thật không được commit (đã nằm trong `.gitignore`).
