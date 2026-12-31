# MediCare (MedTime) — Smart Medicine Reminder & Family Notification Platform

MediCare is a responsive, healthcare-grade medication tracking and consent-based family escalation platform built with **Next.js (App Router)**, **React 19**, **TypeScript**, **Tailwind CSS v4**, **MongoDB**, **Web Push**, **Recharts**, **Tesseract.js OCR**, and **Zod + React Hook Form**.

## Key Features

- **Role-Based Auth & India DPDP Compliance:** Register as an Individual, Family Member, or Caregiver with explicit DPDP consent, password reset (with atomic single-use tokens & session invalidation via `token_version`), profile photo upload, personal data JSON export, and full account deletion.
- **Medicine Tracking & Verified Photo OCR:** Upload or capture medicine strip photos with optional client-side Tesseract.js OCR. OCR text is strictly an assistive draft requiring explicit checkbox verification before saving.
- **Smart Timezone-Aware Scheduling & Confirmation:** Multi-dose daily or selected-day schedules (`Asia/Kolkata`, etc.) with explicit **"I Have Taken It"** and **"Remind Me Later"** actions. Stock decrements atomically (preventing double-decrements). Never auto-marks doses as taken; overdue unresolved doses transition safely to **Unconfirmed (Unknown)**.
- **Multi-Channel Notifications & Quiet Hours:** Web Push (VAPID), Email (SMTP), optional SMS/WhatsApp (Twilio), and In-App alerts with `dedupe_key` deduplication, automatic in-app fallback, `upcoming_reminder_minutes`, and overnight quiet-hours enforcement.
- **Per-Member Family Escalation:** Consent-gated family connections with strict state transitions (`pending → accepted` only by invitee; revoked connections cannot self-reactivate). Each connected member is escalated independently based on their own waiting period (`escalated_member_ids`).
- **Analytics, Calendar & Reports:** Daily/weekly/monthly adherence charts, stock refill warnings, full dose history, and formula-injection-safe CSV reports.
- **DPDP Retention Enforcement:** Background cron cleans up old dose and notification logs past each user's configured `data_retention_days` while preserving consent audit records.

## Security & Reliability

- `AUTH_SECRET` and `CRON_SECRET` are strictly separated (no fallback reuse).
- Cron endpoint validates `CRON_SECRET` with SHA-256 + `crypto.timingSafeEqual`.
- Password resets use atomic `findOneAndUpdate`, revoke sibling tokens, and increment `token_version` to invalidate prior session cookies.
- Uploaded images are capped at **5 MB** (avatars) / **8 MB** (medicine images) to stay safely under MongoDB's 16 MB BSON limit, and replaced/deleted images are purged.
- Deleting a schedule removes orphaned pending dose logs; deleting a dependent unlinks associated medicines/logs.

## Environment Variables

Copy `.env.example` to `.env.local` and configure:

- `MONGODB_URI`, `MONGODB_DB_NAME`
- `AUTH_SECRET` (random 64-char hex)
- `CRON_SECRET` (separate random secret)
- `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (`npx web-push generate-vapid-keys`)
- Optional: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
- Optional: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_SMS_FROM`, `TWILIO_WHATSAPP_FROM`

> **Vercel Deployment Note:** `vercel.json` defines a daily cron (`0 8 * * *`) compatible with **Vercel Hobby**. For 5-minute reminder accuracy on Hobby, trigger `/api/cron/process-reminders` from an external scheduler (e.g., cron-job.org, QStash, or GitHub Actions) with `Authorization: Bearer <CRON_SECRET>`, or switch the schedule to `*/5 * * * *` on Vercel Pro.

## Scripts

```bash
npm run dev     # Start local dev server
npm run build   # Production build
npm run lint    # ESLint
npm test        # Vitest unit & UI tests
```
