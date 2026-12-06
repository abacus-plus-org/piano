package org.abacusplus.piano

import org.junit.Assert.assertEquals
import org.junit.Test

class UsbMidiPacketsTest {
    private fun parse(vararg b: Int, length: Int = b.size): List<List<Int>> {
        val out = mutableListOf<List<Int>>()
        UsbMidiPackets.parse(ByteArray(b.size) { b[it].toByte() }, length) { out.add(it.toList()) }
        return out
    }

    @Test
    fun parsesNotesPedalProgramRealTimeAndDropsTheRest() {
        assertEquals(
            listOf(
                listOf(0x90, 60, 100),   // note on (cable 0)
                listOf(0x80, 60, 0),     // note off
                listOf(0xB0, 64, 127),   // sustain
                listOf(0xC0, 5),         // program change: 2 bytes
                listOf(0xFE),            // single byte
                listOf(0x91, 62, 80)     // cable 1 still parses
            ),
            parse(
                0x09, 0x90, 60, 100,
                0x08, 0x80, 60, 0,
                0x0B, 0xB0, 64, 127,
                0x0C, 0xC0, 5, 0,
                0x0F, 0xFE, 0, 0,
                0x04, 0xF0, 0x7E, 0x01,  // SysEx start: dropped
                0x05, 0xF7, 0, 0,        // SysEx end: dropped
                0x00, 0, 0, 0,           // padding
                0x19, 0x91, 62, 80
            )
        )
    }

    @Test
    fun ignoresATrailingPartialPacketAndOnlyReadsTheReceivedLength() {
        assertEquals(listOf(listOf(0x90, 60, 100)), parse(0x09, 0x90, 60, 100, 0x09, 0x90, 64, 90, length = 6))
    }

    @Test
    fun logsAPacketAsHex() {
        assertEquals("09 90 3C 64", UsbMidiPackets.hex(byteArrayOf(9, 0x90.toByte(), 0x3C, 0x64), 0))
    }
}
