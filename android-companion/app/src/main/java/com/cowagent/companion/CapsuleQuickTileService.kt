package com.cowagent.companion

import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

class CapsuleQuickTileService : TileService() {
    override fun onStartListening() {
        super.onStartListening()
        refreshTile()
    }

    override fun onClick() {
        super.onClick()
        val prefs = CapsulePrefs(this)
        val cfg = prefs.loadConfig()
        if (!cfg.quickSettingsEnabled) {
            openSettings()
            return
        }
        if (!Settings.canDrawOverlays(this)) {
            openSettings()
            return
        }
        val nextEnabled = !cfg.enabled
        prefs.saveConfig(cfg.copy(enabled = nextEnabled))

        val serviceIntent = Intent(this, FloatingCapsuleService::class.java)
            .setAction(if (nextEnabled) FloatingCapsuleService.ACTION_START else FloatingCapsuleService.ACTION_STOP)
        if (nextEnabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(serviceIntent)
        } else {
            startService(serviceIntent)
        }
        refreshTile()
    }

    private fun refreshTile() {
        val tile = qsTile ?: return
        val cfg = CapsulePrefs(this).loadConfig()
        val canDraw = Settings.canDrawOverlays(this)
        tile.state = when {
            !canDraw || !cfg.quickSettingsEnabled -> Tile.STATE_UNAVAILABLE
            cfg.enabled -> Tile.STATE_ACTIVE
            else -> Tile.STATE_INACTIVE
        }
        tile.label = getString(R.string.qs_tile_label)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            tile.subtitle = if (cfg.enabled) "Active" else "Hidden"
        }
        tile.updateTile()
    }

    private fun openSettings() {
        val intent = Intent(this, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startActivityAndCollapse(
                android.app.PendingIntent.getActivity(
                    this,
                    0,
                    intent,
                    android.app.PendingIntent.FLAG_IMMUTABLE or android.app.PendingIntent.FLAG_UPDATE_CURRENT,
                ),
            )
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }
}
