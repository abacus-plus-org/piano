package org.abacusplus.piano

import java.util.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeSampleRecorderTest {
    @Test fun encodesLittleEndianPcm16() {
        val pcm = shortArrayOf(0, 1, -2, 32767, -32768, 0x1234)
        val b64 = NativeSampleRecorder.encodePcm16(pcm, pcm.size)
        val bytes = Base64.getDecoder().decode(b64)
        val expect = byteArrayOf(0, 0, 1, 0, 0xFE.toByte(), 0xFF.toByte(), 0xFF.toByte(), 0x7F, 0, 0x80.toByte(), 0x34, 0x12)
        assertArrayEquals(expect, bytes)
        assertFalse(b64.contains("\n"))
    }

    @Test fun tooShortUnder40ms() {
        assertTrue(NativeSampleRecorder.tooShort(0, 44100))
        assertTrue(NativeSampleRecorder.tooShort(44100 * 39 / 1000, 44100))
        assertFalse(NativeSampleRecorder.tooShort(44100 * 40 / 1000, 44100))
        assertEquals("Recording too short — hold Record a bit longer.", NativeSampleRecorder.TOO_SHORT)
    }
}
