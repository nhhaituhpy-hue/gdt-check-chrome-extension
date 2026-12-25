# GDT Check – Chrome Extension

![GDT Check gợi ý mã xác nhận trên trang tra cứu của Cục Thuế](docs/screenshot.png)

Extension Chrome (Manifest V3) gợi ý và tự động điền mã xác nhận (CAPTCHA) trên trang tra cứu người nộp thuế của Cục Thuế: `https://tracuunnt.gdt.gov.vn/tcnnt/mstdn.jsp`.

Nhận diện ảnh CAPTCHA chạy **hoàn toàn cục bộ** trong trình duyệt: mô hình AI nhỏ (CRNN, ONNX Runtime Web WASM) đã huấn luyện trên CAPTCHA thật của Cục Thuế, dự phòng bằng Tesseract.js legacy. Extension không gửi ảnh, mã số thuế hay dữ liệu tra cứu ra bất kỳ máy chủ nào.

## Cách hoạt động

1. Người dùng mở [trang tra cứu](https://tracuunnt.gdt.gov.vn/tcnnt/mstdn.jsp) của Cục Thuế và nhập mã số thuế.
2. Khi người dùng bấm vào ô **Mã xác nhận**, extension đọc ảnh CAPTCHA hiện tại và **tự động điền** mã gợi ý vào ô (có thể sửa lại nếu cần). Nếu ô đang có mã do người dùng tự nhập, extension giữ nguyên và chỉ hiện nút **Điền mã** để thay thế.
3. Người dùng **tự bấm Tra cứu** — extension không bao giờ tự gửi form.
4. Nếu Cục Thuế báo sai mã xác nhận (chưa có kết quả), extension tự đọc và điền lại mã mới cho lần thử tiếp theo.
5. Khi Cục Thuế đã trả kết quả (tìm thấy người nộp thuế hoặc thông báo không tìm thấy), extension dừng tự động điền.

## Cài đặt (Load unpacked)

1. Tải mã nguồn repo này về máy hoặc tải bản đóng gói tại [Releases](https://github.com/nhhaituhpy-hue/gdt-check-chrome-extension/releases/latest) (`gdt-check-chrome-extension-v1.1.1.zip`).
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
ocr.html, ocr.js              Trang OCR ẩn (iframe extension): tiền xử lý ảnh + CRNN ONNX + Tesseract dự phòng
popup.html                    Popup hướng dẫn sử dụng
icons/                        Logo MST Checker (16/32/48/128)
vendor/ort/                   ONNX Runtime Web (ort.wasm.min.js + WASM SIMD)
vendor/model/                 captcha_crnn.onnx (mô hình CRNN 1M tham số, 3.8 MB)
vendor/                       Tesseract.js, worker, WASM core và eng.traineddata.gz (dự phòng)
```

## Ghi chú kỹ thuật

- Ảnh CAPTCHA của Cục Thuế có 5 ký tự gồm chữ thường và chữ số.
- **Nhận diện chính (CRNN ONNX)**: cắt vùng chữ, chuẩn hoá về 40×160, chạy mạng CNN + BiLSTM + CTC (~1M tham số) bằng ONNX Runtime Web WASM; giải mã CTC tham lam, chỉ chấp nhận kết quả đúng 5 ký tự. Mô hình được huấn luyện trên 3.525 CAPTCHA thật thu từ `tracuunnt.gdt.gov.vn/tcnnt/captcha.png` (2.194 nhãn đồng thuận từ Tesseract, 154 nhãn duyệt thủ công, 807 nhãn tự gán độ tin cậy cao). Độ chính xác đo trên tập kiểm thử sạch: 47/50 (94%); trên 30 mẫu độc lập khác: 29/30 (96,7%). Thời gian nhận diện ~40ms/ảnh (lần điền đầu ~110ms sau prewarm).
- **Dự phòng (Tesseract legacy 5 lượt)**: cắt nền, phóng to 4×, tạo 4 biến thể nhị phân (gốc, nhị phân, ngưỡng mỏng, co xói mòn) và chạy 5 lượt nhận diện; kết quả chọn theo độ tin cậy trung bình, ưu tiên đồng thuận và nhân trọng số 2 cho biến thể co xói mòn. Chỉ dùng khi mô hình CRNN lỗi hoặc trả về kết quả không hợp lệ. Độ chính xác ~80%.
- OCR chạy trong iframe có origin `chrome-extension://` để không bị CSP của trang GDT ảnh hưởng; giao tiếp với content script qua `postMessage`.
- Tối ưu tốc độ: mô hình được khởi động sớm (prewarm) ngay khi trang tra cứu tải xong; các biến thể ảnh truyền sang worker dưới dạng PNG data URL thay vì canvas (tránh `canvas.toBlob()` chậm trong iframe ẩn).
- Kết quả nhận diện chỉ là **gợi ý**. Người dùng luôn là người quyết định điền mã và bấm tra cứu.
- Trạng thái "đã bấm tra cứu" được lưu trong `sessionStorage` của tab, tự xoá khi có kết quả.

## Giấy phép

MIT
