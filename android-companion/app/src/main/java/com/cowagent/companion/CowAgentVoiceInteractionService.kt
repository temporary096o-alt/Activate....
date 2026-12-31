package com.cowagent.companion

import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.service.voice.VoiceInteractionService

/**
 * Optional system assistant entry point. Users can pick CowAgent in
 * Android Settings > Apps > Default apps > Digital assistant app.
 */
class CowAgentVoiceInteractionService : VoiceInteractionService() {
    override fun onReady() {
        super.onReady()
        val cfg = CapsulePrefs(this).loadConfig()
        if (cfg.enabled && Settings.canDrawOverlays(this)) {
            val intent = Intent(this, FloatingCapsuleService::class.java)
                .setAction(FloatingCapsuleService.ACTION_START)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
        }
    }
}
