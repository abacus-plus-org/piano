package org.abacusplus.piano

/**
 * Turns raw USB-MIDI bulk data (4-byte event packets: cable/CIN, then 1-3 MIDI bytes) into
 * whole MIDI messages, one per [emit] call, the same shape [MidiSplitter] produces.
 * Channel messages (CIN 0x8-0xE) and single-byte real-time (CIN 0xF) pass; SysEx and system
 * common, reserved codes and all-zero padding are dropped.
 */
object UsbMidiPackets {
    /** Bytes used by a packet with this code index number, or 0 if it is dropped. */
    private fun size(cin: Int) = when (cin) {
        0x8, 0x9, 0xA, 0xB, 0xE -> 3
        0xC, 0xD -> 2
        0xF -> 1
        else -> 0
    }

    fun parse(buf: ByteArray, length: Int, emit: (IntArray) -> Unit) {
        var i = 0
        while (i + 4 <= length) {
            val n = size(buf[i].toInt() and 0x0F)
            if (n > 0) emit(IntArray(n) { buf[i + 1 + it].toInt() and 0xFF })
            i += 4
        }
    }

    /** One packet as the Help log shows it, e.g. "09 90 3C 64". */
    fun hex(buf: ByteArray, at: Int) = (at until at + 4).joinToString(" ") { "%02X".format(buf[it]) }
}
