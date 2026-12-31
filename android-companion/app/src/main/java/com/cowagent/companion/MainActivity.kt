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
        if (!prefs.setupCompleted && prefs.backendUrl.isEmpty()) {
            startActivity(Intent(this, SetupActivity::class.java))
            finish()
            return
        }
        setContentView(buildContentView())
        refreshStatus()
    }

    override fun onResume() {
        super.onResume()
        refreshStatus()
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
        permCard.addView(sectionTitle("Permissions & System Integration"))
        permCard.addView(helperText("Overlay draws the floating capsule over other apps. Microphone is optional for voice prompts."))
        permCard.addView(makeButton("Grant Display Over Other Apps") {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:$packageName"),
            )
            startActivity(intent)
        })
        permCard.addView(makeButton("Grant Notification & Microphone Permissions") {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            }
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
            }
        })
        permCard.addView(makeButton("Battery Optimization Guidance") {
            val intent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            runCatching { startActivity(intent) }.onFailure {
                Toast.makeText(this, "Open Android Settings > Apps > CowAgent Companion > Battery > Unrestricted.", Toast.LENGTH_LONG).show()
            }
        })
        permCard.addView(helperText("Xiaomi / MIUI / HyperOS / Oppo / Vivo / Realme tip: also enable 'Display pop-up windows while running in background' and 'Autostart' inside App Info so the capsule stays visible over other apps."))
        permCard.addView(makeButton("Open App Info (OEM Popup / Autostart)") {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
            runCatching { startActivity(intent) }.onFailure {
                Toast.makeText(this, "Open Settings > Apps > CowAgent Companion > Permissions.", Toast.LENGTH_LONG).show()
            }
        })
        permCard.addView(makeButton("Open Default Digital Assistant Settings") {
            val intent = Intent(Settings.ACTION_VOICE_INPUT_SETTINGS)
            runCatching { startActivity(intent) }.onFailure {
                Toast.makeText(this, "Open Android Settings > Apps > Default apps > Digital assistant app.", Toast.LENGTH_LONG).show()
            }
        })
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

        // 3. Floating Capsule Settings (All 11 synced settings)
        val capCard = cardContainer()
        capCard.addView(sectionTitle("Floating Capsule Settings"))

        fun updateCfg(transform: (CapsuleConfig) -> CapsuleConfig) {
            val next = transform(prefs.loadConfig())
            prefs.saveConfig(next)
            sendServiceAction(FloatingCapsuleService.ACTION_REFRESH)
            lifecycleScope.launch { client.pushPreferences(next) }
        }

        capCard.addView(makeSwitch("Enable floating capsule", cfg.enabled) { v ->
            updateCfg { it.copy(enabled = v) }
            if (v && Settings.canDrawOverlays(this)) {
                sendServiceAction(FloatingCapsuleService.ACTION_START)
            } else if (!v) {
                sendServiceAction(FloatingCapsuleService.ACTION_STOP)
            }
        })
        capCard.addView(makeSwitch("Always visible (auto-restore on boot)", cfg.alwaysVisible) { v ->
            updateCfg { it.copy(alwaysVisible = v) }
        })
        capCard.addView(makeSwitch("Auto-hide at screen edge", cfg.autoHideEdge) { v ->
            updateCfg { it.copy(autoHideEdge = v) }
        })
        capCard.addView(makeSwitch("Hide in fullscreen apps", cfg.hideInFullscreen) { v ->
            updateCfg { it.copy(hideInFullscreen = v) }
        })
        capCard.addView(makeSwitch("Enable Quick Settings tile", cfg.quickSettingsEnabled) { v ->
            updateCfg { it.copy(quickSettingsEnabled = v) }
        })
        capCard.addView(makeSwitch("Show default assistant hint", cfg.defaultAssistantHint) { v ->
            updateCfg { it.copy(defaultAssistantHint = v) }
        })

        // Idle opacity slider (0.25 .. 1.00)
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

        // Card size slider (0.75 .. 1.35)
        val sizeLabel = helperText("Card size: ${(cfg.cardSize * 100).toInt()}%")
        capCard.addView(sizeLabel)
        capCard.addView(SeekBar(this).apply {
            max = 60
            progress = ((cfg.cardSize - 0.75f) * 100).toInt().coerceIn(0, 60)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                    val value = 0.75f + progress / 100f
                    sizeLabel.text = "Card size: ${(value * 100).toInt()}%"
                    if (fromUser) updateCfg { it.copy(cardSize = value) }
                }
                override fun onStartTrackingTouch(seekBar: SeekBar?) {}
                override fun onStopTrackingTouch(seekBar: SeekBar?) {}
            })
        })

        // Shortcut checkboxes
        capCard.addView(helperText("Capsule Shortcuts (synced with Web Dashboard):"))
        CapsulePrefs.ALLOWED_SHORTCUTS.forEach { key ->
            val cb = CheckBox(this).apply {
                text = key.replaceFirstChar { it.uppercase() }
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

        capCard.addView(makeButton("Start Floating Capsule", primary = true) {
            if (!Settings.canDrawOverlays(this)) {
                Toast.makeText(this, "Grant Display Over Other Apps permission first.", Toast.LENGTH_LONG).show()
                return@makeButton
            }
            prefs.saveConfig(prefs.loadConfig().copy(enabled = true))
            sendServiceAction(FloatingCapsuleService.ACTION_START)
            Toast.makeText(this, "Floating capsule started.", Toast.LENGTH_SHORT).show()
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
        statusText.text = "Capsule: ${if (capsuleActive) "Active" else "Stopped"} · Overlay: ${if (overlayOk) "OK" else "Needed"} · Mic: ${if (micOk) "OK" else "Opt"} · Contacts: ${if (contactsOk) "OK" else "Opt"} · Battery: ${if (batteryOk) "Unrestricted" else "Opt"}"
    }
}
