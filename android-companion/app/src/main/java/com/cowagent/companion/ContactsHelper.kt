package com.cowagent.companion

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.ContactsContract
import androidx.core.content.ContextCompat

data class DeviceContactEntry(
    val name: String,
    val phone: String,
)

/**
 * Optional READ_CONTACTS helper for syncing contacts to CowAgent Calling backend
 * and disambiguating recipients. Never requests permission automatically.
 */
object ContactsHelper {
    fun hasPermission(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_CONTACTS) ==
            PackageManager.PERMISSION_GRANTED

    fun readContacts(context: Context, maxItems: Int = 250): List<DeviceContactEntry> {
        if (!hasPermission(context)) return emptyList()
        val seen = mutableSetOf<String>()
        val results = mutableListOf<DeviceContactEntry>()
        val projection = arrayOf(
            ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
            ContactsContract.CommonDataKinds.Phone.NUMBER,
        )
        context.contentResolver.query(
            ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
            projection,
            null,
            null,
            "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} ASC",
        )?.use { cursor ->
            val nameIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME)
            val phoneIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER)
            while (cursor.moveToNext() && results.size < maxItems) {
                val name = if (nameIdx >= 0) cursor.getString(nameIdx)?.trim().orEmpty() else ""
                val rawPhone = if (phoneIdx >= 0) cursor.getString(phoneIdx)?.trim().orEmpty() else ""
                val cleaned = rawPhone.replace(Regex("[^+0-9]"), "")
                if (name.isEmpty() || cleaned.length < 7) continue
                val key = "$name|$cleaned"
                if (seen.add(key)) {
                    results.add(DeviceContactEntry(name = name, phone = cleaned))
                }
            }
        }
        return results
    }
}
