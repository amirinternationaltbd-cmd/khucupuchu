# Khucupuchu

Anonymous 1-to-1 random text chat. No signup, no profile, no chat history.

## Run on your computer
1. Install Node.js 18 or newer (https://nodejs.org).
2. In this folder run:
   ```
   npm install
   npm start
   ```
3. Open http://localhost:3000 in two browser tabs. Press "Start chatting" in both. They get paired.

## Put it online (so anyone can use it)
Any host that runs Node.js and supports WebSocket works: Render, Railway, Fly.io, or a VPS.
- Start command: `npm start`
- It reads the `PORT` environment variable.
- Use HTTPS (the page then connects with `wss://` automatically).
- Put the domain behind Cloudflare: the server then sees the visitor country (`cf-ipcountry`) and "Only Bangladesh" becomes accurate. Without it, the browser time zone (Asia/Dhaka) is used as a weak hint.

## How it works
- `server.js`: keeps a waiting queue, pairs two people, relays messages, typing, online count. Everything lives in RAM.
- A chat is forgotten when either person leaves. Only when someone presses Report, the last 40 messages are appended to `reports.jsonl` so you can review them.
- 3 reports against the same visitor (hashed IP) = blocked for 24 hours.
- Rate limit: 6 messages per 4 seconds. Links and phone numbers are blocked.

## Before you go public (important)
- Add a captcha (Cloudflare Turnstile) before "Start chatting" to stop bots.
- Write real Terms and Privacy pages and keep the 18+ rule.
- Check Bangladesh's laws and your host's rules for anonymous chat services. You are responsible for moderation: review `reports.jsonl` regularly and block abusers.
- Random chat attracts abuse. Consider adding a profanity list for Bangla and English, and keyword blocking for sexual content.
