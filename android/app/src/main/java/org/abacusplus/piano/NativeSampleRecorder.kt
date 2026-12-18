package org.abacusplus.piano

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import java.util.Base64

/**
 * Records the microphone as mono PCM 16-bit for the Sound screen's Sample voice.
 * Used only in the Android app, where WebView getUserMedia can fail even with RECORD_AUDIO granted.
 */
class NativeSampleRecorder(private val context: Context) {
    companion object {
        val RATES = intArrayOf(44100, 48000, 16000)
        const val MAX_SECONDS = 5
        const val MIN_MS = 40
        const val TOO_SHORT = "Recording too short — hold Record a bit longer."

        /** Little-endian bytes of [count] samples, Base64 without line wraps. */
        fun encodePcm16(pcm: ShortArray, count: Int): String {
            val bytes = ByteArray(count * 2)
            for (i in 0 until count) {
                val s = pcm[i].toInt()
                bytes[i * 2] = (s and 0xFF).toByte()
                bytes[i * 2 + 1] = ((s shr 8) and 0xFF).toByte()
            }
            return Base64.getEncoder().encodeToString(bytes)
        }

        fun tooShort(count: Int, sampleRate: Int): Boolean =
            count <= 0 || sampleRate <= 0 || count * 1000L < sampleRate.toLong() * MIN_MS
    }

    private val lock = Any()
    private var record: AudioRecord? = null
    private var thread: Thread? = null
    @Volatile private var active = false
    private var buffer = ShortArray(0)
    private var filled = 0
    private var rate = 0
    private var done: ((Int, ShortArray) -> Unit)? = null
    private var error: ((String) -> Unit)? = null

    val recording: Boolean get() = active

    @SuppressLint("MissingPermission") // checked just above
    fun start(onDone: (Int, ShortArray) -> Unit, onError: (String) -> Unit): Boolean {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            onError("Microphone permission denied.")
            return false
        }
        synchronized(lock) {
            if (active || record != null) {
                onError("Already recording.")
                return false
            }
            var rec: AudioRecord? = null
            var chosen = 0
            for (r in RATES) {
                val min = AudioRecord.getMinBufferSize(r, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
                if (min <= 0) continue
                val candidate = try {
                    AudioRecord(MediaRecorder.AudioSource.MIC, r, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min * 2, r / 5 * 2))
                } catch (e: Exception) { null } ?: continue
                if (candidate.state == AudioRecord.STATE_INITIALIZED) { rec = candidate; chosen = r; break }
                candidate.release()
            }
            if (rec == null) {
                onError("Could not open the microphone.")
                return false
            }
            try {
                rec.startRecording()
            } catch (e: Exception) {
                rec.release()
                onError("Could not start recording.")
                return false
            }
            if (rec.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                rec.release()
                onError("Could not start recording.")
                return false
            }
            record = rec
            rate = chosen
            buffer = ShortArray(chosen * MAX_SECONDS)
            filled = 0
            done = onDone
            error = onError
            active = true
            thread = Thread({ capture(rec) }, "aplus-sample-rec").also { it.start() }
        }
        return true
    }

    private fun capture(rec: AudioRecord) {
        val chunk = ShortArray(1024)
        var capped = false
        while (active) {
            val n = try { rec.read(chunk, 0, chunk.size) } catch (e: Exception) { -1 }
            if (n < 0) break
            synchronized(lock) {
                if (!active) return@synchronized
                val room = buffer.size - filled
                val copy = minOf(n, room)
                if (copy > 0) {
                    System.arraycopy(chunk, 0, buffer, filled, copy)
                    filled += copy
                }
                if (filled >= buffer.size) { capped = true; active = false }
            }
        }
        if (capped) finish(deliver = true)
    }

    /** Stops and delivers what was captured. */
    fun stop() {
        if (!active && record == null) return
        active = false
        finish(deliver = true)
    }

    /** Stops and discards, releasing the microphone (app paused or closed). */
    fun cancel() {
        active = false
        finish(deliver = false)
    }

    private fun finish(deliver: Boolean) {
        val t: Thread?
        val rec: AudioRecord?
        synchronized(lock) {
            rec = record
            t = thread
        }
        if (rec == null) return
        try { rec.stop() } catch (e: Exception) {}
        if (t != null && t !== Thread.currentThread()) {
            try { t.join(1000) } catch (e: InterruptedException) {}
        }
        var onDone: ((Int, ShortArray) -> Unit)? = null
        var onError: ((String) -> Unit)? = null
        var pcm: ShortArray? = null
        var sr = 0
        var short = false
        synchronized(lock) {
            if (record !== rec) return
            try { rec.release() } catch (e: Exception) {}
            record = null
            thread = null
            if (deliver) {
                onDone = done
                onError = error
                sr = rate
                if (tooShort(filled, rate)) short = true else pcm = buffer.copyOf(filled)
            }
            done = null
            error = null
            buffer = ShortArray(0)
            filled = 0
        }
        if (short) onError?.invoke(TOO_SHORT) else pcm?.let { onDone?.invoke(sr, it) }
    }
}
