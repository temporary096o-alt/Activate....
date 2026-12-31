package com.cowagent.companion

import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

/**
 * Full-screen native live AI phone call monitor & control surface.
 * Controls real backend telephony calls via CowAgentClient REST endpoints.
 */
class LiveCallActivity : AppCompatActivity() {
    private lateinit var prefs: CapsulePrefs
    private lateinit var client: CowAgentClient
    private val handler = Handler(Looper.getMainLooper())

    private lateinit var headerTitle: TextView
    private lateinit var statusLine: TextView
    private lateinit var objectiveLine: TextView
    private lateinit var transcriptLine: TextView
    private lateinit var steerInput: EditText
    private lateinit var dtmfInput: EditText
    private lateinit var muteBtn: Button

    private var activeCall: ActiveCallSummary? = null

    private val pollRunnable = object : Runnable {
        override fun run() {
            refreshCallState()
            handler.postDelayed(this, 2500L)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = CapsulePrefs(this)
        client = CowAgentClient(prefs)
        setContentView(buildUi())
        refreshCallState()
    }

    override fun onResume() {
        super.onResume()
        handler.post(pollRunnable)
    }

    override fun onPause() {
        handler.removeCallbacks(pollRunnable)
        super.onPause()
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun card(): LinearLayout = LinearLayout(this).apply {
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

    private fun btn(label: String, bgHex: String, textHex: String = "#F3F6FA", onClick: () -> Unit): Button =
        Button(this).apply {
            text = label
            isAllCaps = false
            setTextColor(Color.parseColor(textHex))
            background = GradientDrawable().apply {
                cornerRadius = dp(10).toFloat()
                setColor(Color.parseColor(bgHex))
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(44),
            ).apply { topMargin = dp(8) }
            setOnClickListener { onClick() }
        }

    private fun buildUi(): ScrollView {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(22), dp(16), dp(28))
            setBackgroundColor(Color.parseColor("#0E1117"))
        }

        headerTitle = TextView(this).apply {
            text = "Live AI Call Monitor"
            setTextColor(Color.parseColor("#F3F6FA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
        }
        statusLine = TextView(this).apply {
            text = "Checking active calls..."
            setTextColor(Color.parseColor("#22C55E"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setPadding(0, dp(4), 0, dp(14))
        }
        root.addView(headerTitle)
        root.addView(statusLine)

        val infoCard = card()
        objectiveLine = TextView(this).apply {
            text = "No active telephone call right now. Prepare and authorize a call in CowAgent Console > Calling."
            setTextColor(Color.parseColor("#CBD5E1"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        }
        transcriptLine = TextView(this).apply {
            text = ""
            setTextColor(Color.parseColor("#9AA6B5"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setPadding(0, dp(10), 0, 0)
        }
        infoCard.addView(objectiveLine)
        infoCard.addView(transcriptLine)
        root.addView(infoCard)

        val ctrlCard = card()
        val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        muteBtn = Button(this).apply {
            text = "Mute"
            isAllCaps = false
            setTextColor(Color.parseColor("#F3F6FA"))
            background = GradientDrawable().apply {
                cornerRadius = dp(10).toFloat()
                setColor(Color.parseColor("#1F2630"))
            }
            layoutParams = LinearLayout.LayoutParams(0, dp(44), 1f).apply { marginEnd = dp(6) }
            setOnClickListener {
                val call = activeCall ?: return@setOnClickListener
                val nextAction = if (call.muted) "unmute" else "mute"
                lifecycleScope.launch {
                    client.controlCall(call.id, nextAction)
                    refreshCallState()
                }
            }
        }
        val interruptBtn = Button(this).apply {
            text = "Interrupt AI"
            isAllCaps = false
            setTextColor(Color.parseColor("#F3F6FA"))
            background = GradientDrawable().apply {
                cornerRadius = dp(10).toFloat()
                setColor(Color.parseColor("#334155"))
            }
            layoutParams = LinearLayout.LayoutParams(0, dp(44), 1f)
            setOnClickListener {
                val call = activeCall ?: return@setOnClickListener
                lifecycleScope.launch {
                    client.interruptCall(call.id)
                    Toast.makeText(this@LiveCallActivity, "Interrupt sent", Toast.LENGTH_SHORT).show()
                }
            }
        }
        row.addView(muteBtn)
        row.addView(interruptBtn)
        ctrlCard.addView(row)

        steerInput = EditText(this).apply {
            hint = "Send live instruction to AI mid-call..."
            setTextColor(Color.parseColor("#F3F6FA"))
            setHintTextColor(Color.parseColor("#6B7280"))
        }
        ctrlCard.addView(steerInput)
        ctrlCard.addView(btn("Send Steering Instruction", "#22C55E", "#0E1117") {
            val call = activeCall ?: return@btn
            val text = steerInput.text.toString().trim()
            if (text.isEmpty()) return@btn
            lifecycleScope.launch {
                client.instructCall(call.id, text)
                    .onSuccess {
                        steerInput.setText("")
                        Toast.makeText(this@LiveCallActivity, "Instruction sent", Toast.LENGTH_SHORT).show()
                        refreshCallState()
                    }
                    .onFailure {
                        Toast.makeText(this@LiveCallActivity, "Failed: ${it.message}", Toast.LENGTH_SHORT).show()
                    }
            }
        })

        dtmfInput = EditText(this).apply {
            hint = "DTMF tones (e.g. 1 or 2#)"
            setTextColor(Color.parseColor("#F3F6FA"))
            setHintTextColor(Color.parseColor("#6B7280"))
        }
        ctrlCard.addView(dtmfInput)
        ctrlCard.addView(btn("Send DTMF", "#1F2630") {
            val call = activeCall ?: return@btn
            val digits = dtmfInput.text.toString().trim()
            if (digits.isEmpty()) return@btn
            lifecycleScope.launch {
                client.sendDtmf(call.id, digits)
                    .onSuccess {
                        dtmfInput.setText("")
                        Toast.makeText(this@LiveCallActivity, "DTMF sent: $digits", Toast.LENGTH_SHORT).show()
                    }
                    .onFailure {
                        Toast.makeText(this@LiveCallActivity, "DTMF error: ${it.message}", Toast.LENGTH_SHORT).show()
                    }
            }
        })

        ctrlCard.addView(btn("End Real Call", "#DC2626") {
            val call = activeCall ?: return@btn
            lifecycleScope.launch {
                client.endCall(call.id)
                Toast.makeText(this@LiveCallActivity, "Call ended", Toast.LENGTH_SHORT).show()
                refreshCallState()
            }
        })
        root.addView(ctrlCard)
        root.addView(btn("Close Monitor", "#1F2630") { finish() })

        return ScrollView(this).apply { addView(root) }
    }

    private fun refreshCallState() {
        val preferredId = intent.getStringExtra(EXTRA_CALL_ID)
        lifecycleScope.launch {
            client.fetchSyncState().onSuccess { sync ->
                val found = sync.activeCalls.firstOrNull { it.id == preferredId }
                    ?: sync.activeCalls.firstOrNull()
                activeCall = found
                if (found == null) {
                    headerTitle.text = "Live AI Call Monitor"
                    statusLine.text = if (sync.callingProviderConfigured) {
                        "No active call · Provider ready"
                    } else {
                        "No active call · Configure carrier in Console > Calling"
                    }
                    statusLine.setTextColor(Color.parseColor("#9AA6B5"))
                    objectiveLine.text = "No active telephone call right now."
                    transcriptLine.text = ""
                    muteBtn.text = "Mute"
                } else {
                    val mins = found.durationSec / 60
                    val secs = found.durationSec % 60
                    val timer = "%02d:%02d".format(mins, secs)
                    headerTitle.text = found.recipientName
                    statusLine.text = "${found.status.uppercase()} · ${found.recipientPhone} · $timer · ${found.provider.uppercase()}"
                    statusLine.setTextColor(Color.parseColor("#22C55E"))
                    objectiveLine.text = "Objective: ${found.objective}"
                    transcriptLine.text = found.lastTranscriptText.takeIf { it.isNotBlank() }?.let {
                        "Latest (${found.lastTranscriptSpeaker}): $it"
                    } ?: "Waiting for live audio transcript..."
                    muteBtn.text = if (found.muted) "Unmute" else "Mute"
                }
            }.onFailure { err ->
                statusLine.text = "Sync error: ${err.message}"
                statusLine.setTextColor(Color.parseColor("#EF4444"))
            }
        }
    }

    companion object {
        const val EXTRA_CALL_ID = "extra_call_id"
    }
}
