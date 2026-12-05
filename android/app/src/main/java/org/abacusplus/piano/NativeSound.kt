package org.abacusplus.piano

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * Phase 1 native sound: Soft Piano notes and the Rock beat, rendered by [Synth] into a low-latency
 * AudioTrack on its own thread. Callers (bridge, MIDI thread) only enqueue commands; the audio thread
 * drains the queue at the start of each burst, so beat steps stay sample-accurate inside [Synth].
 */
object NativeSound {
    private const val TAG = "AplusSound"

    private val queue = ConcurrentLinkedQueue<(Synth) -> Unit>()
    @Volatile private var thread: Thread? = null
    @Volatile private var running = false
    private var data: SoundData? = null
    private lateinit var app: Context

    /** True while the web says: sound on and Soft Piano selected. MIDI then plays natively. */
    @Volatile var pianoNative = false
        private set
    @Volatile var beatPlaying = false
        private set
    /** Uptime of the last note or beat change; the service's idle timeout reads it. */
    @Volatile var lastActivity = 0L
        private set

    /** Set by the activity: the service stopped (idle, swipe-away, or task removed). Main thread. */
    @Volatile var onStopped: (() -> Unit)? = null
    /** Set by the activity: first native note or Play, so it can ask for notification permission. Main thread. */
    @Volatile var onPlaying: (() -> Unit)? = null
    /** Notice Pause / Play: the page keeps its Play/Stop button in sync. Main thread. */
    @Volatile var onPaused: (() -> Unit)? = null
    @Volatile var onResumed: (() -> Unit)? = null

    /** True while the notice is in the Paused state: keyboard and beats stay silent. */
    @Volatile var outputPaused = false
        private set
    /** Resume this beat when the notice Play button is pressed. */
    private var resumeBeat = false
    @Volatile var lastBeatId: String? = null
        private set
    @Volatile var lastBpm = 100.0
        private set

    // Notes each keyboard is holding, so an unplug can release them (its note-offs never arrive).
    private val midiHeld = HashMap<Int, HashSet<Int>>()

    /** MIDI bytes from keyboard [dev] (one whole message), on the port's thread. Mirrors the web's handling. */
    fun midi(dev: Int, msg: IntArray) {
        if (!pianoNative || outputPaused || msg.size < 3) return
        val type = msg[0] and 0xF0
        when {
            type == 0x90 && msg[2] > 0 -> {
                synchronized(midiHeld) { midiHeld.getOrPut(dev) { HashSet() }.add(msg[1]) }
                noteOn(msg[1], msg[2])
            }
            type == 0x90 || type == 0x80 -> {
                synchronized(midiHeld) { midiHeld[dev]?.remove(msg[1]) }
                noteOff(msg[1], true)
            }
            type == 0xB0 && msg[1] == 64 -> sustain(msg[2] >= 64)
            // All sound off / all notes off: a keyboard's panic button.
            type == 0xB0 && (msg[1] == 120 || msg[1] == 123) -> {
                synchronized(midiHeld) { midiHeld[dev]?.clear() }
                allNotesOff()
            }
        }
    }

    /** Keyboard [dev] went away (unplug, or the app closed its ports): release what it was holding. */
    fun deviceGone(dev: Int, lastDevice: Boolean) {
        val notes = synchronized(midiHeld) { midiHeld.remove(dev)?.toList().orEmpty() }
        for (n in notes) noteOff(n, false) // not held by the pedal: the pedal went with the keyboard
        if (lastDevice) sustain(false)
    }

    @Volatile var sampleRate = 0; private set
    @Volatile var burstFrames = 0; private set
    @Volatile var bufferFrames = 0; private set
    @Volatile var underruns = 0; private set
    @Volatile var error: String? = null; private set

    /** Voice for an engine that starts later (the first note after an idle stop). */
    private var lastVoice: String? = null
    private var enabled = true
    private var volume = 0.7
    private var profile = "small-speaker"

    fun init(ctx: Context) {
        if (::app.isInitialized) return
        app = ctx.applicationContext
        data = try {
            SoundData.parse(app.assets.open("data/sound.json").bufferedReader().use { it.readText() })
        } catch (e: Exception) {
            error = "sound.json: ${e.message}"; Log.w(TAG, "sound.json", e); null
        }
        loadResume()
    }

    val available get() = data != null

    /** What the page may hand to the app: every voice and beat in the bundled sound.json. */
    fun capsJson(): String = JSONObject()
        .put("version", 1)
        .put("voices", org.json.JSONArray(data?.voices?.keys?.toList().orEmpty()))
        .put("beats", org.json.JSONArray(data?.beats?.map { it.id }.orEmpty()))
        .put("ok", available)
        .toString()

    /** Web settings. Native piano is used whenever sound is on and the voice is one in sound.json. */
    fun config(enabledIn: Boolean, volumeIn: Double, profileIn: String, voice: String) {
        enabled = enabledIn; volume = volumeIn.coerceIn(0.0, 1.0); profile = profileIn
        val known = data?.voices?.containsKey(voice) == true
        val nowNative = enabledIn && known
        if (pianoNative && !nowNative) post { it.allNotesOff() }
        pianoNative = nowNative
        post { s -> s.enabled = enabled; s.volume = volume; s.setProfile(profile); if (known) s.setVoice(voice) }
        if (known) lastVoice = voice
    }

    private fun touch() { lastActivity = SystemClock.uptimeMillis() }

    fun noteOn(note: Int, vel: Int) {
        if (!pianoNative || outputPaused) return
        touch()
        ensure(); post { it.noteOn(note, vel) }
    }

    /** Visible-app tap: leave the paused state so this note (and the keyboard) can sound. Does not resume a beat. */
    fun unpauseKeyboard() {
        if (!outputPaused) return
        outputPaused = false
        resumeBeat = false
        saveResume()
        if (::app.isInitialized) PlaybackService.unpauseFromApp(app)
    }

    fun noteOff(note: Int, fromMidi: Boolean) {
        touch(); post { it.noteOff(note, fromMidi) }
    }

    fun sustain(on: Boolean) { touch(); post { it.sustain(on) } }
    fun allNotesOff() { post { it.allNotesOff() } }

    fun beatStart(id: String, bpm: Double): Boolean {
        val b = data?.beat(id) ?: return false
        lastBeatId = id
        lastBpm = data!!.clampBpm(bpm, b.bpm).toDouble()
        outputPaused = false
        resumeBeat = false
        saveResume()
        touch(); beatPlaying = true
        ensure()
        if (::app.isInitialized) PlaybackService.unpauseFromApp(app)
        post { it.beatStart(id, lastBpm) }
        return true
    }

    fun beatStop() { touch(); beatPlaying = false; resumeBeat = false; saveResume(); post { it.beatStop() } }
    fun beatBpm(bpm: Double) {
        val d = data ?: return
        lastBpm = d.clampBpm(bpm, d.beat(lastBeatId ?: "")?.bpm ?: 100).toDouble()
        post { it.bpm = lastBpm }
    }

    /** Pause from the notice: stop the beat (remembering it) and release held notes. */
    fun pauseOutput() {
        resumeBeat = beatPlaying
        outputPaused = true
        beatPlaying = false
        saveResume()
        touch()
        post { it.beatStop(); it.allNotesOff() }
    }

    /** Play from the notice: hear the keyboard again, and restart the beat if Pause stopped one. */
    fun resumeOutput() {
        outputPaused = false
        if (!running && data != null) startEngine()
        if (resumeBeat) {
            val id = lastBeatId
            if (id != null && data?.beat(id) != null) {
                beatPlaying = true
                post { it.beatStart(id, lastBpm) }
            }
            resumeBeat = false
            saveResume()
        }
        touch()
    }

    /** No beat running: used with the paused state for the service's idle timeout. */
    val idle get() = !beatPlaying

    private fun prefs() = app.getSharedPreferences("aplus.playback", Context.MODE_PRIVATE)
    private fun saveResume() {
        if (!::app.isInitialized) return
        prefs().edit().putBoolean("resumeBeat", resumeBeat)
            .putString("beatId", lastBeatId).putFloat("bpm", lastBpm.toFloat()).apply()
    }
    private fun loadResume() {
        if (!::app.isInitialized) return
        val p = prefs()
        resumeBeat = p.getBoolean("resumeBeat", false)
        lastBeatId = p.getString("beatId", null)
        lastBpm = p.getFloat("bpm", 100f).toDouble()
    }

    private fun post(cmd: (Synth) -> Unit) { if (running) queue.add(cmd) }

    /** Starts the audio thread (if needed) and the keep-alive service. */
    @Synchronized fun ensure() {
        if (!running && data != null) startEngine()
        PlaybackService.start(app)
        onPlaying?.let { Handler(Looper.getMainLooper()).post(it) }
    }

    @Synchronized private fun startEngine() {
        val d = data ?: return
        val am = app.getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val rate = am.getProperty(AudioManager.PROPERTY_OUTPUT_SAMPLE_RATE)?.toIntOrNull() ?: 48000
        val burst = (am.getProperty(AudioManager.PROPERTY_OUTPUT_FRAMES_PER_BUFFER)?.toIntOrNull() ?: 192).coerceIn(64, 2048)
        val minBytes = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_FLOAT)
        val track = try {
            AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC).build())
                .setAudioFormat(AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_FLOAT)
                    .setSampleRate(rate)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setBufferSizeInBytes(maxOf(minBytes, burst * 4 * 2))
                .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                .build()
        } catch (e: Exception) {
            error = "AudioTrack: ${e.message}"; Log.w(TAG, "AudioTrack", e); return
        }
        // Start at two bursts of buffering; grow by a burst on each underrun (up to the capacity).
        val cap = if (Build.VERSION.SDK_INT >= 24) track.bufferCapacityInFrames else maxOf(minBytes / 4, burst * 2)
        bufferFrames = if (Build.VERSION.SDK_INT >= 24) track.setBufferSizeInFrames(minOf(cap, burst * 2)) else cap
        sampleRate = rate; burstFrames = burst; error = null
        queue.clear()
        val synth = Synth(d, rate.toDouble()).also {
            it.enabled = enabled; it.volume = volume; it.setProfile(profile)
            lastVoice?.let { v -> it.setVoice(v) }
        }
        running = true
        thread = Thread({ loop(track, synth, burst, cap) }, "AplusSound").also { it.start() }
    }

    private fun loop(track: AudioTrack, synth: Synth, burst: Int, cap: Int) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        val buf = FloatArray(burst)
        var lastUnderruns = 0
        try {
            track.play()
            while (running) {
                while (true) { val c = queue.poll() ?: break; c(synth) }
                synth.render(buf, burst)
                track.write(buf, 0, burst, AudioTrack.WRITE_BLOCKING)
                if (Build.VERSION.SDK_INT >= 24) {
                    val u = track.underrunCount
                    if (u > lastUnderruns) {
                        lastUnderruns = u; underruns = u
                        if (bufferFrames < cap) bufferFrames = track.setBufferSizeInFrames(minOf(cap, bufferFrames + burst))
                    }
                }
            }
        } catch (e: Exception) {
            error = "audio thread: ${e.message}"; Log.w(TAG, "audio thread", e)
        } finally {
            try { track.stop() } catch (_: Exception) {}
            track.release()
        }
    }

    /** Stops the audio thread (the service calls this when it stops). */
    @Synchronized fun shutdown() {
        running = false
        beatPlaying = false
        outputPaused = false
        resumeBeat = false
        saveResume()
        thread?.join(500)
        thread = null
        queue.clear()
    }

    val engineRunning get() = running

    fun diagJson(): JSONObject = JSONObject()
        .put("available", available)
        .put("running", running)
        .put("pianoNative", pianoNative)
        .put("beat", beatPlaying)
        .put("paused", outputPaused || PlaybackService.paused)
        .put("rate", sampleRate)
        .put("burst", burstFrames)
        .put("bufferFrames", bufferFrames)
        // Our buffer only; the device's own output path adds more (often 10-20 ms on fast-path devices).
        .put("bufferMs", if (sampleRate > 0) Math.round(bufferFrames * 10000.0 / sampleRate) / 10.0 else 0.0)
        .put("underruns", underruns)
        .put("service", PlaybackService.running)
        .put("error", error ?: "")
}
