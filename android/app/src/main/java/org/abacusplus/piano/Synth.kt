package org.abacusplus.piano

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Pure-Kotlin synth (no Android APIs) that mirrors the web engine for the Soft Piano voice and the
 * drum beats: same numbers from data/sound.json, the same Web Audio filter formulas, envelope ramps,
 * and a port of Chromium's DynamicsCompressor. Not thread-safe: the audio thread owns it.
 */
class Synth(private val data: SoundData, val sampleRate: Double) {
    private val sr = sampleRate
    private var profileId = "small-speaker"
    private var profile = data.profiles[profileId] ?: data.profiles.values.first()
    var volume = 0.7
    var enabled = true
    var voiceId = data.defaultVoice
        private set

    private val voices = HashMap<Int, PianoVoice>()
    private val releasing = ArrayList<PianoVoice>()
    private val drums = ArrayList<DrumLayer>()
    private val sustained = HashSet<Int>()
    private var sustainOn = false

    private val highpass = Biquad()
    private val comp = Compressor()
    private var frame = 0L

    // Beat state: steps are placed on exact sample frames and spaced with the tempo in force when queued.
    private var beat: SoundData.Beat? = null
    var bpm = 100.0
    private var nextStep = 0.0
    private var step = 0
    val beatPlaying get() = beat != null
    /** Test hook: called with (step, frame) each time a beat step starts. */
    internal var onStep: ((Int, Long) -> Unit)? = null

    private val noise: FloatArray = run {
        val n = sr.toInt()
        var seed = data.drums.noiseSeed and 0xFFFFFFFFL
        FloatArray(n) {
            seed = (seed * 1664525L + 1013904223L) and 0xFFFFFFFFL
            (seed.toDouble() / 2147483648.0 - 1.0).toFloat()
        }
    }

    init { setProfile(profileId) }

    fun setProfile(id: String) {
        val p = data.profiles[id] ?: return
        profileId = id
        profile = p
        highpass.highpass(if (p.highpassHz > 0) p.highpassHz else 20.0, 0.7, sr)
        comp.configure(p.compressor)
    }

    /** Voice for new notes. Notes already sounding are re-struck with it, like the web setVoice(). */
    fun setVoice(id: String) {
        val def = data.voices[id] ?: return
        if (id == voiceId) return
        voiceId = id
        for (e in voices.entries) e.setValue(PianoVoice(e.key, e.value.vel, def))
    }

    fun noteOn(note: Int, vel: Int) {
        val v = data.voices[voiceId] ?: return
        voices.remove(note) // retrigger: the old voice stops at once, like the web stopVoice(note, true)
        sustained.remove(note)
        if (voices.size + releasing.size >= MAX_VOICES) stealOne()
        voices[note] = PianoVoice(note, vel, v)
    }

    /** fromPedalSource: MIDI note-offs are held while the sustain pedal is down; taps are not. */
    fun noteOff(note: Int, fromPedalSource: Boolean) {
        if (fromPedalSource && sustainOn && voices.containsKey(note)) { sustained.add(note); return }
        voices.remove(note)?.let { it.release(); releasing.add(it) }
        sustained.remove(note)
    }

    fun sustain(on: Boolean) {
        sustainOn = on
        if (!on) { sustained.toList().forEach { noteOff(it, false) } }
    }

    fun allNotesOff() {
        voices.values.forEach { it.release(); releasing.add(it) }
        voices.clear()
        sustained.clear()
        sustainOn = false
    }

    fun beatStart(id: String, bpmIn: Double, delaySec: Double = 0.05): Boolean {
        val b = data.beat(id) ?: return false
        beat = b
        bpm = data.clampBpm(bpmIn, b.bpm).toDouble()
        step = 0
        nextStep = frame + delaySec * sr
        return true
    }

    fun beatStop() { beat = null }

    private fun stealOne() {
        if (releasing.isNotEmpty()) { releasing.removeAt(0); return }
        voices.keys.firstOrNull()?.let { voices.remove(it) }
    }

    /** Renders [n] mono frames into [out]. */
    fun render(out: FloatArray, n: Int) {
        val bus = data.drums.busGain
        for (i in 0 until n) {
            val now = frame + i
            val b = beat
            if (b != null) {
                var guard = 0
                while (nextStep <= now && guard++ < 64) {
                    for (h in data.hits(b, step)) startDrum(h)
                    onStep?.invoke(step, now)
                    nextStep += data.stepSeconds(b, bpm) * sr
                    step = (step + 1) % b.stepsPerBar
                }
            }
            var x = 0.0
            for (v in voices.values) x += v.next()
            var j = 0
            while (j < releasing.size) {
                val v = releasing[j]
                x += v.next()
                if (v.done) releasing.removeAt(j) else j++
            }
            var d = 0.0
            j = 0
            while (j < drums.size) {
                val l = drums[j]
                d += l.next()
                if (l.done) drums.removeAt(j) else j++
            }
            x += d * bus
            var y = comp.process(highpass.process(x)) * volume
            if (!enabled) y = 0.0
            out[i] = y.coerceIn(-1.0, 1.0).toFloat()
        }
        frame += n
    }

    private fun startDrum(h: SoundData.Hit) {
        val layers = data.drums.hits[h.voice] ?: return
        for (l in layers) drums.add(DrumLayer(l, h.level, h.accent))
    }

    // ---------- pieces ----------

    /** Web Audio-style automation: set, then linear/exponential ramps, evaluated sample by sample. */
    class Env(private val sr: Double) {
        private val tEnd = DoubleArray(8)
        private val vEnd = DoubleArray(8)
        private val isExp = BooleanArray(8)
        private var n = 0
        private var seg = 0
        private var t = 0.0
        private var t0 = 0.0
        private var v0 = 0.0
        var value = 0.0
            private set

        fun set(v: Double) { n = 0; seg = 0; t = 0.0; t0 = 0.0; v0 = v; value = v }
        fun linTo(v: Double, atSec: Double) = add(v, atSec, false)
        fun expTo(v: Double, atSec: Double) = add(v, atSec, true)
        private fun add(v: Double, atSec: Double, e: Boolean) { tEnd[n] = atSec * sr; vEnd[n] = v; isExp[n] = e; n++ }
        val finished get() = seg >= n

        /** Value at the current sample, then advance one sample. */
        fun next(): Double {
            val out = valueAt(t)
            t += 1.0
            return out
        }

        private fun valueAt(time: Double): Double {
            while (seg < n && time >= tEnd[seg]) { t0 = tEnd[seg]; v0 = vEnd[seg]; seg++ }
            if (seg >= n) { value = v0; return v0 }
            val span = tEnd[seg] - t0
            val f = if (span <= 0) 1.0 else (time - t0) / span
            value = if (isExp[seg]) v0 * (vEnd[seg] / v0).pow(f) else v0 + (vEnd[seg] - v0) * f
            return value
        }
    }

    /** Biquad with the Web Audio (Chromium) coefficient formulas. */
    class Biquad {
        private var b0 = 1.0; private var b1 = 0.0; private var b2 = 0.0; private var a1 = 0.0; private var a2 = 0.0
        private var x1 = 0.0; private var x2 = 0.0; private var y1 = 0.0; private var y2 = 0.0

        private fun setN(nb0: Double, nb1: Double, nb2: Double, na0: Double, na1: Double, na2: Double) {
            b0 = nb0 / na0; b1 = nb1 / na0; b2 = nb2 / na0; a1 = na1 / na0; a2 = na2 / na0
        }
        private fun norm(f: Double, sr: Double) = (f / (sr / 2)).coerceIn(0.0, 1.0)

        /** Q in dB, as Web Audio uses for lowpass/highpass. */
        fun lowpass(f: Double, qDb: Double, sr: Double) {
            val c = norm(f, sr)
            if (c >= 1.0) { setN(1.0, 0.0, 0.0, 1.0, 0.0, 0.0); return }
            val g = 10.0.pow(-0.05 * qDb); val w0 = PI * c; val cw = cos(w0); val alpha = 0.5 * sin(w0) * g
            val nb1 = 1.0 - cw
            setN(0.5 * nb1, nb1, 0.5 * nb1, 1.0 + alpha, -2.0 * cw, 1.0 - alpha)
        }
        fun highpass(f: Double, qDb: Double, sr: Double) {
            val c = norm(f, sr)
            if (c >= 1.0) { setN(0.0, 0.0, 0.0, 1.0, 0.0, 0.0); return }
            val g = 10.0.pow(-0.05 * qDb); val w0 = PI * c; val cw = cos(w0); val alpha = 0.5 * sin(w0) * g
            val nb1 = -(1.0 + cw)
            setN(-0.5 * nb1, nb1, -0.5 * nb1, 1.0 + alpha, -2.0 * cw, 1.0 - alpha)
        }
        /** Q linear for bandpass. */
        fun bandpass(f: Double, q: Double, sr: Double) {
            val c = norm(f, sr)
            if (c <= 0 || c >= 1) { setN(0.0, 0.0, 0.0, 1.0, 0.0, 0.0); return }
            val w0 = PI * c; val alpha = sin(w0) / (2 * max(q, 1e-4)); val k = cos(w0)
            setN(alpha, 0.0, -alpha, 1.0 + alpha, -2 * k, 1.0 - alpha)
        }
        fun lowshelf(f: Double, gainDb: Double, sr: Double) {
            val c = norm(f, sr)
            val a = 10.0.pow(gainDb / 40); val w0 = PI * c
            val alpha = 0.5 * sin(w0) * sqrt((a + 1 / a) * (1.0 / 1.0 - 1) + 2)
            val k = cos(w0); val k2 = 2 * sqrt(a) * alpha; val ap = a + 1; val am = a - 1
            setN(a * (ap - am * k + k2), 2 * a * (am - ap * k), a * (ap - am * k - k2),
                ap + am * k + k2, -2 * (am + ap * k), ap + am * k - k2)
        }
        fun process(x: Double): Double {
            val y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
            x2 = x1; x1 = x; y2 = y1; y1 = y
            return y
        }
    }

    private fun wave(type: String, p: Double): Double = when (type) {
        "triangle" -> if (p < 0.25) 4 * p else if (p < 0.75) 2 - 4 * p else 4 * p - 4
        "square" -> if (p < 0.5) 1.0 else -1.0
        "sawtooth" -> if (p < 0.5) 2 * p else 2 * p - 2
        else -> sin(2 * PI * p)
    }

    /** Taper low-note colour to 0 between C3 and boostEnd (web fadeLow). */
    private fun fadeLow(note: Int, end: Double): Double {
        if (note >= end) return 0.0
        if (note <= 48) return 1.0
        val t = (note - 48) / (end - 48)
        return 1 - t * t * (3 - 2 * t)
    }

    private fun mixNorm(note: Int, v: SoundData.Voice): Double {
        val ref = (data.voices[data.defaultVoice]?.oscs ?: v.oscs).sumOf { it.level * it.level }
        var power = v.oscs.sumOf { it.level * it.level }
        if (v.useProfileHarmonics) {
            val fade = fadeLow(note, profile.boostEnd)
            for (h in 0 until 3) { val a = profile.harmonics.getOrElse(h) { 0.0 } * fade; power += a * a }
        }
        return sqrt(ref / max(power, 1e-6))
    }

    private inner class PianoVoice(note: Int, val vel: Int, private val def: SoundData.Voice) {
        private val types = ArrayList<String>()
        private val levels = ArrayList<Double>()
        private val incs = ArrayList<Double>()
        private val phases: DoubleArray
        private val filter = Biquad()
        private val shelf: Biquad?
        private val gain = Env(sr)
        private val cutoffEnv = Env(sr)
        private val sweeps: Boolean
        private val qDb = def.filter.q
        private var tick = 0
        private var stopIn = -1L
        var done = false
            private set

        init {
            val v = max(0.06, min(1.0, vel / 127.0))
            val freq = 440.0 * 2.0.pow((note - 69) / 12.0)
            for (o in def.oscs) if (o.level != 0.0) {
                types.add(o.type); levels.add(o.level); incs.add(freq * o.mul * 2.0.pow(o.detune / 1200.0) / sr)
            }
            if (def.useProfileHarmonics) {
                val fade = fadeLow(note, profile.boostEnd)
                for (h in 0 until 3) {
                    val lvl = profile.harmonics.getOrElse(h) { 0.0 } * fade
                    if (lvl != 0.0) { types.add("sine"); levels.add(lvl); incs.add(freq * (h + 2) / sr) }
                }
            }
            phases = DoubleArray(types.size)
            val f = def.filter
            val cutoff = f.base + v * f.vel
            cutoffEnv.set(cutoff)
            sweeps = f.sweepTime > 0 && f.sweep != 1.0
            if (sweeps) cutoffEnv.expTo(max(f.minEnd, cutoff * f.sweep), f.sweepTime)
            filter.lowpass(cutoff, qDb, sr)
            val boostDb = profile.boostDb * fadeLow(note, profile.boostEnd)
            shelf = if (boostDb != 0.0) Biquad().also { it.lowshelf(profile.shelfHz, boostDb, sr) } else null
            val peak = profile.peak * v * mixNorm(note, def) * 10.0.pow(-boostDb / 20) * def.gainScale
            gain.set(0.0001)
            gain.linTo(peak, def.attack)
            if (!def.sustain) for (p in def.points) {
                gain.expTo(if (p[0] == 0.0) 0.0001 else max(0.0001, peak * p[0]), p[1])
            }
        }

        fun release() {
            val cur = max(gain.value, 0.0001)
            gain.set(cur)
            gain.expTo(0.0001, def.release)
            stopIn = ((def.release + def.stopPad) * sr).toLong()
        }

        fun next(): Double {
            if (done) return 0.0
            if (sweeps && (tick and 7) == 0) filter.lowpass(cutoffEnv.value, qDb, sr)
            if (sweeps) cutoffEnv.next()
            tick++
            var s = 0.0
            for (k in phases.indices) {
                s += levels[k] * wave(types[k], phases[k])
                var p = phases[k] + incs[k]
                if (p >= 1.0) p -= 1.0
                phases[k] = p
            }
            var y = filter.process(s)
            if (shelf != null) y = shelf.process(y)
            y *= gain.next()
            if (stopIn >= 0 && --stopIn < 0) done = true
            return y
        }
    }

    private inner class DrumLayer(l: SoundData.Layer, level: Double, accent: Boolean) {
        private val tone = l.kind == "tone"
        private val type = l.type
        private val env = Env(sr)
        private val freqEnv = Env(sr)
        private val filter = Biquad()
        private var phase = 0.0
        private var idx = 0
        private var left: Long
        var done = false
            private set

        init {
            val dr = data.drums
            val peak = l.num("peak", accent, profileId) * level
            val decay = l.num("decay", accent, profileId)
            env.set(dr.envFloor)
            env.linTo(max(dr.envFloor * 2, peak), dr.envAttack)
            env.expTo(dr.envFloor, decay)
            left = ((decay + dr.envStopPad) * sr).toLong()
            if (tone) {
                val f0 = l.num("f0", accent, profileId)
                val f1 = l.num("f1", accent, profileId)
                freqEnv.set(f0)
                if (f1 != 0.0 && f1 != f0) freqEnv.expTo(f1, l.num("fSweep", accent, profileId))
            } else {
                val f = l.num("freq", accent, profileId); val q = l.num("q", accent, profileId)
                when (l.filter) {
                    "highpass" -> filter.highpass(f, q, sr)
                    "bandpass" -> filter.bandpass(f, q, sr)
                    else -> filter.lowpass(f, q, sr)
                }
            }
        }

        fun next(): Double {
            if (done) return 0.0
            val s = if (tone) {
                val out = wave(type, phase)
                phase += freqEnv.next() / sr
                if (phase >= 1.0) phase -= 1.0
                out
            } else {
                filter.process(if (idx < noise.size) noise[idx++].toDouble() else 0.0)
            }
            val y = s * env.next()
            if (--left < 0) done = true
            return y
        }
    }

    /** Port of Chromium's DynamicsCompressorKernel (knee curve, makeup gain, adaptive release, 6 ms pre-delay). */
    private inner class Compressor {
        private var linearThreshold = 0.0; private var kneeThreshold = 0.0; private var kneeThresholdDb = 0.0
        private var ykneeThresholdDb = 0.0; private var slope = 1.0; private var k = 1.0
        private var masterGain = 1.0; private var attackFrames = 1.0
        private var kA = 0.0; private var kB = 0.0; private var kC = 0.0; private var kD = 0.0; private var kE = 0.0
        private var satReleaseFrames = 1.0
        private val delay = DoubleArray(1024)
        private val preDelay = (0.006 * sr).toInt().coerceIn(0, 1023)
        private var wr = preDelay
        private var rd = 0
        private var detectorAverage = 0.0
        private var compressorGain = 1.0
        private var maxAttackDiffDb = -1.0
        private var envelopeRate = 1.0
        private var scaledDesiredGain = 1.0
        private var div = 0

        private fun db(x: Double) = if (x <= 0) -1000.0 else 20 * log10(x)
        private fun lin(d: Double) = 10.0.pow(d / 20)

        private fun kneeCurve(x: Double, kk: Double) =
            if (x < linearThreshold) x else linearThreshold + (1 - exp(-kk * (x - linearThreshold))) / kk

        private fun saturate(x: Double, kk: Double) =
            if (x < kneeThreshold) kneeCurve(x, kk) else lin(ykneeThresholdDb + slope * (db(x) - kneeThresholdDb))

        private fun slopeAt(x: Double, kk: Double): Double {
            if (x < linearThreshold) return 1.0
            val x2 = x * 1.001
            return (db(kneeCurve(x2, kk)) - db(kneeCurve(x, kk))) / (db(x2) - db(x))
        }

        fun configure(c: SoundData.Compressor) {
            linearThreshold = lin(c.threshold)
            slope = 1 / c.ratio
            val xKnee = lin(c.threshold + c.knee)
            var minK = 0.1; var maxK = 10000.0; var kk = 5.0
            repeat(15) {
                if (slopeAt(xKnee, kk) < slope) maxK = kk else minK = kk
                kk = sqrt(minK * maxK)
            }
            k = kk
            kneeThresholdDb = c.threshold + c.knee
            kneeThreshold = lin(kneeThresholdDb)
            ykneeThresholdDb = db(kneeCurve(kneeThreshold, k))
            masterGain = (1 / saturate(1.0, k)).pow(0.6)
            attackFrames = max(0.001, c.attack) * sr
            val releaseFrames = sr * c.release
            satReleaseFrames = 0.0025 * sr
            val y1 = releaseFrames * 0.09; val y2 = releaseFrames * 0.16; val y3 = releaseFrames * 0.42; val y4 = releaseFrames * 0.98
            kA = 0.9999999999999998 * y1 + 1.8432219684323923e-16 * y2 - 1.9373394351676423e-16 * y3 + 8.824516011816245e-18 * y4
            kB = -1.5788320352845888 * y1 + 2.3305837032074286 * y2 - 0.9141194204840429 * y3 + 0.1623677525612032 * y4
            kC = 0.5334142869106424 * y1 - 1.272736789213631 * y2 + 0.9258856042207512 * y3 - 0.18656310191776226 * y4
            kD = 0.08783463138207234 * y1 - 0.1694162967925622 * y2 + 0.08588057951595272 * y3 - 0.00429891410546283 * y4
            kE = -0.042416883008123074 * y1 + 0.1115693827987602 * y2 - 0.09764676325265872 * y3 + 0.028494263462021576 * y4
        }

        private fun updateRate() {
            if (detectorAverage.isNaN() || detectorAverage.isInfinite()) detectorAverage = 1.0
            val desired = detectorAverage
            scaledDesiredGain = asin(desired.coerceIn(-1.0, 1.0)) / (PI / 2)
            val releasing = scaledDesiredGain > compressorGain
            var diffDb = db(compressorGain / scaledDesiredGain)
            if (releasing) {
                maxAttackDiffDb = -1.0
                if (diffDb.isNaN() || diffDb.isInfinite()) diffDb = -1.0
                var x = diffDb.coerceIn(-12.0, 0.0)
                x = 0.25 * (x + 12)
                val x2 = x * x; val x3 = x2 * x; val x4 = x2 * x2
                val rf = kA + kB * x + kC * x2 + kD * x3 + kE * x4
                envelopeRate = lin(5.0 / rf)
            } else {
                if (diffDb.isNaN() || diffDb.isInfinite()) diffDb = 1.0
                if (maxAttackDiffDb == -1.0 || maxAttackDiffDb < diffDb) maxAttackDiffDb = diffDb
                val eff = max(0.5, maxAttackDiffDb)
                envelopeRate = 1 - (0.25 / eff).pow(1 / attackFrames)
            }
        }

        fun process(x: Double): Double {
            if (div == 0) updateRate()
            div = (div + 1) and 31
            delay[wr] = x
            val absIn = abs(x)
            val shaped = saturate(absIn, k)
            val att = if (absIn <= 0.0001) 1.0 else shaped / absIn
            val attDb = max(2.0, -db(att))
            val satReleaseRate = lin(attDb / satReleaseFrames) - 1
            val rate = if (att > detectorAverage) satReleaseRate else 1.0
            detectorAverage += (att - detectorAverage) * rate
            detectorAverage = min(1.0, detectorAverage)
            if (detectorAverage.isNaN() || detectorAverage.isInfinite()) detectorAverage = 1.0
            if (envelopeRate < 1) compressorGain += (scaledDesiredGain - compressorGain) * envelopeRate
            else compressorGain = min(1.0, compressorGain * envelopeRate)
            val total = masterGain * sin(PI / 2 * compressorGain)
            val y = delay[rd] * total
            rd = (rd + 1) and 1023
            wr = (wr + 1) and 1023
            return y
        }
    }

    companion object {
        const val MAX_VOICES = 32
    }
}
