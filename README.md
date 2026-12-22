# Bot Discord Nối Từ Tiếng Việt

Bot Discord chơi nối từ tiếng Việt (Node.js / CommonJS / `discord.js` v14) đã được nâng cấp bộ kiểm duyệt từ nối **Luật cứng + 3 tầng tra cứu** và tách riêng dữ liệu gốc / cache động / blacklist.

## Kiến trúc kiểm duyệt từ nối

1. **Tiền kiểm (Luật cứng — `hard_rule`):**
   - Chuẩn hóa tiếng Việt (`games/wordconnect/vnNormalize.js`): Unicode `NFC`, chữ thường, cắt/gộp khoảng trắng, chuẩn hóa dấu cũ/mới (`hoá` ↔ `hóa`, `thuỷ` ↔ `thủy`, `oà`/`òa`, `oè`/`òe`, `uỷ`/`ủy`, `kì` ↔ `kỳ`...), bảo vệ phụ âm đầu `gi-` và `qu-`.
   - Đúng **2 tiếng tiếng Việt**, chỉ chứa chữ cái (không số, không dấu câu, không ký tự đặc biệt).
   - Chặn 1 người chơi gửi 2 lượt liên tiếp (bật/tắt qua `ENFORCE_CONSECUTIVE_TURN`).
   - Tiếng đầu phải khớp tiếng cuối từ trước (so sánh sau chuẩn hóa).
   - Từ mới chưa lặp lại trong ván hiện tại.
   - Sai bất kỳ luật cứng nào → thả `❌` ngay, **không** gọi API/AI.
2. **Tầng 1 — RAM (`ram`):**
   - Tra cứu `O(1)` trên `data/wordPairs.json` (từ điển gốc chỉ đọc), `data/customWords.json` (từ hợp lệ động) và `data/blacklist.json` (từ `INVALID` đã xác nhận).
3. **Tầng 2 — API từ điển online (`dict_api`):**
   - `GET https://dict.minhqnd.com/api/v1/lookup?word={encoded}&lang=vi` (timeout 3s, bật/tắt qua `ENABLE_DICT_API`).
   - Tìm thấy định nghĩa tiếng Việt → `VALID`, lưu ngay vào RAM + `customWords.json` (`source: "api"`).
   - Lỗi mạng / timeout / `404` / không có định nghĩa → **không** ghi blacklist, chuyển sang Tầng 3.
4. **Tầng 3 — AI Fallback (`ai:<provider>`):**
   - Chuỗi OpenAI-compatible đọc hoàn toàn từ `.env`: **Gemini → Groq**.
   - Parse nghiêm ngặt chỉ nhận đúng nhãn `INVALID` hoặc `VALID` (kiểm tra `INVALID` trước).
   - Trả `VALID` → lưu `customWords.json` (`source: "ai"`).
   - Trả `INVALID` → lưu `blacklist.json` (`source: "ai"`).
   - Tất cả provider đều lỗi / HTTP 429 / timeout / output rác → trả `UNKNOWN`, thả `⚠️`, nhắc người chơi thử lại sau, **không** ghi blacklist và **không** reset lượt chơi.

## Lệnh Admin (hot-reload, không cần restart bot)

- `/addword <word>`: Chuẩn hóa, kiểm tra 2 tiếng, thêm vào `customWords.json` (`source: "admin"`), tự gỡ khỏi `blacklist.json` nếu có.
- `/removeword <word> [blacklist]`: Xóa khỏi tập hợp lệ và mặc định đưa vào `blacklist.json` (`blacklist: true`).
- `/checkword <word> [dryrun]`: Kiểm tra từ được duyệt ở tầng nào (mặc định `dryrun: true` để không ghi cache).

## Cài đặt & Chạy

```bash
cp .env.example .env
# Điền TOKEN, CLIENT_ID và API key AI (Gemini / Groq)
npm install
npm run start
```

### Nạp / chuẩn hóa từ điển mở

```bash
# Chuẩn hóa từ dữ liệu cũ trong repo -> wordPairs.json, customWords.json, blacklist.json
node scripts/build-dictionary.js --from-legacy

# Nạp từ file undertheseanlp/dictionary (.txt / .json / .jsonl)
node scripts/build-dictionary.js --input path/to/words.jsonl --out data/wordPairs.json

# Nạp từ file SQLite dictionary.db của minhqnd/dictionary
node scripts/build-dictionary.js --sqlite path/to/dictionary.db --out data/wordPairs.json
```

### Chạy Unit Test

```bash
npm test
```

## Ghi công & Giấy phép dữ liệu từ điển

Nếu bạn tái phân phối dữ liệu từ điển được tạo từ các nguồn mở sau, vui lòng tuân thủ đúng giấy phép tương ứng:

- **`undertheseanlp/dictionary`**: Giấy phép **GPL-3.0**.
- **`minhqnd/dictionary`** (bao gồm `dictionary.db` trong Releases và tham khảo kiến trúc `minhqnd/Noi-Tu-Discord`): Giấy phép **CC BY-SA 4.0**.
