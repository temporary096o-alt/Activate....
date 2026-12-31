package com.cowagent.companion

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONArray
import org.json.JSONObject

data class CapsuleConfig(
    val enabled: Boolean = true,
    val alwaysVisible: Boolean = true,
    val idleOpacity: Float = 0.40f,
    val cardSize: Float = 1.0f,
    val autoHideEdge: Boolean = false,
    val hideInFullscreen: Boolean = true,
    val quickSettingsEnabled: Boolean = true,
    val defaultAssistantHint: Boolean = false,
    val shortcuts: List<String> = DEFAULT_ARC_SHORTCUTS,
    val lastXRatio: Float = 0.0f,
    val lastYRatio: Float = 0.25f,
    val executionSpeed: String = "fast",
    val activeModel: String = "gemini-3.5-flash-lite",
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("enabled", enabled)
        put("always_visible", alwaysVisible)
        put("idle_opacity", idleOpacity.toDouble())
        put("card_size", cardSize.toDouble())
        put("auto_hide_edge", autoHideEdge)
        put("hide_in_fullscreen", hideInFullscreen)
        put("quick_settings_enabled", quickSettingsEnabled)
        put("default_assistant_hint", defaultAssistantHint)
        put("shortcuts", JSONArray(shortcuts))
        put("last_x_ratio", lastXRatio.toDouble())
        put("last_y_ratio", lastYRatio.toDouble())
    }
}

class CapsulePrefs(context: Context) {
    private val appContext = context.applicationContext
    private val prefs: SharedPreferences = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val securePrefs: SharedPreferences by lazy {
        createEncryptedPrefs()
    }

    private fun createEncryptedPrefs(): SharedPreferences {
        fun build(): SharedPreferences {
            val masterKey = MasterKey.Builder(appContext)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            return EncryptedSharedPreferences.create(
                appContext,
                SECURE_PREFS_NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        }
        return try {
            build()
        } catch (_: Exception) {
            // Recover cleanly if Android Keystore invalidates the encrypted prefs file
            appContext.deleteSharedPreferences(SECURE_PREFS_NAME)
            build()
        }
    }

    var setupCompleted: Boolean
        get() = prefs.getBoolean(KEY_SETUP_COMPLETED, false)
        set(value) {
            prefs.edit().putBoolean(KEY_SETUP_COMPLETED, value).apply()
        }

    var pendingEnableAfterOverlay: Boolean
        get() = prefs.getBoolean(KEY_PENDING_ENABLE_OVERLAY, false)
        set(value) {
            prefs.edit().putBoolean(KEY_PENDING_ENABLE_OVERLAY, value).apply()
        }

    var backendUrl: String
        get() = (securePrefs.getString(KEY_BACKEND_URL, "") ?: "").trim().trimEnd('/')
        set(value) {
            securePrefs.edit().putString(KEY_BACKEND_URL, value.trim().trimEnd('/')).apply()
        }

    var authToken: String
        get() = (securePrefs.getString(KEY_AUTH_TOKEN, "") ?: "").trim()
        set(value) {
            securePrefs.edit().putString(KEY_AUTH_TOKEN, value.trim()).apply()
        }

    fun loadConfig(): CapsuleConfig {
        val rawShortcuts = prefs.getString(KEY_SHORTCUTS, DEFAULT_ARC_SHORTCUTS.joinToString(","))
            ?: DEFAULT_ARC_SHORTCUTS.joinToString(",")
        val shortcuts = rawShortcuts.split(",")
            .map { normalizeShortcut(it) }
            .filter { it in ALLOWED_SHORTCUTS }
            .distinct()
            .ifEmpty { DEFAULT_ARC_SHORTCUTS }

        return CapsuleConfig(
            enabled = prefs.getBoolean(KEY_ENABLED, true),
            alwaysVisible = prefs.getBoolean(KEY_ALWAYS_VISIBLE, true),
            idleOpacity = prefs.getFloat(KEY_IDLE_OPACITY, 0.40f).coerceIn(0.25f, 1.0f),
            cardSize = prefs.getFloat(KEY_CARD_SIZE, 1.0f).coerceIn(0.75f, 1.35f),
            autoHideEdge = prefs.getBoolean(KEY_AUTO_HIDE_EDGE, false),
            hideInFullscreen = prefs.getBoolean(KEY_HIDE_IN_FULLSCREEN, true),
            quickSettingsEnabled = prefs.getBoolean(KEY_QUICK_SETTINGS, true),
            defaultAssistantHint = prefs.getBoolean(KEY_DEFAULT_ASSISTANT_HINT, false),
            shortcuts = shortcuts,
            lastXRatio = prefs.getFloat(KEY_LAST_X_RATIO, 0.0f).coerceIn(0f, 1f),
            lastYRatio = prefs.getFloat(KEY_LAST_Y_RATIO, 0.25f).coerceIn(0.05f, 0.95f),
            executionSpeed = normalizeSpeed(prefs.getString(KEY_EXECUTION_SPEED, "fast")),
            activeModel = prefs.getString(KEY_ACTIVE_MODEL, "gemini-3.5-flash-lite") ?: "gemini-3.5-flash-lite",
        )
    }

    fun saveConfig(cfg: CapsuleConfig) {
        prefs.edit()
            .putBoolean(KEY_ENABLED, cfg.enabled)
            .putBoolean(KEY_ALWAYS_VISIBLE, cfg.alwaysVisible)
            .putFloat(KEY_IDLE_OPACITY, cfg.idleOpacity.coerceIn(0.25f, 1.0f))
            .putFloat(KEY_CARD_SIZE, cfg.cardSize.coerceIn(0.75f, 1.35f))
            .putBoolean(KEY_AUTO_HIDE_EDGE, cfg.autoHideEdge)
            .putBoolean(KEY_HIDE_IN_FULLSCREEN, cfg.hideInFullscreen)
            .putBoolean(KEY_QUICK_SETTINGS, cfg.quickSettingsEnabled)
            .putBoolean(KEY_DEFAULT_ASSISTANT_HINT, cfg.defaultAssistantHint)
            .putString(
                KEY_SHORTCUTS,
                cfg.shortcuts.map { normalizeShortcut(it) }.filter { it in ALLOWED_SHORTCUTS }.distinct().joinToString(","),
            )
            .putFloat(KEY_LAST_X_RATIO, cfg.lastXRatio.coerceIn(0f, 1f))
            .putFloat(KEY_LAST_Y_RATIO, cfg.lastYRatio.coerceIn(0.05f, 0.95f))
            .putString(KEY_EXECUTION_SPEED, normalizeSpeed(cfg.executionSpeed))
            .putString(KEY_ACTIVE_MODEL, cfg.activeModel.ifBlank { "gemini-3.5-flash-lite" })
            .apply()
    }

    fun mergeRemoteSync(
        activeModel: String?,
        executionSpeed: String?,
        capsuleObj: JSONObject?,
    ): CapsuleConfig {
        val current = loadConfig()
        val shortcuts = mutableListOf<String>()
        val arr = capsuleObj?.optJSONArray("shortcuts")
        if (arr != null) {
            for (i in 0 until arr.length()) {
                val s = normalizeShortcut(arr.optString(i))
                if (s in ALLOWED_SHORTCUTS && s !in shortcuts) shortcuts.add(s)
            }
        }
        val merged = current.copy(
            enabled = capsuleObj?.optBoolean("enabled", current.enabled) ?: current.enabled,
            alwaysVisible = capsuleObj?.optBoolean("always_visible", current.alwaysVisible) ?: current.alwaysVisible,
            idleOpacity = (capsuleObj?.optDouble("idle_opacity", current.idleOpacity.toDouble()) ?: current.idleOpacity.toDouble())
                .toFloat().coerceIn(0.25f, 1.0f),
            cardSize = (capsuleObj?.optDouble("card_size", current.cardSize.toDouble()) ?: current.cardSize.toDouble())
                .toFloat().coerceIn(0.75f, 1.35f),
            autoHideEdge = capsuleObj?.optBoolean("auto_hide_edge", current.autoHideEdge) ?: current.autoHideEdge,
            hideInFullscreen = capsuleObj?.optBoolean("hide_in_fullscreen", current.hideInFullscreen) ?: current.hideInFullscreen,
            quickSettingsEnabled = capsuleObj?.optBoolean("quick_settings_enabled", current.quickSettingsEnabled) ?: current.quickSettingsEnabled,
            defaultAssistantHint = capsuleObj?.optBoolean("default_assistant_hint", current.defaultAssistantHint) ?: current.defaultAssistantHint,
            shortcuts = shortcuts.ifEmpty { current.shortcuts },
            lastXRatio = (capsuleObj?.optDouble("last_x_ratio", current.lastXRatio.toDouble()) ?: current.lastXRatio.toDouble())
                .toFloat().coerceIn(0f, 1f),
            lastYRatio = (capsuleObj?.optDouble("last_y_ratio", current.lastYRatio.toDouble()) ?: current.lastYRatio.toDouble())
                .toFloat().coerceIn(0.05f, 0.95f),
            executionSpeed = if (!executionSpeed.isNullOrBlank()) normalizeSpeed(executionSpeed) else current.executionSpeed,
            activeModel = if (!activeModel.isNullOrBlank()) activeModel.trim() else current.activeModel,
        )
        saveConfig(merged)
        return merged
    }

    fun restoreDefaultPosition(): CapsuleConfig {
        val updated = loadConfig().copy(lastXRatio = 0.0f, lastYRatio = 0.25f)
        saveConfig(updated)
        return updated
    }

    companion object {
        private const val PREFS_NAME = "cowagent_capsule_prefs"
        private const val SECURE_PREFS_NAME = "cowagent_capsule_secure_prefs"
        private const val KEY_BACKEND_URL = "backend_url"
        private const val KEY_AUTH_TOKEN = "auth_token"
        private const val KEY_SETUP_COMPLETED = "setup_completed"
        private const val KEY_PENDING_ENABLE_OVERLAY = "pending_enable_after_overlay"
        private const val KEY_ENABLED = "enabled"
        private const val KEY_ALWAYS_VISIBLE = "always_visible"
        private const val KEY_IDLE_OPACITY = "idle_opacity"
        private const val KEY_CARD_SIZE = "card_size"
        private const val KEY_AUTO_HIDE_EDGE = "auto_hide_edge"
        private const val KEY_HIDE_IN_FULLSCREEN = "hide_in_fullscreen"
        private const val KEY_QUICK_SETTINGS = "quick_settings_enabled"
        private const val KEY_DEFAULT_ASSISTANT_HINT = "default_assistant_hint"
        private const val KEY_SHORTCUTS = "shortcuts"
        private const val KEY_LAST_X_RATIO = "last_x_ratio"
        private const val KEY_LAST_Y_RATIO = "last_y_ratio"
        private const val KEY_EXECUTION_SPEED = "execution_speed"
        private const val KEY_ACTIVE_MODEL = "active_model"

        val DEFAULT_ARC_SHORTCUTS = listOf("ask_screen", "voice", "ask", "tasks", "hide")
        val ALLOWED_SHORTCUTS = listOf("ask_screen", "voice", "ask", "tasks", "hide", "speed", "models", "mcp", "history")

        fun normalizeShortcut(raw: String?): String = when (raw?.trim()?.lowercase()?.replace(' ', '_')?.replace('-', '_')) {
            "talk" -> "voice"
            "type" -> "ask"
            "saved_tasks", "saved" -> "tasks"
            "screen", "ask_about_screen" -> "ask_screen"
            else -> raw?.trim()?.lowercase()?.replace(' ', '_')?.replace('-', '_').orEmpty()
        }

        fun shortcutDisplayLabel(key: String): String = when (normalizeShortcut(key)) {
            "ask_screen" -> "Ask about this screen"
            "voice" -> "Talk"
            "ask" -> "Type"
            "tasks" -> "Saved tasks"
            "hide" -> "Hide"
            "speed" -> "Speed mode"
            "models" -> "Switch model"
            "mcp" -> "Reconnect MCP"
            "history" -> "History"
            else -> key.replaceFirstChar { it.uppercase() }
        }

        fun cardSizeLabel(size: Float): String = when {
            size < 0.90f -> "Compact"
            size <= 1.12f -> "Standard"
            else -> "Large"
        }

        fun isDefaultDigitalAssistant(context: Context): Boolean {
            return try {
                val assistant = android.provider.Settings.Secure.getString(
                    context.contentResolver,
                    "assistant",
                ).orEmpty()
                val voiceService = android.provider.Settings.Secure.getString(
                    context.contentResolver,
                    "voice_interaction_service",
                ).orEmpty()
                assistant.contains(context.packageName) || voiceService.contains(context.packageName)
            } catch (_: Exception) {
                false
            }
        }

        fun normalizeSpeed(raw: String?): String = when (raw?.trim()?.lowercase()?.replace('-', '_')) {
            "standard", "balanced", "normal" -> "standard"
            "human_like", "humanlike", "human" -> "human_like"
            else -> "fast"
        }
    }
}
