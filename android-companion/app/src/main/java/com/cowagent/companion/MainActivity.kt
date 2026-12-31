package com.cowagent.companion

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.util.TypedValue
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.SwitchCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {
    private lateinit var prefs: CapsulePrefs
    private lateinit var client: CowAgentClient
    private lateinit var statusText: TextView
    private var assistantStatusBtn: Button? = null
    private var overlayActionBtn: Button? = null

    private val notifPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { refreshStatus() }

    private val micPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { refreshStatus() }

    private val contactsPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        refreshStatus()
        if (granted) syncDeviceContacts()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = CapsulePrefs(this)
        client = CowAgentClient(prefs)
        val isDeepLink = intent?.data?.scheme == "cowagent" && intent?.data?.host == "capsule"
        if (!isDeepLink && !prefs.setupCompleted && prefs.backendUrl.isEmpty()) {
            startActivity(Intent(this, SetupActivity::class.java))
            finish()
            return
        }
        setContentView(buildContentView())
        refreshStatus()
        handleDeepLinkIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleDeepLinkIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        if (prefs.pendingEnableAfterOverlay && Settings.canDrawOverlays(this)) {
            prefs.pendingEnableAfterOverlay = false
            val next = prefs.loadConfig().copy(enabled = true, alwaysVisible = true)
            prefs.saveConfig(next)
            sendServiceAction(FloatingCapsuleService.ACTION_START)
            lifecycleScope.launch { client.pushPreferences(next) }
            Toast.makeText(this, "Global floating capsule enabled across all screens.", Toast.LENGTH_LONG).show()
        }
        refreshStatus()
    }

    private fun handleDeepLinkIntent(incoming: Intent?) {
        val uri = incoming?.data ?: return
        if (uri.scheme != "cowagent" || uri.host != "capsule") return
        val path = uri.path.orEmpty().trim('/').lowercase()
        when (path) {
            "permissions", "enable", "start", "" -> {
                if (!Settings.canDrawOverlays(this)) {
                    prefs.pendingEnableAfterOverlay = true
                    openOverlayPermissionSettings()
                } else {
                    val next = prefs.loadConfig().copy(enabled = true)
                    prefs.saveConfig(next)
                    sendServiceAction(FloatingCapsuleService.ACTION_START)
                    lifecycleScope.launch { client.pushPreferences(next) }
                    Toast.makeText(this, "Global floating capsule started.", Toast.LENGTH_SHORT).show()
                }
            }
            "settings" -> {
                // Main screen already displays Floating Capsule settings
            }
            "assistant" -> {
                openAssistantSettings()
            }
        }
    }

    private fun openOverlayPermissionSettings() {
        prefs.pendingEnableAfterOverlay = true
        val overlayIntent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:$packageName"),
        )
        runCatching { startActivity(overlayIntent) }.onFailure {
            Toast.makeText(this, "Open Android Settings > Apps > CowAgent Companion > Display over other apps.", Toast.LENGTH_LONG).show()
        }
    }

    private fun openBatteryUnrestrictedSettings() {
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        if (pm.isIgnoringBatteryOptimizations(packageName)) {
            Toast.makeText(this, "Battery is already set to Unrestricted.", Toast.LENGTH_SHORT).show()
            return
        }
        val directIntent = Intent(
            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:$packageName"),
        )
        val fallbackIntent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
        runCatching { startActivity(directIntent) }
            .recoverCatching { startActivity(fallbackIntent) }
            .onFailure {
                Toast.makeText(this, "Open Android Settings > Apps > CowAgent Companion > Battery > Unrestricted.", Toast.LENGTH_LONG).show()
            }
    }

    private fun openAssistantSettings() {
        val intent = Intent(Settings.ACTION_VOICE_INPUT_SETTINGS)
        runCatching { startActivity(intent) }.onFailure {
            Toast.makeText(this, "Open Android Settings > Apps > Default apps > Digital assistant app.", Toast.LENGTH_LONG).show()
        }
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun cardContainer(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(16), dp(14), dp(16), dp(14))
        background = GradientDrawable().apply {
            cornerRadius = dp(14).toFloat()
            setColor(Color.parseColor("#161B22"))
            setStroke(dp(1), Color.parseColor("#2D3643"))
        }
        layoutParams = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = dp(12) }
    }

    private fun sectionTitle(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(Color.parseColor("#F3F6FA"))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
        setPadding(0, 0, 0, dp(8))
    }

    private fun helperText(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(Color.parseColor("#9AA6B5"))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        setPadding(0, 0, 0, dp(8))
    }

    private fun makeSwitch(label: String, checked: Boolean, onChanged: (Boolean) -> Unit): SwitchCompat =
        SwitchCompat(this).apply {
            text = label
            isChecked = checked
            setTextColor(Color.parseColor("#F3F6FA"))
            setPadding(0, dp(6), 0, dp(6))
            setOnCheckedChangeListener { _, isChecked -> onChanged(isChecked) }
        }

    private fun makeButton(label: String, primary: Boolean = false, onClick: () -> Unit): Button =
        Button(this).apply {
            text = label
            isAllCaps = false
            setTextColor(Color.parseColor(if (primary) "#0E1117" else "#F3F6FA"))
            background = GradientDrawable().apply {
                cornerRadius = dp(10).toFloat()
                setColor(Color.parseColor(if (primary) "#22C55E" else "#1F2630"))
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(44),
            ).apply { topMargin = dp(8) }
            setOnClickListener { onClick() }
        }

    private fun buildContentView(): ScrollView {
        val cfg = prefs.loadConfig()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(20), dp(16), dp(28))
            setBackgroundColor(Color.parseColor("#0E1117"))
        }

        // Header
        root.addView(TextView(this).apply {
            text = "CowAgent Companion"
            setTextColor(Color.parseColor("#F3F6FA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
        })
        statusText = helperText("Checking permissions and backend sync...")
        root.addView(statusText)

        // 1. Backend Connection Card
        val connCard = cardContainer()
        connCard.addView(sectionTitle("Backend Connection (HTTPS Only)"))
        val urlInput = EditText(this).apply {
            hint = "https://your-cowagent-backend.run.app"
            setText(prefs.backendUrl)
            setTextColor(Color.parseColor("#F3F6FA"))
            setHintTextColor(Color.parseColor("#6B7280"))
            inputType = InputType.TYPE_TEXT_VARIATION_URI
        }
        val tokenInput = EditText(this).apply {
            hint = "Optional bearer/session token (encrypted on device)"
            setText(prefs.authToken)
            setTextColor(Color.parseColor("#F3F6FA"))
            setHintTextColor(Color.parseColor("#6B7280"))
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        connCard.addView(urlInput)
        connCard.addView(tokenInput)
        connCard.addView(makeButton("Save & Sync Now", primary = true) {
            val url = urlInput.text.toString().trim().trimEnd('/')
            if (!url.startsWith("https://")) {
                Toast.makeText(this, "Use an HTTPS URL (cleartext HTTP is disabled).", Toast.LENGTH_LONG).show()
                return@makeButton
            }
            prefs.backendUrl = url
            prefs.authToken = tokenInput.text.toString().trim()
            syncWithBackend()
        })
        root.addView(connCard)

        // 2. Permissions & System Integration Card
        val permCard = cardContainer()
        permCard.addView(sectionTitle("Phone Permissions (Required for Global Float)"))
        permCard.addView(helperText("Grant Display over other apps first. Once you allow it in Settings and return, the global capsule starts automatically over your home screen and other apps."))
        overlayActionBtn = makeButton(
            if (Settings.canDrawOverlays(this)) "Display Over Other Apps · Granted" else "1. Allow Display Over Other Apps",
            primary = !Settings.canDrawOverlays(this),
        ) {
            openOverlayPermissionSettings()
        }
        permCard.addView(overlayActionBtn)
        permCard.addView(makeButton("2. Allow Notifications & Microphone") {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            }
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            }
        })
        permCard.addView(makeButton("3. Allow Unrestricted Battery") {
            openBatteryUnrestrictedSettings()
        })
        permCard.addView(helperText("Vivo / FuntouchOS / OriginOS, Xiaomi, Oppo & Realme tip: open App Info and enable 'Display pop-up windows while running in background' (or Floating window) + 'Autostart' so the capsule stays visible everywhere."))
        permCard.addView(makeButton("Open App Info (Background Pop-up / Autostart)") {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
            runCatching { startActivity(intent) }.onFailure {
                Toast.makeText(this, "Open Settings > Apps > CowAgent Companion > Permissions.", Toast.LENGTH_LONG).show()
            }
        })
        assistantStatusBtn = makeButton(
            "Default digital assistant · ${if (CapsulePrefs.isDefaultDigitalAssistant(this)) "On" else "Off"}",
        ) {
            openAssistantSettings()
        }
        permCard.addView(helperText("Call CowAgent without the capsule: set as default digital assistant to summon with a long press."))
        permCard.addView(assistantStatusBtn)
        permCard.addView(makeButton("Open First-Launch Setup Wizard") {
            startActivity(Intent(this, SetupActivity::class.java))
        })
        root.addView(permCard)

        // 2b. AI Phone Calling Card
        val callCard = cardContainer()
        callCard.addView(sectionTitle("AI Phone Calling"))
        callCard.addView(helperText("Monitor live AI calls placed via Plivo / Twilio / Telnyx / SIP and optionally sync phone contacts for accurate caller disambiguation."))
        callCard.addView(makeButton("Open Live Call Monitor", primary = true) {
            startActivity(Intent(this, LiveCallActivity::class.java))
        })
        callCard.addView(makeButton("Sync Phone Contacts to Backend (Optional)") {
            if (!ContactsHelper.hasPermission(this)) {
                contactsPermissionLauncher.launch(Manifest.permission.READ_CONTACTS)
            } else {
                syncDeviceContacts()
            }
        })
        root.addView(callCard)

        // 3. Floating Capsule Settings (Matches Floating Capsule screen + synced settings)
        val capCard = cardContainer()
        capCard.addView(sectionTitle("Floating capsule"))

        fun updateCfg(transform: (CapsuleConfig) -> CapsuleConfig) {
            val next = transform(prefs.loadConfig())
            prefs.saveConfig(next)
            sendServiceAction(FloatingCapsuleService.ACTION_REFRESH)
            lifecycleScope.launch { client.pushPreferences(next) }
        }

        capCard.addView(makeSwitch("Always (keep CowAgent icon on screen even with no tasks)", cfg.alwaysVisible) { v ->
            updateCfg { it.copy(alwaysVisible = v) }
        })
        capCard.addView(makeSwitch("Enable floating capsule", cfg.enabled) { v ->
            if (v && !Settings.canDrawOverlays(this)) {
                updateCfg { it.copy(enabled = true) }
                Toast.makeText(this, "Allow Display Over Other Apps to float globally.", Toast.LENGTH_LONG).show()
                openOverlayPermissionSettings()
                return@makeSwitch
            }
            updateCfg { it.copy(enabled = v) }
            if (v && Settings.canDrawOverlays(this)) {
                sendServiceAction(FloatingCapsuleService.ACTION_START)
            } else if (!v) {
                sendServiceAction(FloatingCapsuleService.ACTION_STOP)
            }
        })
        capCard.addView(makeSwitch("Auto-hide at screen edge", cfg.autoHideEdge) { v ->
            updateCfg { it.copy(autoHideEdge = v) }
        })
        capCard.addView(makeSwitch("Hide capsule in fullscreen", cfg.hideInFullscreen) { v ->
            updateCfg { it.copy(hideInFullscreen = v) }
        })
        capCard.addView(makeSwitch("Available in Quick Settings", cfg.quickSettingsEnabled) { v ->
            updateCfg { it.copy(quickSettingsEnabled = v) }
        })
        capCard.addView(makeSwitch("Show default assistant hint", cfg.defaultAssistantHint) { v ->
            updateCfg { it.copy(defaultAssistantHint = v) }
        })

        // Look: Idle opacity slider (0.25 .. 1.00)
        capCard.addView(helperText("Look"))
        val opacityLabel = helperText("Idle opacity: ${(cfg.idleOpacity * 100).toInt()}%")
        capCard.addView(opacityLabel)
        capCard.addView(SeekBar(this).apply {
            max = 75
            progress = ((cfg.idleOpacity - 0.25f) * 100).toInt().coerceIn(0, 75)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                    val value = 0.25f + progress / 100f
                    opacityLabel.text = "Idle opacity: ${(value * 100).toInt()}%"
                    if (fromUser) updateCfg { it.copy(idleOpacity = value) }
                }
                override fun onStartTrackingTouch(seekBar: SeekBar?) {}
                override fun onStopTrackingTouch(seekBar: SeekBar?) {}
            })
        })

        // Look: Card size slider (0.75 .. 1.35)
        val sizeLabel = helperText("Card size: ${CapsulePrefs.cardSizeLabel(cfg.cardSize)}")
        capCard.addView(sizeLabel)
        capCard.addView(SeekBar(this).apply {
            max = 60
            progress = ((cfg.cardSize - 0.75f) * 100).toInt().coerceIn(0, 60)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                    val value = 0.75f + progress / 100f
                    sizeLabel.text = "Card size: ${CapsulePrefs.cardSizeLabel(value)}"
                    if (fromUser) updateCfg { it.copy(cardSize = value) }
                }
                override fun onStartTrackingTouch(seekBar: SeekBar?) {}
                override fun onStopTrackingTouch(seekBar: SeekBar?) {}
            })
        })

        // Shortcut checkboxes
        capCard.addView(helperText("Capsule shortcuts (synced with Web Console):"))
        CapsulePrefs.ALLOWED_SHORTCUTS.forEach { key ->
            val cb = CheckBox(this).apply {
                text = CapsulePrefs.shortcutDisplayLabel(key)
                isChecked = key in cfg.shortcuts
                setTextColor(Color.parseColor("#F3F6FA"))
                setOnCheckedChangeListener { _, checked ->
                    updateCfg { current ->
                        val next = current.shortcuts.toMutableList()
                        if (checked && key !in next) next.add(key)
                        if (!checked) next.remove(key)
                        current.copy(shortcuts = next.ifEmpty { listOf("ask") })
                    }
                }
            }
            capCard.addView(cb)
        }

        // Execution speed quick selector
        capCard.addView(helperText("Execution Speed Mode (Fast is default):"))
        val speedRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        listOf("fast" to "Fast", "standard" to "Standard", "human_like" to "Human-like").forEach { (mode, label) ->
            speedRow.addView(Button(this).apply {
                text = label
                isAllCaps = false
                setTextColor(Color.parseColor("#F3F6FA"))
                setBackgroundColor(Color.parseColor(if (cfg.executionSpeed == mode) "#163523" else "#1F2630"))
                layoutParams = LinearLayout.LayoutParams(0, dp(40), 1f).apply { marginEnd = dp(4) }
                setOnClickListener {
                    updateCfg { it.copy(executionSpeed = mode) }
                    Toast.makeText(this@MainActivity, "Speed set to $label", Toast.LENGTH_SHORT).show()
                }
            })
        }
        capCard.addView(speedRow)

        capCard.addView(makeButton("Restore Default Capsule Position") {
            prefs.restoreDefaultPosition()
            sendServiceAction(FloatingCapsuleService.ACTION_RESET_POS)
            lifecycleScope.launch { client.pushPreferences(prefs.loadConfig()) }
            Toast.makeText(this, "Capsule position restored.", Toast.LENGTH_SHORT).show()
        })

        capCard.addView(makeButton("Start Global Floating Capsule", primary = true) {
            if (!Settings.canDrawOverlays(this)) {
                Toast.makeText(this, "Grant Display Over Other Apps permission first.", Toast.LENGTH_LONG).show()
                openOverlayPermissionSettings()
                return@makeButton
            }
            prefs.saveConfig(prefs.loadConfig().copy(enabled = true))
            sendServiceAction(FloatingCapsuleService.ACTION_START)
            Toast.makeText(this, "Global floating capsule started.", Toast.LENGTH_SHORT).show()
        })
        capCard.addView(makeButton("Stop Floating Capsule") {
            prefs.saveConfig(prefs.loadConfig().copy(enabled = false))
            sendServiceAction(FloatingCapsuleService.ACTION_STOP)
            Toast.makeText(this, "Floating capsule stopped.", Toast.LENGTH_SHORT).show()
        })
        root.addView(capCard)

        return ScrollView(this).apply { addView(root) }
    }

    private fun sendServiceAction(action: String) {
        val intent = Intent(this, FloatingCapsuleService::class.java).setAction(action)
        try {
            if (action == FloatingCapsuleService.ACTION_START && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
        } catch (e: Exception) {
            Toast.makeText(this, "Could not start/update capsule service: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    private fun syncWithBackend() {
        statusText.text = "Syncing with CowAgent backend..."
        lifecycleScope.launch {
            client.fetchSyncState()
                .onSuccess { sync ->
                    prefs.mergeRemoteSync(sync.activeModel, sync.executionSpeed, sync.capsuleSettings)
                    val mcpStatus = if (sync.androidMcpConnected) "Android MCP Live" else "MCP Offline"
                    statusText.text = "Synced · Model: ${sync.activeModel} · Speed: ${sync.executionSpeed} · $mcpStatus"
                }
                .onFailure { err ->
                    statusText.text = "Sync failed: ${err.message}"
                }
        }
    }

    private fun syncDeviceContacts() {
        val entries = ContactsHelper.readContacts(this)
        if (entries.isEmpty()) {
            Toast.makeText(this, "No contacts read or permission denied.", Toast.LENGTH_SHORT).show()
            return
        }
        lifecycleScope.launch {
            client.syncContacts(entries)
                .onSuccess { count ->
                    Toast.makeText(this@MainActivity, "Synced $count contacts to CowAgent.", Toast.LENGTH_LONG).show()
                }
                .onFailure { err ->
                    Toast.makeText(this@MainActivity, "Contact sync failed: ${err.message}", Toast.LENGTH_LONG).show()
                }
        }
    }

    private fun refreshStatus() {
        val overlayOk = Settings.canDrawOverlays(this)
        val capsuleActive = FloatingCapsuleService.isRunning
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        val batteryOk = pm.isIgnoringBatteryOptimizations(packageName)
        val micOk = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val contactsOk = ContactsHelper.hasPermission(this)
        val assistantOn = CapsulePrefs.isDefaultDigitalAssistant(this)
        overlayActionBtn?.text = if (overlayOk) "Display Over Other Apps · Granted" else "1. Allow Display Over Other Apps"
        assistantStatusBtn?.text = "Default digital assistant · ${if (assistantOn) "On" else "Off"}"
        statusText.text = "Capsule: ${if (capsuleActive) "Active" else "Stopped"} · Overlay: ${if (overlayOk) "OK" else "Needed"} · Mic: ${if (micOk) "OK" else "Opt"} · Contacts: ${if (contactsOk) "OK" else "Opt"} · Battery: ${if (batteryOk) "Unrestricted" else "Opt"} · Assistant: ${if (assistantOn) "On" else "Off"}"
    }
}
