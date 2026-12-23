package com.koma.monitor;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;

public final class RecoveryJob extends JobService {
    static final String CHECK = "com.koma.monitor.CHECK_RECOVERY";
    private static final int ID = 18765, ONCE = ID + 1;
    private static final long INTERVAL = AlarmManager.INTERVAL_FIFTEEN_MINUTES;
    private volatile Thread worker;

    private static PendingIntent alarm(Context context) {
        return PendingIntent.getBroadcast(context, ID, new Intent(context, BootReceiver.class).setAction(CHECK),
                PendingIntent.FLAG_IMMUTABLE);
    }

    static void schedule(Context context) {
        if (!new Prefs(context).isServiceEnabled()) return;
        JobScheduler jobs = context.getSystemService(JobScheduler.class);
        JobInfo job = jobs.getPendingJob(ID);
        // Replace the v1 network-constrained job, including after an in-place update.
        if (job == null || job.getNetworkType() != JobInfo.NETWORK_TYPE_NONE) {
            jobs.schedule(new JobInfo.Builder(ID, new ComponentName(context, RecoveryJob.class))
                    .setPersisted(true).setPeriodic(INTERVAL).build());
        }
        context.getSystemService(AlarmManager.class).setInexactRepeating(AlarmManager.ELAPSED_REALTIME_WAKEUP,
                SystemClock.elapsedRealtime() + INTERVAL, INTERVAL, alarm(context));
    }

    private static boolean stale(Context context) {
        Prefs prefs = new Prefs(context);
        long age = System.currentTimeMillis() - prefs.getLastHeartbeatAt();
        return prefs.active(prefs.target()) && (age < 0 || age >= INTERVAL);
    }

    static void check(Context context) {
        if (!stale(context)) return;
        schedule(context);
        // Use a one-shot job instead of starting a foreground service from an alarm.
        JobScheduler jobs = context.getSystemService(JobScheduler.class);
        if (jobs.getPendingJob(ONCE) == null) {
            jobs.schedule(new JobInfo.Builder(ONCE, new ComponentName(context, RecoveryJob.class))
                    .setOverrideDeadline(0).build());
        }
    }

    static void cancel(Context context) {
        JobScheduler jobs = context.getSystemService(JobScheduler.class);
        jobs.cancel(ID);
        jobs.cancel(ONCE);
        context.getSystemService(AlarmManager.class).cancel(alarm(context));
    }

    @Override public boolean onStartJob(JobParameters params) {
        if (!stale(this) || worker != null) return false;
        worker = new Thread(() -> {
            try (LocationAreaResolver resolver = new LocationAreaResolver(this)) {
                Prefs prefs = new Prefs(this);
                SyncTarget target = prefs.target();
                KomaMonitorService.collect(this, prefs, target, resolver, true, null);
                KomaMonitorService.syncNetwork(this, prefs, target);
            } finally {
                if (worker == Thread.currentThread()) {
                    worker = null;
                    jobFinished(params, false);
                }
            }
        }, "koma-recovery");
        worker.start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters params) {
        Thread task = worker;
        worker = null;
        if (task != null) task.interrupt();
        return new Prefs(this).isServiceEnabled();
    }
}