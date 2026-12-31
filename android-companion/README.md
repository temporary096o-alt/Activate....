# CowAgent Native Android Floating Capsule Companion

Complete Android Studio / Gradle Kotlin project providing an always-available **floating assistant capsule** connected to your live CowAgent backend over HTTPS.

> **Build Notice:** The AI Studio container does **not** include JDK 17, Gradle, or the Android SDK (`ANDROID_HOME` unset), so **no APK was compiled in the container** and `gradle/wrapper/gradle-wrapper.jar` is **not** bundled here (binary JAR cannot be generated without Java/Gradle). Open this folder in **Android Studio (Ladybug+)** or run `gradle wrapper --gradle-version 8.7 && ./gradlew assembleDebug` on a machine with JDK 17 + Android SDK 35.

## Compatibility Matrix
- **JDK:** 17
- **Android Gradle Plugin (AGP):** `8.5.2`
- **Gradle:** `8.7` (`gradle/wrapper/gradle-wrapper.properties`)
- **Kotlin:** `1.9.24`
- **compileSdk / targetSdk:** `35`
- **minSdk:** `26` (Android 8.0+)
- **Security:** `usesCleartextTraffic="false"` (HTTPS only), `allowBackup="false"`, `EncryptedSharedPreferences` with Android Keystore recovery.

## Source Files Included
- `SetupActivity.kt` — **First-launch setup wizard** for HTTPS backend URL, optional bearer token, live `/api/sync/state` verification, clear permission instructions, and one-tap permission launchers.
- `MainActivity.kt` — Full settings dashboard covering all 11 capsule settings, permissions, battery optimization guidance, default digital assistant shortcut, and button to reopen Setup Wizard.
- `FloatingCapsuleService.kt` — `SYSTEM_ALERT_WINDOW` foreground service (`specialUse`) with draggable left/right edge-snapping capsule, idle opacity, card size scaling, auto-hide at edge, and expanded assistant panel (Ask CowAgent, `SpeechRecognizer` voice input, synced model selector, `Fast` / `Standard` / `Human-like` speed selector, live MCP & device status, active tasks Pause/Resume/Stop, Reconnect MCP).
- `CapsulePrefs.kt` — Encrypted storage for backend URL + token with Keystore recovery, plus persistence for all 11 synced settings.
- `CowAgentClient.kt` — HTTPS OkHttp client wired to `/api/sync/state` (including `active_calls`), `/api/sync/preferences`, `/message` (`stream: false`), `/api/tasks/{id}/pause|resume|cancel`, `/api/mcp/reconnect`, `/api/calling/calls/{id}/*`, and `/api/calling/contacts/sync`.
- `LiveCallActivity.kt` — Full-screen native live AI phone call monitor & control screen (status, timer, objective, latest transcript, mute/unmute, interrupt AI, live steering instruction, DTMF sender, and end call).
- `ContactsHelper.kt` — Optional `READ_CONTACTS` helper for explicit user-initiated contact syncing to the CowAgent Calling backend.
- `CapsuleQuickTileService.kt` — Quick Settings pull-down tile toggling the floating capsule.
- `CowAgentVoiceInteractionService.kt` — Optional default digital assistant entry point.
- `BootReceiver.kt` — Auto-restores the floating capsule after boot when `enabled` and `always_visible` are on and overlay permission is granted.

## Build the APK (Local Machine / Android Studio)
### Option A — Android Studio (Recommended)
1. Extract `cowagent-android-companion.zip`.
2. Open the `android-companion/` folder in **Android Studio (Ladybug or newer)**.
3. Ensure Gradle JDK is set to **JDK 17** (**Settings > Build, Execution, Deployment > Build Tools > Gradle**).
4. Let Gradle sync (downloads AGP 8.5.2, Gradle 8.7, and dependencies).
5. Select **Build > Build Bundle(s) / APK(s) > Build APK(s)**.
6. Output APK: `app/build/outputs/apk/debug/app-debug.apk`.

### Option B — Command Line (JDK 17 + Android SDK 35 + Gradle 8.7)
```bash
cd android-companion
chmod +x gradlew
gradle wrapper --gradle-version 8.7
./gradlew assembleDebug
```
Install on a connected phone via USB debugging:
```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## Required Permissions & Clear Instructions
1. **Display over other apps (`SYSTEM_ALERT_WINDOW`)** — *Required* for the floating capsule overlay over other apps.
2. **Notifications (`POST_NOTIFICATIONS`, Android 13+)** — *Required* for the persistent low-priority foreground service notification.
3. **Microphone (`RECORD_AUDIO`)** — *Optional* for voice prompts inside the expanded capsule panel.
4. **Contacts (`READ_CONTACTS`)** — *Optional*, only requested when tapping **Sync Phone Contacts to Backend** for recipient disambiguation.
5. **Ignore battery optimizations** — *Recommended* so Android/OEM ROMs do not kill the floating service in the background.
6. **Default digital assistant app** — *Optional*, configured via Android Settings > Apps > Default apps > Digital assistant app.

## Backend & Android MCP Connection
- In **CowAgent Companion** first-launch setup, enter your deployed HTTPS backend URL:
  - Example: `https://your-cowagent-backend.run.app`
- Optional bearer token is encrypted via Android Keystore (`EncryptedSharedPreferences`).
- **Central Automation Engine:** Your existing **Android Remote Control MCP** server remains the sole Android automation engine. Configure its live URL and bearer token inside **CowAgent Web Console > Capabilities > MCP > Configure Android MCP** (encrypted server-side with AES-256-GCM).

## Physical Hardware Testing Checklist
- [ ] APK installs cleanly on Android 8.0–15 device
- [ ] First-launch `SetupActivity` opens, rejects `http://`, connects to `https://` backend, and shows live model + speed + MCP status
- [ ] Overlay permission granted; floating capsule renders, drags smoothly, snaps left/right, and auto-hides at edge
- [ ] Idle opacity and card size sliders update capsule immediately and sync with Web Console (`Tasks > Board > Capsule`)
- [ ] Expanded panel sends a real prompt to `/message` (`stream: false`) and displays the real Gemini reply
- [ ] Voice button captures speech via `SpeechRecognizer` (after granting Microphone permission)
- [ ] Speed selector (`Fast` / `Standard` / `Human-like`) updates backend and persists across Web Console refresh
- [ ] Active task Pause / Resume / Stop buttons control a live background task
- [ ] Quick Settings tile toggles the floating capsule on/off
- [ ] Reboot restores the capsule only when `enabled` and `always_visible` are enabled
- [ ] During an active real call, the floating capsule displays live duration badge and expanded Mute / Interrupt / Expand / End controls
- [ ] `LiveCallActivity` sends live steering instructions, DTMF tones, and ends an active call cleanly
- [ ] Optional Contacts sync reads device contacts only after explicit `READ_CONTACTS` grant and posts to `/api/calling/contacts/sync`
