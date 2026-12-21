package com.koma.monitor;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import java.util.concurrent.TimeUnit;

public final class RecoveryJob extends JobService {
    private static final int ID = 18765;
    private volatile Thread worker;

    static void schedule(Context context) {
        JobScheduler jobs = context.getSystemService(JobScheduler.class);
        if (jobs.getPendingJob(ID) == null) {
            jobs.schedule(new JobInfo.Builder(ID, new ComponentName(context, RecoveryJob.class))
                    .setPersisted(true)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPeriodic(TimeUnit.MINUTES.toMillis(15)).build());
        }
    }

    static void cancel(Context context) {
        context.getSystemService(JobScheduler.class).cancel(ID);
    }

    @Override public boolean onStartJob(JobParameters params) {
        Prefs prefs = new Prefs(this);
        if (!prefs.isServiceEnabled() || prefs.getToken().isEmpty()) return false;
        long age = System.currentTimeMillis() - prefs.getLastHeartbeatAt();
        if (KomaMonitorService.isRunning && age >= 0 && age < 300_000L) return false;
        // Sync directly even when background foreground-service starts are restricted.
        worker = new Thread(() -> {
            try (LocationAreaResolver resolver = new LocationAreaResolver(this)) {
                KomaMonitorService.upload(this, resolver, true, null, false);
            } finally {
                if (worker == Thread.currentThread()) jobFinished(params, false);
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
