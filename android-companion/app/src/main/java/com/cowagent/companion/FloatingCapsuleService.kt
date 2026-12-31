package com.cowagent.companion

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.text.TextUtils
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlin.math.abs

class FloatingCapsuleService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var prefs: CapsulePrefs
    private lateinit var client: CowAgentClient
    private lateinit var windowManager: WindowManager

    private var capsuleView: View? = null
    private var panelView: View? = null
    private var capsuleParams: WindowManager.LayoutParams? = null
    private var panelParams: WindowManager.LayoutParams? = null
    private var isExpanded = false
    private var isEdgeHidden = false
    private var cachedModels: List<String> = listOf(
        "gemini-3.5-flash-lite",
        "gemini-3-flash-preview",
        "gemini-3.1-flash-lite-preview",
        "gemini-4-hydrogen",
        "gemini-helium",
    )
    private var cachedSync: SyncStateResult? = null
    private var speechRecognizer: SpeechRecognizer? = null

    private var capsuleLabel: TextView? = null
    private val autoHideRunnable = Runnable { applyEdgeAutoHide() }
    private val pollRunnable = object : Runnable {
        override fun run() {
            val hasCall = cachedSync?.activeCalls?.isNotEmpty() == true
            if (isExpanded || hasCall) {
                refreshSyncState()
            }
            handler.postDelayed(this, if (hasCall) CALL_POLL_INTERVAL_MS else POLL_INTERVAL_MS)
        }
    }

    override fun onCreate() {
        super.onCreate()
        prefs = CapsulePrefs(this)
        client = CowAgentClient(prefs)
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        ensureNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                removeOverlays()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_REFRESH -> {
                if (capsuleView != null) {
                    applyConfigToCapsule()
                    refreshSyncState()
                }
            }
            ACTION_RESET_POS -> {
                prefs.restoreDefaultPosition()
                applyConfigToCapsule()
            }
            else -> {
                if (!Settings.canDrawOverlays(this)) {
                    Log.w(TAG, "Overlay permission not granted; stopping FloatingCapsuleService")
                    Toast.makeText(this, "Grant 'Display over other apps' permission for CowAgent Companion.", Toast.LENGTH_LONG).show()
                    isRunning = false
                    stopSelf()
                    return START_NOT_STICKY
                }
                if (!startForegroundCompat(buildNotification())) {
                    isRunning = false
                    stopSelf()
                    return START_NOT_STICKY
                }
                isRunning = true
                showCapsuleIfNeeded()
                applyConfigToCapsule()
                refreshSyncState()
                handler.removeCallbacks(pollRunnable)
                handler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
            }
        }
        return START_STICKY
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        applyConfigToCapsule()
        if (isExpanded) {
            closePanel()
            openPanel()
        }
    }

    override fun onDestroy() {
        isRunning = false
        handler.removeCallbacksAndMessages(null)
        speechRecognizer?.destroy()
        speechRecognizer = null
        removeOverlays()
        scope.cancel()
        super.onDestroy()
    }

    private fun startForegroundCompat(notification: Notification): Boolean {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            true
        } catch (e: Exception) {
            Log.e(TAG, "startForeground failed", e)
            Toast.makeText(this, "Android blocked overlay service start: ${e.message}", Toast.LENGTH_LONG).show()
            false
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun overlayWindowType(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun screenWidth(): Int = safeBounds().width().coerceAtLeast(1)
    private fun screenHeight(): Int = safeBounds().height().coerceAtLeast(1)

    private fun safeBounds(): Rect {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val metrics = windowManager.currentWindowMetrics
            val insets = metrics.windowInsets.getInsetsIgnoringVisibility(
                WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout(),
            )
            val b = metrics.bounds
            Rect(
                b.left + insets.left,
                b.top + insets.top,
                (b.right - insets.right).coerceAtLeast(b.left + dp(80)),
                (b.bottom - insets.bottom).coerceAtLeast(b.top + dp(80)),
            )
        } else {
            val dm = resources.displayMetrics
            val topPad = dp(24)
            val botPad = dp(24)
            Rect(0, topPad, dm.widthPixels, (dm.heightPixels - botPad).coerceAtLeast(topPad + dp(80)))
        }
    }

    private fun clampX(x: Int, width: Int): Int {
        val bounds = safeBounds()
        val maxW = (bounds.width() - width).coerceAtLeast(0)
        return x.coerceIn(0, maxW)
    }

    private fun clampY(y: Int, height: Int): Int {
        val bounds = safeBounds()
        val minY = bounds.top
        val maxY = (bounds.bottom - height).coerceAtLeast(minY)
        return y.coerceIn(minY, maxY)
    }

    private fun showCapsuleIfNeeded() {
        if (capsuleView != null) return
        val cfg = prefs.loadConfig()
        val width = (dp(56) * cfg.cardSize).toInt()
        val height = (dp(56) * cfg.cardSize).toInt()
        val bounds = safeBounds()

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#111827"))
                setStroke(dp(2), Color.parseColor("#22C55E"))
            }
            elevation = dp(10).toFloat()
            alpha = cfg.idleOpacity.coerceIn(0.4f, 1.0f)
        }

        val dot = TextView(this).apply {
            text = "C"
            setTextColor(Color.parseColor("#4ADE80"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 19f * cfg.cardSize)
            gravity = Gravity.CENTER
        }
        capsuleLabel = dot
        root.addView(dot)

        val params = WindowManager.LayoutParams(
            width,
            height,
            overlayWindowType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = clampX(((bounds.width() - width) * cfg.lastXRatio).toInt(), width)
            y = clampY((bounds.top + (bounds.height() - height) * cfg.lastYRatio).toInt(), height)
        }

        var downRawX = 0f
        var downRawY = 0f
        var startX = 0
        var startY = 0
        var dragging = false

        root.setOnTouchListener { _, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    handler.removeCallbacks(autoHideRunnable)
                    isEdgeHidden = false
                    root.alpha = 1.0f
                    downRawX = event.rawX
                    downRawY = event.rawY
                    startX = params.x
                    startY = params.y
                    dragging = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (event.rawX - downRawX).toInt()
                    val dy = (event.rawY - downRawY).toInt()
                    if (abs(dx) > dp(6) || abs(dy) > dp(6)) dragging = true
                    params.x = clampX(startX + dx, params.width)
                    params.y = clampY(startY + dy, params.height)
                    runCatching { windowManager.updateViewLayout(root, params) }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!dragging) {
                        toggleExpandedPanel()
                    } else {
                        snapToNearestEdge(params)
                    }
                    scheduleAutoHide()
                    true
                }
                else -> false
            }
        }

        try {
            windowManager.addView(root, params)
            capsuleView = root
            capsuleParams = params
            scheduleAutoHide()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to add floating capsule overlay view", e)
            capsuleView = null
            capsuleParams = null
            Toast.makeText(
                this,
                "Unable to draw floating capsule over apps. Enable 'Display over other apps' and OEM pop-up permission.",
                Toast.LENGTH_LONG,
            ).show()
        }
    }

    private fun snapToNearestEdge(params: WindowManager.LayoutParams) {
        val bounds = safeBounds()
        val maxW = (bounds.width() - params.width).coerceAtLeast(1)
        val maxH = (bounds.height() - params.height).coerceAtLeast(1)
        val snapRight = params.x + params.width / 2 >= bounds.width() / 2
        params.x = if (snapRight) maxW else 0
        params.y = clampY(params.y, params.height)
        capsuleView?.let { runCatching { windowManager.updateViewLayout(it, params) } }

        val updated = prefs.loadConfig().copy(
            lastXRatio = (params.x.toFloat() / maxW).coerceIn(0f, 1f),
            lastYRatio = ((params.y - bounds.top).toFloat() / maxH).coerceIn(0.05f, 0.95f),
        )
        prefs.saveConfig(updated)
        scope.launch { client.pushPreferences(updated) }
    }

    private fun scheduleAutoHide() {
        handler.removeCallbacks(autoHideRunnable)
        val cfg = prefs.loadConfig()
        if (cfg.autoHideEdge && !isExpanded) {
            handler.postDelayed(autoHideRunnable, AUTO_HIDE_DELAY_MS)
        }
    }

    private fun applyEdgeAutoHide() {
        val view = capsuleView ?: return
        val params = capsuleParams ?: return
        val cfg = prefs.loadConfig()
        if (!cfg.autoHideEdge || isExpanded) return
        val bounds = safeBounds()
        val tuck = (params.width * 0.20f).toInt()
        val isRight = params.x + params.width / 2 >= bounds.width() / 2
        params.x = if (isRight) (bounds.width() - params.width + tuck) else -tuck
        view.alpha = cfg.idleOpacity.coerceIn(0.45f, 1.0f)
        isEdgeHidden = true
        runCatching { windowManager.updateViewLayout(view, params) }
    }

    private fun applyConfigToCapsule() {
        val view = capsuleView ?: return
        val params = capsuleParams ?: return
        val cfg = prefs.loadConfig()
        val bounds = safeBounds()
        val size = (dp(56) * cfg.cardSize).toInt()
        params.width = size
        params.height = size
        params.x = clampX(((bounds.width() - size) * cfg.lastXRatio).toInt(), size)
        params.y = clampY((bounds.top + (bounds.height() - size) * cfg.lastYRatio).toInt(), size)
        view.alpha = if (isExpanded) 1.0f else cfg.idleOpacity.coerceIn(0.4f, 1.0f)
        runCatching { windowManager.updateViewLayout(view, params) }
        scheduleAutoHide()
    }

    private fun toggleExpandedPanel() {
        if (isExpanded) {
            closePanel()
        } else {
            openPanel()
        }
    }

    private fun closePanel() {
        panelView?.let { runCatching { windowManager.removeView(it) } }
        panelView = null
        panelParams = null
        isExpanded = false
        scheduleAutoHide()
    }

    private fun openPanel() {
        closePanel()
        val cfg = prefs.loadConfig()
        val width = (screenWidth() * 0.90f).toInt().coerceAtMost((dp(360) * cfg.cardSize).toInt())

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(14), dp(14), dp(14))
            background = GradientDrawable().apply {
                cornerRadius = dp(16).toFloat()
                setColor(Color.parseColor("#161B22"))
                setStroke(dp(1), Color.parseColor("#2D3643"))
            }
            elevation = dp(14).toFloat()
        }

        val headerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val title = TextView(this).apply {
            text = "CowAgent"
            setTextColor(Color.parseColor("#F3F6FA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val mcpBadge = TextView(this).apply {
            val connected = cachedSync?.androidMcpConnected == true
            text = if (connected) "Android Live" else "MCP Offline"
            setTextColor(Color.parseColor(if (connected) "#22C55E" else "#F59E0B"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setPadding(dp(8), dp(3), dp(8), dp(3))
            background = GradientDrawable().apply {
                cornerRadius = dp(8).toFloat()
                setColor(Color.parseColor(if (connected) "#163523" else "#332611"))
            }
        }
        val closeBtn = Button(this).apply {
            text = "X"
            setTextColor(Color.parseColor("#9AA6B5"))
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener { closePanel() }
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(36))
        }
        headerRow.addView(title)
        headerRow.addView(mcpBadge)
        headerRow.addView(closeBtn)
        card.addView(headerRow)

        // Speed selector row
        val speedLabel = TextView(this).apply {
            text = "Execution Speed"
            setTextColor(Color.parseColor("#9AA6B5"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setPadding(0, dp(10), 0, dp(4))
        }
        card.addView(speedLabel)

        val speedRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        val speeds = listOf("fast" to "Fast", "standard" to "Standard", "human_like" to "Human-like")
        speeds.forEach { (mode, label) ->
            val selected = cfg.executionSpeed == mode
            val btn = Button(this).apply {
                text = label
                isAllCaps = false
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                setTextColor(Color.parseColor(if (selected) "#0E1117" else "#F3F6FA"))
                background = GradientDrawable().apply {
                    cornerRadius = dp(8).toFloat()
                    setColor(Color.parseColor(if (selected) "#22C55E" else "#1F2630"))
                }
                layoutParams = LinearLayout.LayoutParams(0, dp(34), 1f).apply {
                    marginEnd = dp(4)
                }
                setOnClickListener {
                    val next = prefs.loadConfig().copy(executionSpeed = mode)
                    prefs.saveConfig(next)
                    scope.launch { client.pushPreferences(next) }
                    openPanel()
                }
            }
            speedRow.addView(btn)
        }
        card.addView(speedRow)

        // Model selector
        val modelSpinner = Spinner(this).apply {
            val items = cachedModels.ifEmpty { listOf(cfg.activeModel) }
            adapter = ArrayAdapter(this@FloatingCapsuleService, android.R.layout.simple_spinner_dropdown_item, items)
            val idx = items.indexOf(cfg.activeModel).coerceAtLeast(0)
            setSelection(idx)
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
        }
        card.addView(modelSpinner)

        // Ask CowAgent input + voice + send
        val promptInput = EditText(this).apply {
            hint = "Ask CowAgent to run an action..."
            setHintTextColor(Color.parseColor("#6B7280"))
            setTextColor(Color.parseColor("#F3F6FA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            maxLines = 3
            setPadding(dp(10), dp(8), dp(10), dp(8))
            background = GradientDrawable().apply {
                cornerRadius = dp(8).toFloat()
                setColor(Color.parseColor("#0E1117"))
                setStroke(dp(1), Color.parseColor("#2D3643"))
            }
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
        }
        card.addView(promptInput)

        val replyView = TextView(this).apply {
            text = "Ready. Active model: ${cfg.activeModel}"
            setTextColor(Color.parseColor("#9AA6B5"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            maxLines = 5
            ellipsize = TextUtils.TruncateAt.END
            setPadding(0, dp(8), 0, dp(6))
        }

        val actionRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
        }
        val voiceBtn = Button(this).apply {
            text = "Voice"
            isAllCaps = false
            setTextColor(Color.parseColor("#F3F6FA"))
            background = GradientDrawable().apply {
                cornerRadius = dp(8).toFloat()
                setColor(Color.parseColor("#1F2630"))
            }
            layoutParams = LinearLayout.LayoutParams(0, dp(38), 1f).apply { marginEnd = dp(6) }
            setOnClickListener { startVoiceCapture(promptInput, replyView) }
        }
        val sendBtn = Button(this).apply {
            text = "Run"
            isAllCaps = false
            setTextColor(Color.parseColor("#0E1117"))
            background = GradientDrawable().apply {
                cornerRadius = dp(8).toFloat()
                setColor(Color.parseColor("#22C55E"))
            }
            layoutParams = LinearLayout.LayoutParams(0, dp(38), 1.4f)
            setOnClickListener {
                val prompt = promptInput.text.toString().trim()
                if (prompt.isEmpty()) return@setOnClickListener
                val selectedModel = modelSpinner.selectedItem?.toString() ?: cfg.activeModel
                val updated = prefs.loadConfig().copy(activeModel = selectedModel)
                prefs.saveConfig(updated)
                replyView.text = "Running on $selectedModel..."
                scope.launch {
                    client.pushPreferences(updated)
                    val res = client.sendQuickMessage(prompt, selectedModel, updated.executionSpeed)
                    res.onSuccess { reply ->
                        promptInput.setText("")
                        replyView.text = reply
                    }.onFailure { err ->
                        replyView.text = "Error: ${err.message}"
                    }
                }
            }
        }
        actionRow.addView(voiceBtn)
        actionRow.addView(sendBtn)
        card.addView(actionRow)
        card.addView(replyView)

        // Active live AI phone call controls (if any)
        val liveCall = cachedSync?.activeCalls?.firstOrNull()
        if (liveCall != null) {
            val callBox = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(10), dp(8), dp(10), dp(8))
                background = GradientDrawable().apply {
                    cornerRadius = dp(10).toFloat()
                    setColor(Color.parseColor("#0F291A"))
                    setStroke(dp(1), Color.parseColor("#22C55E"))
                }
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(4)
                    bottomMargin = dp(6)
                }
            }
            val mins = liveCall.durationSec / 60
            val secs = liveCall.durationSec % 60
            val callTitle = TextView(this).apply {
                text = "Live Call · ${liveCall.recipientName} (%02d:%02d)".format(mins, secs)
                setTextColor(Color.parseColor("#22C55E"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            }
            val callSub = TextView(this).apply {
                text = "${liveCall.status.uppercase()} · ${liveCall.recipientPhone}"
                setTextColor(Color.parseColor("#9AA6B5"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            }
            val callBtnRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(6)
                }
            }
            fun callActionBtn(label: String, colorHex: String, onClick: () -> Unit): Button =
                Button(this).apply {
                    text = label
                    isAllCaps = false
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
                    setTextColor(Color.parseColor("#F3F6FA"))
                    background = GradientDrawable().apply {
                        cornerRadius = dp(6).toFloat()
                        setColor(Color.parseColor(colorHex))
                    }
                    layoutParams = LinearLayout.LayoutParams(0, dp(32), 1f).apply { marginEnd = dp(4) }
                    setOnClickListener { onClick() }
                }
            callBtnRow.addView(callActionBtn(if (liveCall.muted) "Unmute" else "Mute", "#1F2630") {
                scope.launch {
                    client.controlCall(liveCall.id, if (liveCall.muted) "unmute" else "mute")
                    refreshSyncState()
                }
            })
            callBtnRow.addView(callActionBtn("Interrupt", "#334155") {
                scope.launch { client.interruptCall(liveCall.id) }
            })
            callBtnRow.addView(callActionBtn("Expand", "#0369A1") {
                closePanel()
                startActivity(Intent(this@FloatingCapsuleService, LiveCallActivity::class.java).apply {
                    putExtra(LiveCallActivity.EXTRA_CALL_ID, liveCall.id)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                })
            })
            callBtnRow.addView(callActionBtn("End", "#DC2626") {
                scope.launch {
                    client.endCall(liveCall.id)
                    refreshSyncState()
                }
            })
            callBox.addView(callTitle)
            callBox.addView(callSub)
            callBox.addView(callBtnRow)
            card.addView(callBox)
        }

        // Active tasks section
        val tasks = cachedSync?.activeTasks.orEmpty().take(3)
        if (tasks.isNotEmpty()) {
            val taskHeader = TextView(this).apply {
                text = "Active Tasks (${tasks.size})"
                setTextColor(Color.parseColor("#9AA6B5"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                setPadding(0, dp(6), 0, dp(4))
            }
            card.addView(taskHeader)
            tasks.forEach { task ->
                val row = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(dp(8), dp(6), dp(8), dp(6))
                    background = GradientDrawable().apply {
                        cornerRadius = dp(8).toFloat()
                        setColor(Color.parseColor("#1F2630"))
                    }
                    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                        bottomMargin = dp(4)
                    }
                }
                val info = TextView(this).apply {
                    text = "${task.title} (${task.status})"
                    setTextColor(Color.parseColor("#F3F6FA"))
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                    layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                }
                val action = if (task.status == "running") "pause" else "resume"
                val toggleBtn = Button(this).apply {
                    text = if (action == "pause") "Pause" else "Resume"
                    isAllCaps = false
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
                    setTextColor(Color.parseColor("#F3F6FA"))
                    setBackgroundColor(Color.TRANSPARENT)
                    setOnClickListener {
                        scope.launch {
                            client.controlTask(task.id, action)
                            refreshSyncState()
                        }
                    }
                }
                val stopBtn = Button(this).apply {
                    text = "Stop"
                    isAllCaps = false
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
                    setTextColor(Color.parseColor("#EF4444"))
                    setBackgroundColor(Color.TRANSPARENT)
                    setOnClickListener {
                        scope.launch {
                            client.controlTask(task.id, "cancel")
                            refreshSyncState()
                        }
                    }
                }
                row.addView(info)
                row.addView(toggleBtn)
                row.addView(stopBtn)
                card.addView(row)
            }
        }

        // Bottom settings + MCP reconnect links
        val footer = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(6)
            }
        }
        val settingsBtn = Button(this).apply {
            text = "Settings"
            isAllCaps = false
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setTextColor(Color.parseColor("#9AA6B5"))
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener {
                closePanel()
                startActivity(Intent(this@FloatingCapsuleService, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                })
            }
            layoutParams = LinearLayout.LayoutParams(0, dp(34), 1f)
        }
        val reconnectBtn = Button(this).apply {
            text = "Reconnect MCP"
            isAllCaps = false
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setTextColor(Color.parseColor("#38BDF8"))
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener {
                replyView.text = "Reconnecting MCP..."
                scope.launch {
                    client.reconnectMcp()
                        .onSuccess {
                            replyView.text = "MCP reconnect requested."
                            refreshSyncState()
                        }
                        .onFailure { replyView.text = "MCP reconnect failed: ${it.message}" }
                }
            }
            layoutParams = LinearLayout.LayoutParams(0, dp(34), 1f)
        }
        footer.addView(settingsBtn)
        footer.addView(reconnectBtn)
        card.addView(footer)

        val scroll = ScrollView(this).apply {
            addView(card)
            setOnTouchListener { _, event ->
                if (event.actionMasked == MotionEvent.ACTION_OUTSIDE) {
                    closePanel()
                    true
                } else {
                    false
                }
            }
        }
        val params = WindowManager.LayoutParams(
            width,
            ViewGroup.LayoutParams.WRAP_CONTENT,
            overlayWindowType(),
            WindowManager.LayoutParams.FLAG_DIM_BEHIND or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH or
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.CENTER
            dimAmount = 0.35f
            @Suppress("DEPRECATION")
            softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
        }

        try {
            windowManager.addView(scroll, params)
            panelView = scroll
            panelParams = params
            isExpanded = true
            handler.removeCallbacks(autoHideRunnable)
            refreshSyncState()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to open expanded capsule panel", e)
            panelView = null
            panelParams = null
            isExpanded = false
            Toast.makeText(this, "Unable to open capsule panel: ${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    private fun startVoiceCapture(targetInput: EditText, statusView: TextView) {
        val granted = ContextCompat.checkSelfPermission(
            this,
            android.Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            statusView.text = "Grant Microphone permission in CowAgent Companion settings first."
            return
        }
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            statusView.text = "Speech recognition service is unavailable on this device."
            return
        }
        speechRecognizer?.destroy()
        val recognizer = SpeechRecognizer.createSpeechRecognizer(this)
        speechRecognizer = recognizer
        recognizer.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) { statusView.text = "Listening..." }
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() { statusView.text = "Processing speech..." }
            override fun onError(error: Int) { statusView.text = "Voice error ($error). Try again." }
            override fun onResults(results: Bundle?) {
                val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                if (text.isNotEmpty()) {
                    targetInput.setText(text)
                    statusView.text = "Captured: $text"
                }
            }
            override fun onPartialResults(partialResults: Bundle?) {}
            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
        }
        recognizer.startListening(intent)
    }

    private fun refreshSyncState() {
        if (prefs.backendUrl.isEmpty()) return
        scope.launch {
            client.fetchSyncState().onSuccess { sync ->
                cachedSync = sync
                if (sync.availableModels.isNotEmpty()) cachedModels = sync.availableModels
                prefs.mergeRemoteSync(sync.activeModel, sync.executionSpeed, sync.capsuleSettings)
                updateCapsuleCallBadge(sync.activeCalls.firstOrNull())
            }.onFailure { err ->
                if (isExpanded) {
                    Toast.makeText(this@FloatingCapsuleService, "Sync error: ${err.message}", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun updateCapsuleCallBadge(activeCall: ActiveCallSummary?) {
        val label = capsuleLabel ?: return
        val root = capsuleView ?: return
        if (activeCall != null) {
            val mins = activeCall.durationSec / 60
            val secs = activeCall.durationSec % 60
            label.text = "%d:%02d".format(mins, secs)
            label.setTextColor(Color.parseColor("#FFFFFF"))
            root.background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#166534"))
                setStroke(dp(2), Color.parseColor("#4ADE80"))
            }
        } else {
            label.text = "C"
            label.setTextColor(Color.parseColor("#22C55E"))
            root.background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#161B22"))
                setStroke(dp(2), Color.parseColor("#22C55E"))
            }
        }
    }

    private fun removeOverlays() {
        closePanel()
        capsuleView?.let { runCatching { windowManager.removeView(it) } }
        capsuleView = null
        capsuleParams = null
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.notification_channel_name),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = getString(R.string.notification_channel_desc)
                setShowBadge(false)
            }
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, FloatingCapsuleService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_cowagent_capsule)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_body))
            .setContentIntent(openIntent)
            .addAction(0, getString(R.string.action_pause), stopIntent)
            .setOngoing(true)
            .setSilent(true)
            .build()
    }

    companion object {
        private const val TAG = "FloatingCapsuleService"
        @Volatile
        var isRunning: Boolean = false
        const val ACTION_START = "com.cowagent.companion.ACTION_START"
        const val ACTION_STOP = "com.cowagent.companion.ACTION_STOP"
        const val ACTION_REFRESH = "com.cowagent.companion.ACTION_REFRESH"
        const val ACTION_RESET_POS = "com.cowagent.companion.ACTION_RESET_POS"
        private const val CHANNEL_ID = "cowagent_floating_capsule"
        private const val NOTIFICATION_ID = 4201
        private const val AUTO_HIDE_DELAY_MS = 4500L
        private const val POLL_INTERVAL_MS = 10_000L
        private const val CALL_POLL_INTERVAL_MS = 3_000L
    }
}
