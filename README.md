# 隨手記帳

用 Google 登入的個人記帳網站，邀請制。

- 帳目在使用者的裝置上加密後才送到資料庫，資料庫裡只有亂碼。
- 打開帳本的鑰匙放在使用者自己的 Google 雲端硬碟「應用程式資料」空間。
- 共同帳本每本一把鑰匙，用每位成員的公開鑰匙各鎖一份，資料庫只負責轉交。
- `config.js` 裡的網址和代碼本來就是公開的，保護靠資料庫權限（`supabase/schema.sql`、`supabase/share.sql`）和加密。
- `lib/` 是第三方函式庫：supabase-js（MIT）、zxing-wasm（MIT）、zbar-wasm（LGPL-2.1）、jsQR（Apache-2.0）。

Tim製作
