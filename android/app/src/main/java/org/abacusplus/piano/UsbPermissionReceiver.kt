package org.abacusplus.piano

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Manifest-registered so the USB permission PendingIntent can be an explicit, mutable broadcast. */
class UsbPermissionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        MainActivity.onPermissionBroadcast(intent)
    }
}
