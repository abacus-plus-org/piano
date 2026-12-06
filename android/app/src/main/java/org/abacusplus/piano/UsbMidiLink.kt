package org.abacusplus.piano

import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.os.SystemClock

/**
 * Reads one keyboard's USB-MIDI bulk or interrupt IN endpoint on a background thread, for keyboards that
 * Android's MidiManager does not list. [onPacket] sees every raw 4-byte packet, [onMessage] each
 * parsed MIDI message. [close] ends the thread, which then releases the interface and the connection.
 * [onEnd] runs (on that thread) only if reading died by itself, e.g. the cable came out.
 */
class UsbMidiLink(
    private val conn: UsbDeviceConnection,
    private val iface: UsbInterface,
    private val ep: UsbEndpoint,
    private val onPacket: (ByteArray, Int) -> Unit,
    private val onMessage: (IntArray) -> Unit,
    private val onEnd: () -> Unit
) {
    @Volatile private var running = true

    fun start() = Thread(::read, "usb-midi").start()

    fun close() { running = false }

    private fun read() {
        val buf = ByteArray(maxOf(ep.maxPacketSize, 64) / 4 * 4)
        var quickFails = 0
        while (running) {
            val t0 = SystemClock.elapsedRealtime()
            // bulkTransfer also works on interrupt endpoints (Android usbfs); times out when the keyboard is quiet
            val n = conn.bulkTransfer(ep, buf, buf.size, TIMEOUT_MS)
            if (n > 0) {
                quickFails = 0
                for (i in 0..n - 4 step 4) onPacket(buf, i)
                UsbMidiPackets.parse(buf, n, onMessage)
            } else if (n < 0 && SystemClock.elapsedRealtime() - t0 < TIMEOUT_MS / 2 && ++quickFails >= 5) break
        }
        val died = running
        running = false
        conn.releaseInterface(iface)
        conn.close()
        if (died) onEnd()
    }

    private companion object { const val TIMEOUT_MS = 200 }
}
