# GDT Check – Chrome Extension

![GDT Check gợi ý mã xác nhận trên trang tra cứu của Cục Thuế](docs/screenshot.png)

Extension Chrome (Manifest V3) gợi ý và tự động điền mã xác nhận (CAPTCHA) trên trang tra cứu người nộp thuế của Cục Thuế: `https://tracuunnt.gdt.gov.vn/tcnnt/mstdn.jsp`.

Nhận diện ảnh CAPTCHA chạy **hoàn toàn cục bộ** trong trình duyệt bằng Tesseract.js (bản legacy engine, đã đóng gói sẵn WASM + model tiếng Anh). Extension không gửi ảnh, mã số thuế hay dữ liệu tra cứu ra bất kỳ máy chủ nào.

## Cách hoạt động

1. Người dùng mở trang tra cứu của Cục Thuế và nhập mã số thuế.
2. Khi người dùng bấm vào ô **Mã xác nhận**, extension đọc ảnh CAPTCHA hiện tại và **tự động điền** mã gợi ý vào ô (có thể sửa lại nếu cần). Nếu ô đang có mã do người dùng tự nhập, extension giữ nguyên và chỉ hiện nút **Điền mã** để thay thế.
3. Người dùng **tự bấm Tra cứu** — extension không bao giờ tự gửi form.
4. Nếu Cục Thuế báo sai mã xác nhận (chưa có kết quả), extension tự đọc và điền lại mã mới cho lần thử tiếp theo.
5. Khi Cục Thuế đã trả kết quả (tìm thấy người nộp thuế hoặc thông báo không tìm thấy), extension dừng tự động điền.

## Cài đặt (Load unpacked)

1. Tải mã nguồn repo này về máy hoặc tải bản đóng gói tại [Releases](https://github.com/nhhaituhpy-hue/gdt-check-chrome-extension/releases/latest) (`gdt-check-chrome-extension-v1.0.2.zip`).
2. Nếu tải file zip, giải nén ra một thư mục (bên trong phải thấy `manifest.json`).
3. Mở Chrome → `chrome://extensions`.
4. Bật **Developer mode** (Chế độ dành cho nhà phát triển).
5. Bấm **Load unpacked** và chọn thư mục chứa `manifest.json`.
6. Ghim biểu tượng **GDT Check** lên thanh công cụ để dễ nhận biết.

## Quyền truy cập

- `https://tracuunnt.gdt.gov.vn/*`: chỉ chạy content script trên trang tra cứu của Cục Thuế.
- Không xin quyền `storage`, `tabs`, `scripting` hay bất kỳ quyền nào khác.
- Không có mã từ xa; toàn bộ mã nguồn và mô hình OCR nằm trong gói extension.

## Cấu trúc

```
manifest.json                 Manifest V3
content.js                    Luồng gợi ý / điền mã / theo dõi kết quả trên trang GDT
ocr.html, ocr.js              Trang OCR ẩn (iframe extension) + tiền xử lý ảnh + Tesseract
popup.html                    Popup hướng dẫn sử dụng
icons/                        Logo MST Checker (16/32/48/128)
vendor/                       Tesseract.js, worker, WASM core và eng.traineddata.gz
```

## Ghi chú kỹ thuật

- Ảnh CAPTCHA của Cục Thuế có 5 ký tự gồm chữ thường và chữ số. Extension cắt nền, phóng to 4×, tạo 4 biến thể nhị phân (gốc, nhị phân, ngưỡng mỏng, co xói mòn) và chạy 5 lượt nhận diện Tesseract legacy; kết quả được chọn theo độ tin cậy trung bình, ưu tiên đồng thuận giữa các lượt và nhân trọng số 2 cho biến thể co xói mòn (ổn định nhất trên mẫu thử cục bộ).
- OCR chạy trong iframe có origin `chrome-extension://` để không bị CSP của trang GDT ảnh hưởng; giao tiếp với content script qua `postMessage`.
- Tối ưu tốc độ: worker OCR được khởi động sớm (prewarm) ngay khi trang tra cứu tải xong; các biến thể ảnh được truyền sang worker dưới dạng PNG data URL thay vì canvas (tránh `canvas.toBlob()` chậm trong iframe ẩn). Sau khi prewarm, một lần nhận diện 5 lượt mất khoảng 0,5 giây (đo trên Chromium headless; trước tối ưu ~5,5 giây).
- Kết quả nhận diện chỉ là **gợi ý**. Người dùng luôn là người quyết định điền mã và bấm tra cứu.
- Trạng thái "đã bấm tra cứu" được lưu trong `sessionStorage` của tab, tự xoá khi có kết quả.

## Giấy phép

MIT
