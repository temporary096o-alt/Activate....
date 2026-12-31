package com.cowagent.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.util.Log

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED &&
            intent.action != Intent.ACTION_MY_PACKAGE_REPLACED
        ) {
            return
        }
        val prefs = CapsulePrefs(context)
        val cfg = prefs.loadConfig()
        if (!cfg.enabled || !cfg.alwaysVisible) return
        if (!Settings.canDrawOverlays(context)) return

        val serviceIntent = Intent(context, FloatingCapsuleService::class.java)
            .setAction(FloatingCapsuleService.ACTION_START)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(serviceIntent)
            } else {
                context.startService(serviceIntent)
            }
        } catch (e: Exception) {
            Log.w("BootReceiver", "Could not auto-start FloatingCapsuleService after boot: ${e.message}")
        }
    }
}
