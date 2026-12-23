package com.koma.monitor;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (RecoveryJob.CHECK.equals(intent.getAction())) {
            RecoveryJob.check(context);
            return;
        }
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())
                && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) return;
        Prefs prefs = new Prefs(context);
        SyncTarget target = prefs.target();
        if (!prefs.active(target)) return;
        Intent svc = new Intent(context, KomaMonitorService.class);
        RecoveryJob.schedule(context);
        try {
            context.startForegroundService(svc);
        } catch (IllegalStateException | SecurityException denied) {
            prefs.setLastSyncText(target, "后台启动受限，已安排定期补传");
        }
    }
}
