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
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

/**
 * First-launch onboarding screen guiding the user through:
 * 1) HTTPS CowAgent backend URL + optional bearer token (stored in EncryptedSharedPreferences)
 * 2) Clear Android permission instructions & one-tap launchers
 * 3) Live sync verification with /api/sync/state
 */
class SetupActivity : AppCompatActivity() {
    private lateinit var prefs: CapsulePrefs
    private lateinit var client: CowAgentClient
    private lateinit var urlInput: EditText
    private lateinit var tokenInput: EditText
    private lateinit var permSummary: TextView
    private lateinit var syncStatus: TextView

    private val notifLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { refreshPermissionSummary() }

    private val micLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { refreshPermissionSummary() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = CapsulePrefs(this)
        client = CowAgentClient(prefs)
        setContentView(buildSetupView())
        refreshPermissionSummary()
    }

    override fun onResume() {
        super.onResume()
        if (prefs.pendingEnableAfterOverlay && Settings.canDrawOverlays(this)) {
            prefs.pendingEnableAfterOverlay = false
            val next = prefs.loadConfig().copy(enabled = true, alwaysVisible = true)
            prefs.saveConfig(next)
            val svc = Intent(this, FloatingCapsuleService::class.java)
                .setAction(FloatingCapsuleService.ACTION_START)
            runCatching {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(svc)
                } else {
                    startService(svc)
                }
            }
            lifecycleScope.launch { client.pushPreferences(next) }
            Toast.makeText(this, "Overlay granted — floating capsule is now active globally.", Toast.LENGTH_LONG).show()
        }
        refreshPermissionSummary()
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun stepCard(): LinearLayout = LinearLayout(this).apply {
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

    private fun heading(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(Color.parseColor("#F3F6FA"))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
        setPadding(0, 0, 0, dp(6))
    }

    private fun bodyText(text: String): TextView = TextView(this).apply {
        this.text = text
        setTextColor(Color.parseColor("#9AA6B5"))
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
        setPadding(0, 0, 0, dp(8))
    }

    private fun actionButton(label: String, primary: Boolean = false, onClick: () -> Unit): Button =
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

    private fun buildSetupView(): ScrollView {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(18), dp(24), dp(18), dp(32))
            setBackgroundColor(Color.parseColor("#0E1117"))
        }

        root.addView(TextView(this).apply {
            text = "Welcome to CowAgent"
            setTextColor(Color.parseColor("#F3F6FA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 24f)
        })
        root.addView(bodyText("Complete these 3 quick steps to connect your floating capsule companion to your CowAgent backend and Android Remote Control MCP."))

        // Step 1: Backend Connection
        val step1 = stepCard()
        step1.addView(heading("Step 1 — Connect Your CowAgent Backend"))
        step1.addView(bodyText("Paste your deployed HTTPS CowAgent URL (from AI Studio / Cloud Run). Cleartext HTTP is disabled for security. If auth is enabled on your console, paste your bearer token below — it is encrypted with Android Keystore."))
        urlInput = EditText(this).apply {
            hint = "https://your-cowagent-backend.run.app"
            setText(prefs.backendUrl)
            setTextColor(Color.parseColor("#F3F6FA"))
            setHintTextColor(Color.parseColor("#6B7280"))
            inputType = InputType.TYPE_TEXT_VARIATION_URI
        }
        tokenInput = EditText(this).apply {
            hint = "Optional bearer/session token"
            setText(prefs.authToken)
            setTextColor(Color.parseColor("#F3F6FA"))
            setHintTextColor(Color.parseColor("#6B7280"))
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        syncStatus = bodyText("Not verified yet.")
        step1.addView(urlInput)
        step1.addView(tokenInput)
        step1.addView(actionButton("Test & Verify Backend Sync") { verifyBackend() })
        step1.addView(syncStatus)
        root.addView(step1)

        // Step 2: Permissions & Clear Instructions
        val step2 = stepCard()
        step2.addView(heading("Step 2 — Grant Required Permissions"))
        step2.addView(bodyText(
            "• Display over other apps (Required): Lets the CowAgent capsule float above other apps.\n" +
            "• OEM popup / Autostart (Xiaomi, Oppo, Vivo, Realme): Open App Info and allow 'Display pop-up windows while running in background' + 'Autostart'.\n" +
            "• Notifications (Android 13+): Shows the lightweight foreground-service indicator.\n" +
            "• Microphone (Optional): Lets you dictate prompts by voice inside the expanded capsule.\n" +
            "• Contacts (Optional): Sync contacts to CowAgent Calling for exact recipient disambiguation.\n" +
            "• Battery unrestricted (Recommended): Prevents Android from killing the floating capsule in the background.",
        ))
        permSummary = bodyText("Checking current permission status...")
        step2.addView(permSummary)
        step2.addView(actionButton("1. Allow Display Over Other Apps") {
            prefs.pendingEnableAfterOverlay = true
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:$packageName"),
            )
            runCatching { startActivity(intent) }.onFailure {
                Toast.makeText(this, "Open Settings > Apps > CowAgent Companion > Display over other apps.", Toast.LENGTH_LONG).show()
            }
        })
        step2.addView(actionButton("2. Allow Notifications") {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                notifLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                Toast.makeText(this, "Notifications are granted automatically on Android 12 and older.", Toast.LENGTH_SHORT).show()
            }
        })
        step2.addView(actionButton("3. Allow Microphone (Optional Voice)") {
            micLauncher.launch(Manifest.permission.RECORD_AUDIO)
        })
        step2.addView(actionButton("4. Set Battery to Unrestricted") {
            val directIntent = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:$packageName"),
            )
            val fallbackIntent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            runCatching { startActivity(directIntent) }
                .recoverCatching { startActivity(fallbackIntent) }
                .onFailure {
                    Toast.makeText(this, "Open Settings > Apps > CowAgent Companion > Battery > Unrestricted.", Toast.LENGTH_LONG).show()
                }
        })
        root.addView(step2)

        // Step 3: Finish & Launch Capsule
        val step3 = stepCard()
        step3.addView(heading("Step 3 — Launch CowAgent Companion"))
        step3.addView(bodyText("After setup, your Android Remote Control MCP remains the central automation engine configured in CowAgent Console > Capabilities > MCP. You can reopen this setup wizard anytime from Settings."))
        step3.addView(actionButton("Finish Setup & Open Dashboard", primary = true) {
            val url = urlInput.text.toString().trim().trimEnd('/')
            if (url.isNotEmpty() && !url.startsWith("https://")) {
                Toast.makeText(this, "Backend URL must start with https://", Toast.LENGTH_LONG).show()
                return@actionButton
            }
            if (url.isNotEmpty()) {
                prefs.backendUrl = url
                prefs.authToken = tokenInput.text.toString().trim()
            }
            prefs.setupCompleted = true
            if (Settings.canDrawOverlays(this) && prefs.loadConfig().enabled) {
                val svc = Intent(this, FloatingCapsuleService::class.java)
                    .setAction(FloatingCapsuleService.ACTION_START)
                runCatching {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        startForegroundService(svc)
                    } else {
                        startService(svc)
                    }
                }.onFailure {
                    Toast.makeText(this, "Open Main screen to start the floating capsule: ${it.message}", Toast.LENGTH_LONG).show()
                }
            }
            startActivity(Intent(this, MainActivity::class.java))
            finish()
        })
        root.addView(step3)

        return ScrollView(this).apply { addView(root) }
    }

    private fun verifyBackend() {
        val url = urlInput.text.toString().trim().trimEnd('/')
        if (!url.startsWith("https://")) {
            syncStatus.text = "Please enter a valid https:// backend URL."
            syncStatus.setTextColor(Color.parseColor("#EF4444"))
            return
        }
        prefs.backendUrl = url
        prefs.authToken = tokenInput.text.toString().trim()
        syncStatus.text = "Connecting to $url/api/sync/state ..."
        syncStatus.setTextColor(Color.parseColor("#9AA6B5"))

        lifecycleScope.launch {
            client.fetchSyncState()
                .onSuccess { sync ->
                    prefs.mergeRemoteSync(sync.activeModel, sync.executionSpeed, sync.capsuleSettings)
                    val mcpNote = if (sync.androidMcpConnected) "Android MCP Live (${sync.mcpTotalTools} tools)" else "Android MCP Offline (configure in Console > Capabilities > MCP)"
                    syncStatus.text = "Connected! Active model: ${sync.activeModel} · Speed: ${sync.executionSpeed} · $mcpNote"
                    syncStatus.setTextColor(Color.parseColor("#22C55E"))
                }
                .onFailure { err ->
                    syncStatus.text = "Connection failed: ${err.message}"
                    syncStatus.setTextColor(Color.parseColor("#EF4444"))
                }
        }
    }

    private fun refreshPermissionSummary() {
        val overlayOk = Settings.canDrawOverlays(this)
        val notifOk = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
        val micOk = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        val batteryOk = pm.isIgnoringBatteryOptimizations(packageName)

        permSummary.text =
            "Overlay: ${if (overlayOk) "Granted" else "Needed"}  ·  " +
            "Notifications: ${if (notifOk) "Granted" else "Needed"}  ·  " +
            "Mic: ${if (micOk) "Granted" else "Optional"}  ·  " +
            "Battery: ${if (batteryOk) "Unrestricted" else "Optimized"}"
    }
}
