import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import {
  enrichDoseLogs,
  getDbReady,
  materializeDosesForAllActive,
} from "@/lib/mongodb/repositories";
import { MONGO_COLLECTIONS } from "@/lib/mongodb/schema";
import { evaluateDoseEscalation } from "@/lib/reminders/escalation";
import { dispatchNotification } from "@/lib/notifications/dispatcher";
import { FAMILY_ALERT_TEMPLATE, REMINDER_PROMPT_TITLE } from "@/lib/security/safety";
import type {
  DoseLogRow,
  FamilyConnectionRow,
  NotificationPreferencesRow,
  ProfileRow,
  PushSubscriptionRow,
} from "@/types/database";

function safeSecretEqual(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate) return false;
  const hashA = createHash("sha256").update(candidate).digest();
  const hashB = createHash("sha256").update(expected).digest();
  return timingSafeEqual(hashA, hashB);
}

function isAuthorizedCron(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const auth = request.headers.get("authorization");
  if (safeSecretEqual(auth, `Bearer ${secret}`)) return true;
  const xCron = request.headers.get("x-cron-secret");
  return safeSecretEqual(xCron, secret);
}

export async function POST(request: Request) {
  return handleCron(request);
}

export async function GET(request: Request) {
  return handleCron(request);
}

async function handleCron(request: Request) {
  if (!isAuthorizedCron(request)) {
    return NextResponse.json({ error: "Unauthorized cron trigger" }, { status: 401 });
  }

  const db = await getDbReady();
  const now = new Date();
  const nowIso = now.toISOString();

  // 1. Materialize today's dose logs for active schedules
  await materializeDosesForAllActive(2, now);

  const summary = {
    processed: 0,
    upcomingReminders: 0,
    initialReminders: 0,
    snoozedReminders: 0,
    followUps: 0,
    familyEscalations: 0,
    markedUnconfirmed: 0,
    retentionDeletedDoses: 0,
    retentionDeletedLogs: 0,
  };

  // 2. Send optional "upcoming" heads-up reminders for pending doses within the next 60 minutes
  const upcomingHorizonIso = new Date(now.getTime() + 60 * 60_000).toISOString();
  const rawUpcomingDoses = await db
    .collection<DoseLogRow>(MONGO_COLLECTIONS.DOSE_LOGS)
    .find(
      {
        status: "pending",
        scheduled_for: { $gt: nowIso, $lte: upcomingHorizonIso },
      },
      { projection: { _id: 0 } }
    )
    .toArray();

  if (rawUpcomingDoses.length > 0) {
    const upcomingDoses = await enrichDoseLogs(rawUpcomingDoses);
    for (const dose of upcomingDoses) {
      const [patientProfile, patientPrefs, patientPushSubs] = await Promise.all([
        db
          .collection<ProfileRow>(MONGO_COLLECTIONS.PROFILES)
          .findOne(
            { id: dose.owner_id },
            { projection: { _id: 0, id: 1, email: 1, timezone: 1 } }
          ),
        db
          .collection<NotificationPreferencesRow>(MONGO_COLLECTIONS.NOTIFICATION_PREFERENCES)
          .findOne({ user_id: dose.owner_id }, { projection: { _id: 0 } }),
        db
          .collection<PushSubscriptionRow>(MONGO_COLLECTIONS.PUSH_SUBSCRIPTIONS)
          .find({ user_id: dose.owner_id }, { projection: { _id: 0 } })
          .toArray(),
      ]);

      const leadMinutes = patientPrefs?.upcoming_reminder_minutes ?? 0;
      if (leadMinutes <= 0) continue;

      const minsUntil = (new Date(dose.scheduled_for).getTime() - now.getTime()) / 60_000;
      if (minsUntil > leadMinutes) continue;

      const res = await dispatchNotification({
        recipientId: dose.owner_id,
        recipientEmail: patientProfile?.email,
        recipientTimezone: patientProfile?.timezone,
        doseLogId: dose.id,
        medicineId: dose.medicine_id,
        type: "upcoming",
        title: `Upcoming Medicine: ${dose.medicines?.name ?? "Scheduled Dose"}`,
        body: `Your dose (${dose.medicines?.prescribed_dosage ?? "scheduled"}) is due in about ${Math.max(1, Math.round(minsUntil))} minute(s).`,
        url: "/calendar",
        dedupeKey: `upcoming:${dose.id}:${leadMinutes}`,
        preferences: patientPrefs,
        pushSubscriptions: patientPushSubs,
      });

      if (res.sentChannels.length > 0) summary.upcomingReminders += 1;
    }
  }

  // 3. Fetch unresolved due doses within last 24 hours
  const sinceIso = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  const rawDueDoses = await db
    .collection<DoseLogRow>(MONGO_COLLECTIONS.DOSE_LOGS)
    .find(
      {
        status: { $in: ["pending", "reminded", "snoozed"] },
        scheduled_for: { $gte: sinceIso, $lte: nowIso },
      },
      { projection: { _id: 0 } }
    )
    .toArray();

  const dueDoses = await enrichDoseLogs(rawDueDoses);

  for (const dose of dueDoses) {
    summary.processed += 1;

    const [patientProfile, patientPrefs, patientPushSubs, activeConns] = await Promise.all([
      db
        .collection<ProfileRow>(MONGO_COLLECTIONS.PROFILES)
        .findOne(
          { id: dose.owner_id },
          { projection: { _id: 0, id: 1, email: 1, full_name: 1, timezone: 1 } }
        ),
      db
        .collection<NotificationPreferencesRow>(MONGO_COLLECTIONS.NOTIFICATION_PREFERENCES)
        .findOne({ user_id: dose.owner_id }, { projection: { _id: 0 } }),
      db
        .collection<PushSubscriptionRow>(MONGO_COLLECTIONS.PUSH_SUBSCRIPTIONS)
        .find({ user_id: dose.owner_id }, { projection: { _id: 0 } })
        .toArray(),
      db
        .collection<FamilyConnectionRow>(MONGO_COLLECTIONS.FAMILY_CONNECTIONS)
        .find(
          {
            patient_id: dose.owner_id,
            status: "accepted",
            consent_given: true,
            receive_alerts: true,
          },
          { projection: { _id: 0 } }
        )
        .toArray(),
    ]);

    const escalatedIds = new Set(dose.escalated_member_ids ?? []);
    const pendingConns = activeConns.filter(
      (c) => c.member_id && !escalatedIds.has(c.member_id)
    );

    const minFollowUp =
      activeConns.length > 0
        ? Math.min(...activeConns.map((c) => c.follow_up_minutes || 15))
        : 15;
    const minPendingFamilyWait =
      pendingConns.length > 0
        ? Math.min(...pendingConns.map((c) => c.waiting_period_minutes || 30))
        : 30;
    const maxFamilyWait =
      activeConns.length > 0
        ? Math.max(...activeConns.map((c) => c.waiting_period_minutes || 30))
        : 30;

    const familyEnabled =
      patientPrefs?.family_notifications_enabled !== false && pendingConns.length > 0;

    const action = evaluateDoseEscalation(
      {
        ...dose,
        // Keep family_escalated_at null while some accepted members still need escalation
        family_escalated_at: pendingConns.length > 0 ? null : dose.family_escalated_at,
      },
      now,
      {
        followUpMinutes: minFollowUp,
        familyWaitingMinutes: minPendingFamilyWait,
        unconfirmedCutoffMinutes: Math.max(120, maxFamilyWait + 60),
        familyNotificationsEnabled: familyEnabled,
      }
    );

    const medLabel = dose.medicines
      ? `${dose.medicines.name} (${dose.medicines.prescribed_dosage})`
      : "your scheduled medicine";

    if (action === "send_initial_reminder" || action === "send_snoozed_reminder") {
      await dispatchNotification({
        recipientId: dose.owner_id,
        recipientEmail: patientProfile?.email,
        recipientTimezone: patientProfile?.timezone,
        doseLogId: dose.id,
        medicineId: dose.medicine_id,
        type: "dose_reminder",
        title: `Medicine Reminder: ${dose.medicines?.name ?? "Scheduled Dose"}`,
        body: `${REMINDER_PROMPT_TITLE} (${medLabel})`,
        url: "/calendar",
        dedupeKey: `${action}:${dose.id}:${dose.snoozed_until ?? "init"}`,
        preferences: patientPrefs,
        pushSubscriptions: patientPushSubs,
      });

      await db
        .collection(MONGO_COLLECTIONS.DOSE_LOGS)
        .updateOne(
          { id: dose.id },
          { $set: { status: "reminded", snoozed_until: null, updated_at: nowIso } }
        );

      if (action === "send_initial_reminder") summary.initialReminders += 1;
      else summary.snoozedReminders += 1;
    } else if (action === "send_follow_up") {
      await dispatchNotification({
        recipientId: dose.owner_id,
        recipientEmail: patientProfile?.email,
        recipientTimezone: patientProfile?.timezone,
        doseLogId: dose.id,
        medicineId: dose.medicine_id,
        type: "follow_up",
        title: `Follow-Up Reminder: ${dose.medicines?.name ?? "Scheduled Dose"}`,
        body: `Follow-up (${minFollowUp}m): ${REMINDER_PROMPT_TITLE}`,
        url: "/calendar",
        dedupeKey: `follow_up:${dose.id}`,
        preferences: patientPrefs,
        pushSubscriptions: patientPushSubs,
      });

      await db
        .collection(MONGO_COLLECTIONS.DOSE_LOGS)
        .updateOne(
          { id: dose.id },
          { $set: { follow_up_sent_at: nowIso, updated_at: nowIso } }
        );

      summary.followUps += 1;
    } else if (action === "escalate_to_family") {
      const elapsedMinutes = (now.getTime() - new Date(dose.scheduled_for).getTime()) / 60_000;
      const newlyEscalatedMemberIds: string[] = [];

      for (const conn of pendingConns) {
        if (!conn.member_id || elapsedMinutes < conn.waiting_period_minutes) continue;

        const [memberProfile, memberPrefs, memberSubs] = await Promise.all([
          db
            .collection<ProfileRow>(MONGO_COLLECTIONS.PROFILES)
            .findOne({ id: conn.member_id }, { projection: { _id: 0, id: 1, email: 1, timezone: 1 } }),
          db
            .collection<NotificationPreferencesRow>(MONGO_COLLECTIONS.NOTIFICATION_PREFERENCES)
            .findOne({ user_id: conn.member_id }, { projection: { _id: 0 } }),
          db
            .collection<PushSubscriptionRow>(MONGO_COLLECTIONS.PUSH_SUBSCRIPTIONS)
            .find({ user_id: conn.member_id }, { projection: { _id: 0 } })
            .toArray(),
        ]);

        // Minimal data sharing by default; never expose unnecessary medical details
        const body =
          conn.share_medicine_names && dose.medicines?.name
            ? `${FAMILY_ALERT_TEMPLATE} (Member: ${patientProfile?.full_name || "Connected family member"} • Medicine: ${dose.medicines.name})`
            : `${FAMILY_ALERT_TEMPLATE} (Member: ${patientProfile?.full_name || "Connected family member"})`;

        await dispatchNotification({
          recipientId: conn.member_id,
          recipientEmail: memberProfile?.email,
          recipientTimezone: memberProfile?.timezone,
          doseLogId: dose.id,
          medicineId: conn.share_medicine_names ? dose.medicine_id : null,
          type: "family_escalation",
          title: "Family Medicine Check-In Alert",
          body,
          url: "/family",
          dedupeKey: `family_escalation:${dose.id}:${conn.member_id}`,
          preferences: memberPrefs,
          pushSubscriptions: memberSubs,
        });

        newlyEscalatedMemberIds.push(conn.member_id);
        summary.familyEscalations += 1;
      }

      if (newlyEscalatedMemberIds.length > 0) {
        const allNotified =
          newlyEscalatedMemberIds.length >= pendingConns.length;

        const updateOp: Record<string, unknown> = {
          $addToSet: { escalated_member_ids: { $each: newlyEscalatedMemberIds } },
          $set: {
            updated_at: nowIso,
            ...(allNotified ? { family_escalated_at: nowIso } : {}),
          },
        };

        await db.collection(MONGO_COLLECTIONS.DOSE_LOGS).updateOne({ id: dose.id }, updateOp);
      }
    } else if (action === "mark_unconfirmed") {
      await db
        .collection(MONGO_COLLECTIONS.DOSE_LOGS)
        .updateOne(
          { id: dose.id },
          { $set: { status: "unconfirmed", updated_at: nowIso } }
        );
      summary.markedUnconfirmed += 1;
    }
  }

  // 4. Enforce DPDP per-user data_retention_days for old dose & notification logs
  const retentionProfiles = await db
    .collection<ProfileRow>(MONGO_COLLECTIONS.PROFILES)
    .find(
      { data_retention_days: { $gte: 30 } },
      { projection: { _id: 0, id: 1, data_retention_days: 1 } }
    )
    .toArray();

  for (const prof of retentionProfiles) {
    const retentionDays = Math.min(3650, Math.max(30, prof.data_retention_days || 365));
    const cutoffIso = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();

    const [delDoses, delLogs] = await Promise.all([
      db.collection(MONGO_COLLECTIONS.DOSE_LOGS).deleteMany({
        owner_id: prof.id,
        scheduled_for: { $lt: cutoffIso },
      }),
      db.collection(MONGO_COLLECTIONS.NOTIFICATION_LOGS).deleteMany({
        recipient_id: prof.id,
        created_at: { $lt: cutoffIso },
      }),
    ]);

    summary.retentionDeletedDoses += delDoses.deletedCount;
    summary.retentionDeletedLogs += delLogs.deletedCount;
  }

  return NextResponse.json({ ok: true, timestamp: nowIso, summary });
}
