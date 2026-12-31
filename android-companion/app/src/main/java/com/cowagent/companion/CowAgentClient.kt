package com.cowagent.companion

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class ActiveTaskSummary(
    val id: Int,
    val title: String,
    val status: String,
    val model: String,
    val runCount: Int,
    val mcpCallsCount: Int,
    val summary: String,
)

data class ActiveCallSummary(
    val id: String,
    val status: String,
    val direction: String,
    val provider: String,
    val recipientName: String,
    val recipientPhone: String,
    val durationSec: Int,
    val muted: Boolean,
    val speakerOn: Boolean,
    val paused: Boolean,
    val objective: String,
    val lastTranscriptSpeaker: String,
    val lastTranscriptText: String,
)

data class SyncStateResult(
    val activeModel: String,
    val executionSpeed: String,
    val fallbackEnabled: Boolean,
    val mcpConnected: Boolean,
    val mcpTotalTools: Int,
    val androidMcpConnected: Boolean,
    val onlineDevices: Int,
    val availableModels: List<String>,
    val activeTasks: List<ActiveTaskSummary>,
    val activeCalls: List<ActiveCallSummary>,
    val callingProviderConfigured: Boolean,
    val capsuleSettings: JSONObject?,
)

class CowAgentClient(private val prefs: CapsulePrefs) {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()

    private fun baseUrlOrThrow(): String {
        val url = prefs.backendUrl
        require(url.startsWith("https://")) {
            "Enter a valid HTTPS CowAgent backend URL first (cleartext HTTP is disabled)."
        }
        return url
    }

    private fun Request.Builder.withAuth(): Request.Builder {
        val token = prefs.authToken
        if (token.isNotEmpty()) {
            header("Authorization", "Bearer $token")
        }
        return this
    }

    suspend fun fetchSyncState(): Result<SyncStateResult> = withContext(Dispatchers.IO) {
        runCatching {
            val url = "${baseUrlOrThrow()}/api/sync/state"
            val req = Request.Builder().url(url).get().withAuth().build()
            http.newCall(req).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) error("HTTP ${resp.code}: ${body.take(180)}")
                val obj = JSONObject(body)
                val mcpObj = obj.optJSONObject("mcp")
                val devObj = obj.optJSONObject("device_status")
                val modelsArr = obj.optJSONArray("available_models")
                val models = buildList {
                    if (modelsArr != null) {
                        for (i in 0 until modelsArr.length()) {
                            val m = modelsArr.optString(i).trim()
                            if (m.isNotEmpty()) add(m)
                        }
                    }
                }
                val tasksArr = obj.optJSONArray("active_tasks")
                val tasks = buildList {
                    if (tasksArr != null) {
                        for (i in 0 until tasksArr.length()) {
                            val t = tasksArr.optJSONObject(i) ?: continue
                            add(
                                ActiveTaskSummary(
                                    id = t.optInt("id"),
                                    title = t.optString("title", "Task #${t.optInt("id")}"),
                                    status = t.optString("status", "waiting"),
                                    model = t.optString("model", ""),
                                    runCount = t.optInt("run_count", 0),
                                    mcpCallsCount = t.optInt("mcp_calls_count", 0),
                                    summary = t.optString("summary", ""),
                                ),
                            )
                        }
                    }
                }
                val callsArr = obj.optJSONArray("active_calls")
                val calls = buildList {
                    if (callsArr != null) {
                        for (i in 0 until callsArr.length()) {
                            val c = callsArr.optJSONObject(i) ?: continue
                            val lastTr = c.optJSONObject("last_transcript")
                            add(
                                ActiveCallSummary(
                                    id = c.optString("id"),
                                    status = c.optString("status", "initiating"),
                                    direction = c.optString("direction", "outbound"),
                                    provider = c.optString("provider", "plivo"),
                                    recipientName = c.optString("recipient_name", "Unknown"),
                                    recipientPhone = c.optString("recipient_phone", ""),
                                    durationSec = c.optInt("duration_sec", 0),
                                    muted = c.optBoolean("muted", false),
                                    speakerOn = c.optBoolean("speaker_on", true),
                                    paused = c.optBoolean("paused", false),
                                    objective = c.optString("objective", ""),
                                    lastTranscriptSpeaker = lastTr?.optString("speaker", "").orEmpty(),
                                    lastTranscriptText = lastTr?.optString("text", "").orEmpty(),
                                ),
                            )
                        }
                    }
                }
                SyncStateResult(
                    activeModel = obj.optString("active_model", "gemini-3.5-flash-lite"),
                    executionSpeed = CapsulePrefs.normalizeSpeed(obj.optString("execution_speed", "fast")),
                    fallbackEnabled = obj.optBoolean("fallback_enabled", false),
                    mcpConnected = mcpObj?.optBoolean("connected", false) ?: false,
                    mcpTotalTools = mcpObj?.optInt("total_tools", 0) ?: 0,
                    androidMcpConnected = devObj?.optBoolean("android_mcp_connected", false) ?: false,
                    onlineDevices = devObj?.optInt("online_devices", 0) ?: 0,
                    availableModels = models,
                    activeTasks = tasks,
                    activeCalls = calls,
                    callingProviderConfigured = obj.optBoolean("calling_provider_configured", false),
                    capsuleSettings = obj.optJSONObject("capsule_settings"),
                )
            }
        }
    }

    suspend fun pushPreferences(cfg: CapsuleConfig): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val url = "${baseUrlOrThrow()}/api/sync/preferences"
            val payload = JSONObject().apply {
                put("active_model", cfg.activeModel)
                put("execution_speed", cfg.executionSpeed)
                put("capsule_settings", cfg.toJson())
            }
            val req = Request.Builder()
                .url(url)
                .post(payload.toString().toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    error("HTTP ${resp.code}: ${resp.body?.string().orEmpty().take(180)}")
                }
            }
        }
    }

    suspend fun sendQuickMessage(
        prompt: String,
        model: String,
        speedMode: String,
        sessionId: String = "android_capsule_session",
    ): Result<String> = withContext(Dispatchers.IO) {
        runCatching {
            val url = "${baseUrlOrThrow()}/message"
            val payload = JSONObject().apply {
                put("message", prompt)
                put("session_id", sessionId)
                put("model", model)
                put("execution_speed", speedMode)
                put("stream", false)
            }
            val req = Request.Builder()
                .url(url)
                .post(payload.toString().toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) error("HTTP ${resp.code}: ${raw.take(220)}")
                val obj = runCatching { JSONObject(raw) }.getOrNull()
                obj?.optString("reply")
                    ?.takeIf { it.isNotBlank() }
                    ?: obj?.optString("response")?.takeIf { it.isNotBlank() }
                    ?: obj?.optString("content")?.takeIf { it.isNotBlank() }
                    ?: raw.take(600)
            }
        }
    }

    suspend fun controlTask(taskId: Int, action: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            require(action in setOf("pause", "resume", "cancel")) { "Unsupported task action: $action" }
            val url = "${baseUrlOrThrow()}/api/tasks/$taskId/$action"
            val req = Request.Builder()
                .url(url)
                .post("{}".toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    error("HTTP ${resp.code}: ${resp.body?.string().orEmpty().take(180)}")
                }
            }
        }
    }

    suspend fun reconnectMcp(): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val url = "${baseUrlOrThrow()}/api/mcp/reconnect"
            val req = Request.Builder()
                .url(url)
                .post("{}".toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    error("HTTP ${resp.code}: ${resp.body?.string().orEmpty().take(180)}")
                }
            }
        }
    }

    suspend fun controlCall(callId: String, action: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val payload = JSONObject().put("action", action)
            val req = Request.Builder()
                .url("${baseUrlOrThrow()}/api/calling/calls/$callId/control")
                .post(payload.toString().toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) error("HTTP ${resp.code}")
            }
        }
    }

    suspend fun instructCall(callId: String, instruction: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val payload = JSONObject().put("instruction", instruction)
            val req = Request.Builder()
                .url("${baseUrlOrThrow()}/api/calling/calls/$callId/instruct")
                .post(payload.toString().toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) error("HTTP ${resp.code}")
            }
        }
    }

    suspend fun interruptCall(callId: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val req = Request.Builder()
                .url("${baseUrlOrThrow()}/api/calling/calls/$callId/interrupt")
                .post("{}".toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) error("HTTP ${resp.code}")
            }
        }
    }

    suspend fun sendDtmf(callId: String, digits: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val payload = JSONObject().put("digits", digits)
            val req = Request.Builder()
                .url("${baseUrlOrThrow()}/api/calling/calls/$callId/dtmf")
                .post(payload.toString().toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) error("HTTP ${resp.code}: ${resp.body?.string().orEmpty().take(120)}")
            }
        }
    }

    suspend fun endCall(callId: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val req = Request.Builder()
                .url("${baseUrlOrThrow()}/api/calling/calls/$callId/end")
                .post("{}".toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) error("HTTP ${resp.code}")
            }
        }
    }

    suspend fun syncContacts(contacts: List<DeviceContactEntry>): Result<Int> = withContext(Dispatchers.IO) {
        runCatching {
            val arr = org.json.JSONArray()
            contacts.forEach { entry ->
                arr.put(JSONObject().put("name", entry.name).put("phone", entry.phone))
            }
            val payload = JSONObject().put("contacts", arr)
            val req = Request.Builder()
                .url("${baseUrlOrThrow()}/api/calling/contacts/sync")
                .post(payload.toString().toRequestBody(jsonMedia))
                .withAuth()
                .build()
            http.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) error("HTTP ${resp.code}: ${raw.take(160)}")
                JSONObject(raw).optInt("synced", 0)
            }
        }
    }
}
