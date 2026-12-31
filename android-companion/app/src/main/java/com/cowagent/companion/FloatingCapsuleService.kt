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
import android.graphics.Typeface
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
import android.view.animation.OvershootInterpolator
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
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
import kotlin.math.cos
import kotlin.math.sin

class FloatingCapsuleService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var prefs: CapsulePrefs
    private lateinit var client: CowAgentClient
    private lateinit var windowManager: WindowManager

    private var capsuleView: View? = null
    private var capsuleIcon: ImageView? = null
    private var capsuleCallLabel: TextView? = null
    private var arcMenuView: View? = null
    private var panelView: View? = null

    private var capsuleParams: WindowManager.LayoutParams? = null
    private var arcMenuParams: WindowManager.LayoutParams? = null
    private var panelParams: WindowManager.LayoutParams? = null

    private var isArcOpen = false
    private var isExpanded = false
    private var isHiddenByUser = false
    private var isHiddenForFullscreen = false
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

    private val autoHideRunnable = Runnable { applyEdgeAutoHide() }
    private val pollRunnable = object : Runnable {
        override fun run() {
            val hasCall = cachedSync?.activeCalls?.isNotEmpty() == true
            if (isExpanded || isArcOpen || hasCall) {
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
                isHiddenByUser = false
                removeOverlays()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_HIDE -> {
                if (!startForegroundCompat(buildNotification(hidden = true))) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                isRunning = true
                isHiddenByUser = true
                closeArcMenu()
                closePanel()
                capsuleView?.visibility = View.GONE
                updateNotification(hidden = true)
            }
            ACTION_SHOW -> {
                if (!Settings.canDrawOverlays(this)) {
                    stopWithPermissionNotice()
                    return START_NOT_STICKY
                }
                if (!startForegroundCompat(buildNotification(hidden = false))) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                isRunning = true
                isHiddenByUser = false
                showCapsuleIfNeeded()
                capsuleView?.visibility = View.VISIBLE
                applyConfigToCapsule()
                updateNotification(hidden = false)
                refreshSyncState()
            }
            ACTION_OPEN_ARC -> {
                if (!Settings.canDrawOverlays(this)) {
                    stopWithPermissionNotice()
                    return START_NOT_STICKY
                }
                if (!startForegroundCompat(buildNotification(hidden = false))) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                isRunning = true
                isHiddenByUser = false
                showCapsuleIfNeeded()
                capsuleView?.visibility = View.VISIBLE
                applyConfigToCapsule()
                updateNotification(hidden = false)
                openArcMenu()
            }
            ACTION_REFRESH -> {
                if (!Settings.canDrawOverlays(this)) {
                    stopWithPermissionNotice()
                    return START_NOT_STICKY
                }
                if (capsuleView != null) {
                    applyConfigToCapsule()
                    refreshSyncState()
                }
            }
            ACTION_RESET_POS -> {
                prefs.restoreDefaultPosition()
                isHiddenByUser = false
                capsuleView?.visibility = View.VISIBLE
                applyConfigToCapsule()
                updateNotification(hidden = false)
            }
            else -> {
                if (!Settings.canDrawOverlays(this)) {
                    stopWithPermissionNotice()
                    return START_NOT_STICKY
                }
                if (!startForegroundCompat(buildNotification(hidden = false))) {
                    isRunning = false
                    stopSelf()
                    return START_NOT_STICKY
                }
                isRunning = true
                isHiddenByUser = false
                showCapsuleIfNeeded()
                capsuleView?.visibility = View.VISIBLE
                applyConfigToCapsule()
                updateNotification(hidden = false)
                refreshSyncState()
                handler.removeCallbacks(pollRunnable)
                handler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
            }
        }
        return START_STICKY
    }

    private fun stopWithPermissionNotice() {
        Log.w(TAG, "Overlay permission not granted; stopping FloatingCapsuleService")
        Toast.makeText(
            this,
            "Grant 'Display over other apps' permission in Settings to float CowAgent everywhere.",
            Toast.LENGTH_LONG,
        ).show()
        isRunning = false
        removeOverlays()
        stopSelf()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val cfg = prefs.loadConfig()
        val isLandscape = newConfig.orientation == Configuration.ORIENTATION_LANDSCAPE
        isHiddenForFullscreen = cfg.hideInFullscreen && isLandscape
        applyConfigToCapsule()
        if (isArcOpen) {
            closeArcMenu()
            if (!isHiddenForFullscreen && !isHiddenByUser) openArcMenu()
        }
        if (isExpanded) {
            closePanel()
            if (!isHiddenForFullscreen && !isHiddenByUser) openPanel(PanelMode.TYPE)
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
        val width = (dp(52) * cfg.cardSize).toInt().coerceIn(dp(40), dp(72))
        val height = (dp(44) * cfg.cardSize).toInt().coerceIn(dp(34), dp(60))
        val bounds = safeBounds()

        val root = FrameLayout(this).apply {
            background = capsuleBackground(hasActiveCall = false, heightPx = height)
            elevation = dp(10).toFloat()
            alpha = cfg.idleOpacity.coerceIn(0.25f, 1.0f)
        }

        val icon = ImageView(this).apply {
            setImageResource(R.drawable.ic_capsule_eyes)
            scaleType = ImageView.ScaleType.FIT_CENTER
            val p = (dp(11) * cfg.cardSize).toInt()
            setPadding(p, p, p, p)
        }
        capsuleIcon = icon
        root.addView(
            icon,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.CENTER,
            ),
        )

        val callLabel = TextView(this).apply {
            visibility = View.GONE
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f * cfg.cardSize)
            setTypeface(typeface, Typeface.BOLD)
            gravity = Gravity.CENTER
        }
        capsuleCallLabel = callLabel
        root.addView(
            callLabel,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.CENTER,
            ),
        )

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
                    root.animate().alpha(1.0f).setDuration(100L).start()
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
                    if (abs(dx) > dp(6) || abs(dy) > dp(6)) {
                        dragging = true
                        if (isArcOpen) closeArcMenu()
                    }
                    params.x = clampX(startX + dx, params.width)
                    params.y = clampY(startY + dy, params.height)
                    runCatching { windowManager.updateViewLayout(root, params) }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!dragging) {
                        if (isExpanded) {
                            closePanel()
                        } else if (isArcOpen) {
                            closeArcMenu()
                        } else {
                            openArcMenu()
                        }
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
        } catch (e: SecurityException) {
            Log.e(TAG, "Overlay permission revoked", e)
            stopWithPermissionNotice()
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

    private fun capsuleBackground(hasActiveCall: Boolean, heightPx: Int): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = (heightPx / 2f)
            if (hasActiveCall) {
                setColor(Color.parseColor("#166534"))
                setStroke(dp(2), Color.parseColor("#4ADE80"))
            } else {
                setColor(Color.parseColor("#111113"))
                setStroke(dp(1), Color.parseColor("#3F3F46"))
            }
        }

    private fun snapToNearestEdge(params: WindowManager.LayoutParams) {
        val bounds = safeBounds()
        val maxW = (bounds.width() - params.width).coerceAtLeast(1)
        val maxH = (bounds.height() - params.height).coerceAtLeast(1)
        val snapRight = params.x + params.width / 2 >= bounds.width() / 2
        params.x = if (snapRight) maxW else dp(4)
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
        if (cfg.autoHideEdge && !isExpanded && !isArcOpen && !isHiddenByUser && !isHiddenForFullscreen) {
            handler.postDelayed(autoHideRunnable, AUTO_HIDE_DELAY_MS)
        }
    }

    private fun applyEdgeAutoHide() {
        val view = capsuleView ?: return
        val params = capsuleParams ?: return
        val cfg = prefs.loadConfig()
        if (!cfg.autoHideEdge || isExpanded || isArcOpen || isHiddenByUser || isHiddenForFullscreen) return
        val bounds = safeBounds()
        val tuck = (params.width * 0.28f).toInt()
        val isRight = params.x + params.width / 2 >= bounds.width() / 2
        params.x = if (isRight) (bounds.width() - params.width + tuck) else -tuck
        view.animate().alpha(cfg.idleOpacity.coerceIn(0.25f, 1.0f)).setDuration(180L).start()
        isEdgeHidden = true
        runCatching { windowManager.updateViewLayout(view, params) }
    }

    private fun applyConfigToCapsule() {
        val view = capsuleView ?: return
        val params = capsuleParams ?: return
        val cfg = prefs.loadConfig()
        val bounds = safeBounds()
        val width = (dp(52) * cfg.cardSize).toInt().coerceIn(dp(40), dp(72))
        val height = (dp(44) * cfg.cardSize).toInt().coerceIn(dp(34), dp(60))
        params.width = width
        params.height = height
        params.x = clampX(((bounds.width() - width) * cfg.lastXRatio).toInt(), width)
        params.y = clampY((bounds.top + (bounds.height() - height) * cfg.lastYRatio).toInt(), height)
        val shouldHide = !cfg.enabled || isHiddenByUser || isHiddenForFullscreen
        view.visibility = if (shouldHide) View.GONE else View.VISIBLE
        view.alpha = if (isArcOpen || isExpanded) 1.0f else cfg.idleOpacity.coerceIn(0.25f, 1.0f)
        view.background = capsuleBackground(cachedSync?.activeCalls?.isNotEmpty() == true, height)
        val p = (dp(11) * cfg.cardSize).toInt()
        capsuleIcon?.setPadding(p, p, p, p)
        runCatching { windowManager.updateViewLayout(view, params) }
        scheduleAutoHide()
    }

    // -------------------------------------------------------------------------
    // Radial / Curved Arc Menu (matches Screenshot 2)
    // -------------------------------------------------------------------------

    private data class ArcAction(
        val key: String,
        val label: String,
        val iconRes: Int,
        val bgHex: String,
        val iconTintHex: String? = null,
    )

    private fun resolveArcActions(cfg: CapsuleConfig): List<ArcAction> {
        val catalog = mapOf(
            "ask_screen" to ArcAction("ask_screen", "Ask about this screen", R.drawable.ic_arc_screen, "#3B82F6"),
            "voice" to ArcAction("voice", "Talk", R.drawable.ic_arc_mic, "#1E1E22"),
            "ask" to ArcAction("ask", "Type", R.drawable.ic_arc_keyboard, "#1E1E22"),
            "tasks" to ArcAction("tasks", "Saved tasks", R.drawable.ic_arc_star, "#1E1E22"),
            "hide" to ArcAction("hide", "Hide", R.drawable.ic_arc_eye_off, "#1E1E22", "#A1A1AA"),
            "speed" to ArcAction("speed", "Speed mode", R.drawable.ic_arc_grid, "#1E1E22"),
            "models" to ArcAction("models", "Models", R.drawable.ic_arc_display, "#1E1E22"),
            "mcp" to ArcAction("mcp", "Reconnect MCP", R.drawable.ic_arc_dots, "#1E1E22"),
            "history" to ArcAction("history", "Tasks history", R.drawable.ic_arc_star, "#1E1E22"),
        )
        val list = cfg.shortcuts.mapNotNull { catalog[CapsulePrefs.normalizeShortcut(it)] }.toMutableList()
        if (list.isEmpty()) {
            return CapsulePrefs.DEFAULT_ARC_SHORTCUTS.mapNotNull { catalog[it] }
        }
        // Keep the Hide action accessible at the end if the user enabled fewer than 6 shortcuts
        if (list.none { it.key == "hide" }) {
            catalog["hide"]?.let { list.add(it) }
        }
        return list.take(6)
    }

    private fun closeArcMenu() {
        arcMenuView?.let { runCatching { windowManager.removeView(it) } }
        arcMenuView = null
        arcMenuParams = null
        isArcOpen = false
        val cfg = prefs.loadConfig()
        capsuleView?.animate()?.alpha(cfg.idleOpacity.coerceIn(0.25f, 1.0f))?.setDuration(140L)?.start()
        scheduleAutoHide()
    }

    private fun openArcMenu() {
        closePanel()
        closeArcMenu()
        val capParams = capsuleParams ?: return
        val cfg = prefs.loadConfig()
        val bounds = safeBounds()

        // Ensure capsule is fully visible and not tucked while arc is open
        if (isEdgeHidden) {
            isEdgeHidden = false
            snapToNearestEdge(capParams)
        }
        capsuleView?.alpha = 1.0f

        val actions = resolveArcActions(cfg)
        val capsuleCenterX = capParams.x + capParams.width / 2f
        val capsuleCenterY = capParams.y + capParams.height / 2f
        val dockRight = capsuleCenterX >= bounds.width() / 2f

        val container = FrameLayout(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener { closeArcMenu() }
        }

        val scale = cfg.cardSize.coerceIn(0.85f, 1.2f)
        val radiusPx = (dp(122) * scale)
        val count = actions.size
        // Fan cleanly from top to bottom along a smooth vertical arc around the docked capsule
        val anglesDeg: List<Double> = when {
            count <= 1 -> listOf(0.0)
            count == 5 -> if (dockRight) listOf(-108.0, -144.0, 180.0, 144.0, 108.0) else listOf(-72.0, -36.0, 0.0, 36.0, 72.0)
            else -> {
                val startDeg = if (dockRight) -106.0 else -74.0
                val endDeg = if (dockRight) 106.0 else 74.0
                val span = if (dockRight) 360.0 - 212.0 else (endDeg - startDeg)
                List(count) { i ->
                    val frac = i.toDouble() / (count - 1).coerceAtLeast(1)
                    if (dockRight) {
                        val a = -106.0 - frac * span
                        a
                    } else {
                        startDeg + frac * span
                    }
                }
            }
        }

        val itemWidthEstimate = (dp(215) * scale).toInt()
        val circleSize = (dp(48) * scale).toInt()

        actions.forEachIndexed { idx, action ->
            val rad = Math.toRadians(anglesDeg[idx])
            val offsetX = (cos(rad) * radiusPx).toFloat()
            val offsetY = (sin(rad) * radiusPx).toFloat()
            // Slightly adjust radii for top/bottom symmetry like Screenshot 2
            val targetCircleCenterX = capsuleCenterX + offsetX
            val targetCircleCenterY = (capsuleCenterY + offsetY)
                .coerceIn((bounds.top + circleSize).toFloat(), (bounds.bottom - circleSize).toFloat())

            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                alpha = 0f
                scaleX = 0.72f
                scaleY = 0.72f
                setOnClickListener {
                    closeArcMenu()
                    handleArcAction(action.key)
                }
            }

            val iconCircle = FrameLayout(this).apply {
                background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(Color.parseColor(action.bgHex))
                    if (action.bgHex != "#3B82F6") {
                        setStroke(dp(1), Color.parseColor("#3F3F46"))
                    }
                }
                elevation = dp(8).toFloat()
            }
            val iconView = ImageView(this).apply {
                setImageResource(action.iconRes)
                if (action.iconTintHex != null) {
                    setColorFilter(Color.parseColor(action.iconTintHex))
                }
            }
            val iconPad = (dp(12) * scale).toInt()
            iconCircle.addView(
                iconView,
                FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    Gravity.CENTER,
                ).apply {
                    setMargins(iconPad, iconPad, iconPad, iconPad)
                },
            )

            val labelPill = TextView(this).apply {
                text = action.label
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                setTypeface(typeface, Typeface.BOLD)
                maxLines = 1
                setPadding(dp(12), dp(6), dp(12), dp(6))
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dp(18).toFloat()
                    setColor(Color.parseColor("#E6141416"))
                    setStroke(dp(1), Color.parseColor("#2E2E32"))
                }
                elevation = dp(6).toFloat()
            }

            val labelLp = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                if (dockRight) marginEnd = dp(10) else marginStart = dp(10)
            }
            val circleLp = LinearLayout.LayoutParams(circleSize, circleSize)

            if (dockRight) {
                row.addView(labelPill, labelLp)
                row.addView(iconCircle, circleLp)
            } else {
                row.addView(iconCircle, circleLp)
                row.addView(labelPill, labelLp)
            }

            row.measure(
                View.MeasureSpec.makeMeasureSpec(itemWidthEstimate, View.MeasureSpec.AT_MOST),
                View.MeasureSpec.makeMeasureSpec(circleSize + dp(8), View.MeasureSpec.AT_MOST),
            )
            val measuredW = row.measuredWidth.coerceAtLeast(circleSize)
            val measuredH = row.measuredHeight.coerceAtLeast(circleSize)

            val rawLeft = if (dockRight) {
                (targetCircleCenterX + circleSize / 2f - measuredW).toInt()
            } else {
                (targetCircleCenterX - circleSize / 2f).toInt()
            }
            val clampedLeft = rawLeft.coerceIn(dp(8), (bounds.width() - measuredW - dp(8)).coerceAtLeast(dp(8)))
            val clampedTop = (targetCircleCenterY - measuredH / 2f).toInt()
                .coerceIn(bounds.top + dp(12), (bounds.bottom - measuredH - dp(12)).coerceAtLeast(bounds.top + dp(12)))

            val lp = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.START,
            ).apply {
                leftMargin = clampedLeft
                topMargin = clampedTop
            }
            container.addView(row, lp)

            row.animate()
                .alpha(1f)
                .scaleX(1f)
                .scaleY(1f)
                .setStartDelay((idx * 28).toLong())
                .setDuration(190L)
                .setInterpolator(OvershootInterpolator(1.15f))
                .start()
        }

        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            overlayWindowType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
        }

        try {
            windowManager.addView(container, params)
            arcMenuView = container
            arcMenuParams = params
            isArcOpen = true
            handler.removeCallbacks(autoHideRunnable)
            refreshSyncState()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to open radial arc menu", e)
            openPanel(PanelMode.TYPE)
        }
    }

    private fun handleArcAction(key: String) {
        when (CapsulePrefs.normalizeShortcut(key)) {
            "ask_screen" -> openPanel(PanelMode.ASK_SCREEN)
            "voice" -> openPanel(PanelMode.TALK)
            "ask" -> openPanel(PanelMode.TYPE)
            "tasks", "history" -> openPanel(PanelMode.TASKS)
            "hide" -> {
                isHiddenByUser = true
                closeArcMenu()
                closePanel()
                capsuleView?.visibility = View.GONE
                updateNotification(hidden = true)
                Toast.makeText(
                    this,
                    "Capsule hidden. Tap 'Show Capsule' in notification or Quick Settings tile to bring it back.",
                    Toast.LENGTH_LONG,
                ).show()
            }
            "mcp" -> {
                openPanel(PanelMode.TYPE)
                scope.launch {
                    client.reconnectMcp()
                        .onSuccess {
                            Toast.makeText(this@FloatingCapsuleService, "MCP reconnect requested.", Toast.LENGTH_SHORT).show()
                            refreshSyncState()
                        }
                        .onFailure {
                            Toast.makeText(this@FloatingCapsuleService, "MCP reconnect failed: ${it.message}", Toast.LENGTH_SHORT).show()
                        }
                }
            }
            else -> openPanel(PanelMode.TYPE)
        }
    }

    // -------------------------------------------------------------------------
    // Expanded Command Card (Type / Talk / Ask about this screen / Saved tasks)
    // -------------------------------------------------------------------------

    private enum class PanelMode { TYPE, TALK, ASK_SCREEN, TASKS }

    private fun closePanel() {
        panelView?.let { runCatching { windowManager.removeView(it) } }
        panelView = null
        panelParams = null
        isExpanded = false
        val cfg = prefs.loadConfig()
        capsuleView?.animate()?.alpha(cfg.idleOpacity.coerceIn(0.25f, 1.0f))?.setDuration(140L)?.start()
        scheduleAutoHide()
    }

    private fun openPanel(mode: PanelMode) {
        closeArcMenu()
        closePanel()
        val cfg = prefs.loadConfig()
        val width = (screenWidth() * 0.92f).toInt().coerceAtMost((dp(360) * cfg.cardSize).toInt())

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(14), dp(16), dp(14))
            background = GradientDrawable().apply {
                cornerRadius = dp(20).toFloat()
                setColor(Color.parseColor("#18181B"))
                setStroke(dp(1), Color.parseColor("#2E2E32"))
            }
            elevation = dp(16).toFloat()
        }

        val headerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val titleText = when (mode) {
            PanelMode.ASK_SCREEN -> "Ask about this screen"
            PanelMode.TALK -> "Talk to CowAgent"
            PanelMode.TASKS -> "Saved & Active Tasks"
            PanelMode.TYPE -> "CowAgent"
        }
        val title = TextView(this).apply {
            text = titleText
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setTypeface(typeface, Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val mcpBadge = TextView(this).apply {
            val connected = cachedSync?.androidMcpConnected == true
            text = if (connected) "Android Live" else "MCP Offline"
            setTextColor(Color.parseColor(if (connected) "#22C55E" else "#F59E0B"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            setPadding(dp(8), dp(3), dp(8), dp(3))
            background = GradientDrawable().apply {
                cornerRadius = dp(10).toFloat()
                setColor(Color.parseColor(if (connected) "#163523" else "#332611"))
            }
        }
        val closeBtn = Button(this).apply {
            text = "✕"
            setTextColor(Color.parseColor("#A1A1AA"))
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener { closePanel() }
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(36))
        }
        headerRow.addView(title)
        headerRow.addView(mcpBadge)
        headerRow.addView(closeBtn)
        card.addView(headerRow)

        val promptInput = EditText(this).apply {
            hint = when (mode) {
                PanelMode.ASK_SCREEN -> "What would you like to know about this screen?"
                PanelMode.TALK -> "Listening or type here..."
                else -> "Ask CowAgent to run an action..."
            }
            setHintTextColor(Color.parseColor("#71717A"))
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            maxLines = 3
            setPadding(dp(12), dp(10), dp(12), dp(10))
            background = GradientDrawable().apply {
                cornerRadius = dp(12).toFloat()
                setColor(Color.parseColor("#0D0D0F"))
                setStroke(dp(1), Color.parseColor("#2E2E32"))
            }
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(10)
            }
        }

        val replyView = TextView(this).apply {
            text = "Ready · Active model: ${cfg.activeModel}"
            setTextColor(Color.parseColor("#A1A1AA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            maxLines = 6
            ellipsize = TextUtils.TruncateAt.END
            setPadding(0, dp(8), 0, dp(6))
        }

        val modelSpinner = Spinner(this).apply {
            val items = cachedModels.ifEmpty { listOf(cfg.activeModel) }
            adapter = ArrayAdapter(this@FloatingCapsuleService, android.R.layout.simple_spinner_dropdown_item, items)
            setSelection(items.indexOf(cfg.activeModel).coerceAtLeast(0))
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            }
        }

        if (mode != PanelMode.TASKS) {
            // Speed selector row
            val speedRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(10)
                }
            }
            listOf("fast" to "Fast", "standard" to "Standard", "human_like" to "Human-like").forEach { (sMode, label) ->
                val selected = cfg.executionSpeed == sMode
                speedRow.addView(Button(this).apply {
                    text = label
                    isAllCaps = false
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                    setTextColor(Color.parseColor(if (selected) "#000000" else "#E4E4E7"))
                    background = GradientDrawable().apply {
                        cornerRadius = dp(10).toFloat()
                        setColor(Color.parseColor(if (selected) "#FFFFFF" else "#27272A"))
                    }
                    layoutParams = LinearLayout.LayoutParams(0, dp(34), 1f).apply { marginEnd = dp(4) }
                    setOnClickListener {
                        val next = prefs.loadConfig().copy(executionSpeed = sMode)
                        prefs.saveConfig(next)
                        scope.launch { client.pushPreferences(next) }
                        openPanel(mode)
                    }
                })
            }
            card.addView(speedRow)
            card.addView(modelSpinner)
            card.addView(promptInput)

            val actionRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(8)
                }
            }
            actionRow.addView(Button(this).apply {
                text = "Talk"
                isAllCaps = false
                setTextColor(Color.WHITE)
                background = GradientDrawable().apply {
                    cornerRadius = dp(10).toFloat()
                    setColor(Color.parseColor("#27272A"))
                }
                layoutParams = LinearLayout.LayoutParams(0, dp(38), 1f).apply { marginEnd = dp(6) }
                setOnClickListener { startVoiceCapture(promptInput, replyView) }
            })
            actionRow.addView(Button(this).apply {
                text = if (mode == PanelMode.ASK_SCREEN) "Analyze Screen" else "Run"
                isAllCaps = false
                setTextColor(Color.WHITE)
                background = GradientDrawable().apply {
                    cornerRadius = dp(10).toFloat()
                    setColor(Color.parseColor(if (mode == PanelMode.ASK_SCREEN) "#3B82F6" else "#22C55E"))
                }
                layoutParams = LinearLayout.LayoutParams(0, dp(38), 1.4f)
                setOnClickListener {
                    val userText = promptInput.text.toString().trim()
                    val prompt = when {
                        userText.isNotEmpty() && mode == PanelMode.ASK_SCREEN ->
                            "First inspect the current Android screen with android_get_screen_state, then answer: $userText"
                        userText.isEmpty() && mode == PanelMode.ASK_SCREEN ->
                            "Inspect the current Android screen using android_get_screen_state and summarize what is visible plus helpful next actions."
                        else -> userText
                    }
                    if (prompt.isEmpty()) return@setOnClickListener
                    val selectedModel = modelSpinner.selectedItem?.toString() ?: cfg.activeModel
                    val updated = prefs.loadConfig().copy(activeModel = selectedModel)
                    prefs.saveConfig(updated)
                    replyView.text = "Running on $selectedModel..."
                    scope.launch {
                        client.pushPreferences(updated)
                        client.sendQuickMessage(prompt, selectedModel, updated.executionSpeed)
                            .onSuccess { reply ->
                                promptInput.setText("")
                                replyView.text = reply
                            }
                            .onFailure { err ->
                                replyView.text = "Error: ${err.message}"
                            }
                    }
                }
            })
            card.addView(actionRow)
            card.addView(replyView)
        }

        // Active live AI phone call controls (if any)
        val liveCall = cachedSync?.activeCalls?.firstOrNull()
        if (liveCall != null) {
            val callBox = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(10), dp(8), dp(10), dp(8))
                background = GradientDrawable().apply {
                    cornerRadius = dp(12).toFloat()
                    setColor(Color.parseColor("#0F291A"))
                    setStroke(dp(1), Color.parseColor("#22C55E"))
                }
                layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(8)
                    bottomMargin = dp(6)
                }
            }
            val mins = liveCall.durationSec / 60
            val secs = liveCall.durationSec % 60
            callBox.addView(TextView(this).apply {
                text = "Live Call · ${liveCall.recipientName} (%02d:%02d)".format(mins, secs)
                setTextColor(Color.parseColor("#22C55E"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            })
            callBox.addView(TextView(this).apply {
                text = "${liveCall.status.uppercase()} · ${liveCall.recipientPhone}"
                setTextColor(Color.parseColor("#A1A1AA"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            })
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
                    setTextColor(Color.WHITE)
                    background = GradientDrawable().apply {
                        cornerRadius = dp(8).toFloat()
                        setColor(Color.parseColor(colorHex))
                    }
                    layoutParams = LinearLayout.LayoutParams(0, dp(32), 1f).apply { marginEnd = dp(4) }
                    setOnClickListener { onClick() }
                }
            callBtnRow.addView(callActionBtn(if (liveCall.muted) "Unmute" else "Mute", "#27272A") {
                scope.launch {
                    client.controlCall(liveCall.id, if (liveCall.muted) "unmute" else "mute")
                    refreshSyncState()
                }
            })
            callBtnRow.addView(callActionBtn("Interrupt", "#3F3F46") {
                scope.launch { client.interruptCall(liveCall.id) }
            })
            callBtnRow.addView(callActionBtn("Expand", "#2563EB") {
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
            callBox.addView(callBtnRow)
            card.addView(callBox)
        }

        // Saved / Active tasks list
        val tasks = cachedSync?.activeTasks.orEmpty().take(if (mode == PanelMode.TASKS) 8 else 3)
        if (tasks.isNotEmpty() || mode == PanelMode.TASKS) {
            card.addView(TextView(this).apply {
                text = if (tasks.isNotEmpty()) "Active Tasks (${tasks.size})" else "No active tasks yet"
                setTextColor(Color.parseColor("#A1A1AA"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                setPadding(0, dp(10), 0, dp(6))
            })
            tasks.forEach { task ->
                val row = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(dp(10), dp(8), dp(10), dp(8))
                    background = GradientDrawable().apply {
                        cornerRadius = dp(10).toFloat()
                        setColor(Color.parseColor("#27272A"))
                    }
                    layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                        bottomMargin = dp(6)
                    }
                }
                row.addView(TextView(this).apply {
                    text = "${task.title} (${task.status})"
                    setTextColor(Color.WHITE)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                    layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                })
                val action = if (task.status == "running") "pause" else "resume"
                row.addView(Button(this).apply {
                    text = if (action == "pause") "Pause" else "Resume"
                    isAllCaps = false
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                    setTextColor(Color.WHITE)
                    setBackgroundColor(Color.TRANSPARENT)
                    setOnClickListener {
                        scope.launch {
                            client.controlTask(task.id, action)
                            refreshSyncState()
                        }
                    }
                })
                row.addView(Button(this).apply {
                    text = "Stop"
                    isAllCaps = false
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                    setTextColor(Color.parseColor("#EF4444"))
                    setBackgroundColor(Color.TRANSPARENT)
                    setOnClickListener {
                        scope.launch {
                            client.controlTask(task.id, "cancel")
                            refreshSyncState()
                        }
                    }
                })
                card.addView(row)
            }
        }

        val footer = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(6)
            }
        }
        footer.addView(Button(this).apply {
            text = "Settings"
            isAllCaps = false
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            setTextColor(Color.parseColor("#A1A1AA"))
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener {
                closePanel()
                startActivity(Intent(this@FloatingCapsuleService, MainActivity::class.java).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                })
            }
            layoutParams = LinearLayout.LayoutParams(0, dp(34), 1f)
        })
        footer.addView(Button(this).apply {
            text = "Reconnect MCP"
            isAllCaps = false
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            setTextColor(Color.parseColor("#3B82F6"))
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
        })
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
            dimAmount = 0.40f
            @Suppress("DEPRECATION")
            softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
        }

        try {
            windowManager.addView(scroll, params)
            panelView = scroll
            panelParams = params
            isExpanded = true
            capsuleView?.alpha = 1.0f
            handler.removeCallbacks(autoHideRunnable)
            refreshSyncState()

            if (mode == PanelMode.TALK) {
                handler.postDelayed({ startVoiceCapture(promptInput, replyView) }, 160L)
            } else if (mode == PanelMode.ASK_SCREEN && prefs.backendUrl.isNotEmpty()) {
                replyView.text = "Inspecting current screen via CowAgent..."
                scope.launch {
                    client.sendQuickMessage(
                        "Inspect the current Android screen using android_get_screen_state and summarize what is visible plus helpful next actions.",
                        cfg.activeModel,
                        cfg.executionSpeed,
                    ).onSuccess { reply ->
                        replyView.text = reply
                    }.onFailure { err ->
                        replyView.text = "Screen query error: ${err.message}"
                    }
                }
            }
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
        val root = capsuleView ?: return
        val icon = capsuleIcon ?: return
        val label = capsuleCallLabel ?: return
        val heightPx = capsuleParams?.height ?: dp(44)
        if (activeCall != null) {
            val mins = activeCall.durationSec / 60
            val secs = activeCall.durationSec % 60
            icon.visibility = View.GONE
            label.visibility = View.VISIBLE
            label.text = "%d:%02d".format(mins, secs)
            root.background = capsuleBackground(hasActiveCall = true, heightPx = heightPx)
        } else {
            label.visibility = View.GONE
            icon.visibility = View.VISIBLE
            root.background = capsuleBackground(hasActiveCall = false, heightPx = heightPx)
        }
    }

    private fun removeOverlays() {
        closeArcMenu()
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

    private fun updateNotification(hidden: Boolean) {
        getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, buildNotification(hidden))
    }

    private fun buildNotification(hidden: Boolean): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val toggleIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, FloatingCapsuleService::class.java).setAction(if (hidden) ACTION_SHOW else ACTION_HIDE),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_cowagent_capsule)
            .setContentTitle(getString(if (hidden) R.string.notification_title_hidden else R.string.notification_title))
            .setContentText(getString(if (hidden) R.string.notification_body_hidden else R.string.notification_body))
            .setContentIntent(openIntent)
            .addAction(0, getString(if (hidden) R.string.action_show else R.string.action_pause), toggleIntent)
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
        const val ACTION_SHOW = "com.cowagent.companion.ACTION_SHOW"
        const val ACTION_HIDE = "com.cowagent.companion.ACTION_HIDE"
        const val ACTION_OPEN_ARC = "com.cowagent.companion.ACTION_OPEN_ARC"
        const val ACTION_REFRESH = "com.cowagent.companion.ACTION_REFRESH"
        const val ACTION_RESET_POS = "com.cowagent.companion.ACTION_RESET_POS"
        private const val CHANNEL_ID = "cowagent_floating_capsule"
        private const val NOTIFICATION_ID = 4201
        private const val AUTO_HIDE_DELAY_MS = 4500L
        private const val POLL_INTERVAL_MS = 10_000L
        private const val CALL_POLL_INTERVAL_MS = 3_000L
    }
}
