package org.abacusplus.piano

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.sqrt

/** Unit tests run from android/app, so the repo root is two levels up. */
private fun repoFile(path: String) = File("../../$path")
private val data by lazy { SoundData.parse(repoFile("data/sound.json").readText()) }
private val golden by lazy { JSONObject(repoFile("tests/sound-golden.json").readText()) }

class SoundDataTest {
    @Test
    fun parsesSoftPianoProfilesAndRock() {
        val soft = data.voices.getValue("soft-piano")
        assertEquals("soft-piano", data.defaultVoice)
        assertEquals(listOf("triangle", "triangle"), soft.oscs.map { it.type })
        assertEquals(-7.0, soft.oscs[0].detune, 0.0)
        assertEquals(0.58, soft.oscs[1].level, 0.0)
        assertEquals(700.0, soft.filter.base, 0.0)
        assertEquals(3, soft.points.size)
        assertEquals(120.0, data.profiles.getValue("small-speaker").highpassHz, 0.0)
        val rock = data.beat("rock")!!
        assertEquals(100, rock.bpm)
        assertEquals(16, rock.stepsPerBar)
        assertEquals(0.16, data.drums.busGain, 0.0)
        assertEquals(90.0, data.drums.hits.getValue("kick")[0].num("f1", false, "small-speaker"), 0.0)
        assertEquals(48.0, data.drums.hits.getValue("kick")[0].num("f1", false, "full-range"), 0.0)
        assertEquals(0.09, data.drums.hits.getValue("hat")[0].num("decay", true, null), 0.0)
    }

    @Test
    fun beatHitsMatchTheWebTable() {
        // golden.beatHits.rock is what the web beatHits() returned for each step.
        val want = golden.getJSONObject("beatHits").getJSONArray("rock")
        val rock = data.beat("rock")!!
        for (i in 0 until rock.stepsPerBar) {
            val w = want.getJSONArray(i)
            val got = data.hits(rock, i)
            assertEquals("step $i", w.length(), got.size)
            for (j in got.indices) {
                val o = w.getJSONObject(j)
                assertEquals(o.getString("voice"), got[j].voice)
                assertEquals(o.getDouble("level"), got[j].level, 0.0)
                assertEquals(o.getBoolean("accent"), got[j].accent)
            }
        }
        assertEquals(data.hits(rock, 0).map { it.voice }, data.hits(rock, 16).map { it.voice })
    }

    @Test
    fun stepMathAndBpmClamp() {
        val rock = data.beat("rock")!!
        assertEquals(0.15, data.stepSeconds(rock, 100.0), 1e-12)
        assertEquals(0.075, data.stepSeconds(rock, 200.0), 1e-12)
        assertEquals(60.0 / 40 / 4, data.stepSeconds(rock, 10.0), 1e-12) // clamped to 40
        assertEquals(200, data.clampBpm(999.0, 100))
        assertEquals(100, data.clampBpm(Double.NaN, 100))
        assertEquals(101, data.clampBpm(100.6, 100))
    }
}

class SynthTest {
    private fun rms(a: FloatArray): Double = sqrt(a.sumOf { it.toDouble() * it } / a.size)
    private fun peak(a: FloatArray): Double = a.maxOf { abs(it.toDouble()) }
    private fun db(x: Double) = 20 * log10(x)

    /** Same schedule as the web renderVoice(): note at 0.02 s, 1.2 s at 44.1 kHz, volume 0.7. */
    private fun renderVoice(profile: String, notes: IntArray, vel: Int): FloatArray {
        val sr = 44100.0
        val s = Synth(data, sr).also { it.setProfile(profile) }
        val out = FloatArray(Math.ceil(sr * 1.2).toInt())
        val lead = Math.round(0.02 * sr).toInt()
        val a = FloatArray(lead); s.render(a, lead); System.arraycopy(a, 0, out, 0, lead)
        notes.forEach { s.noteOn(it, vel) }
        val rest = FloatArray(out.size - lead)
        s.render(rest, rest.size)
        System.arraycopy(rest, 0, out, lead, rest.size)
        return out
    }

    /** Same schedule as the web beats.render(id, 2 bars): steps from 0.05 s, 0.5 s tail. */
    private fun renderBeat(profile: String, chord: IntArray?): FloatArray {
        val sr = 44100.0
        val rock = data.beat("rock")!!
        val secs = 2 * rock.bar * 60.0 / rock.bpm
        val total = Math.ceil(sr * (secs + 0.5)).toInt()
        val s = Synth(data, sr).also { it.setProfile(profile) }
        s.beatStart("rock", rock.bpm.toDouble(), 0.05)
        val out = FloatArray(total)
        var pos = 0
        fun run(n: Int) { val b = FloatArray(n); s.render(b, n); System.arraycopy(b, 0, out, pos, n); pos += n }
        if (chord != null) { run(Math.round(0.05 * sr).toInt()); chord.forEach { s.noteOn(it, 90) } }
        run(Math.ceil((0.05 + secs) * sr).toInt() - pos)
        s.beatStop()
        run(total - pos)
        return out
    }

    private fun check(label: String, got: FloatArray, want: JSONObject, rmsDb: Double, peakDb: Double) {
        val dr = db(rms(got)) - db(want.getDouble("rms"))
        val dp = db(peak(got)) - db(want.getDouble("peak"))
        println("MATCH %-34s rms %+.2f dB  peak %+.2f dB".format(label, dr, dp))
        assertTrue("$label rms off by $dr dB", abs(dr) <= rmsDb)
        assertTrue("$label peak off by $dp dB", abs(dp) <= peakDb)
    }

    @Test
    fun softPianoMatchesWebRenders() {
        val cases = mapOf("C4" to (intArrayOf(60) to 100), "C2" to (intArrayOf(36) to 100),
            "C5" to (intArrayOf(72) to 127), "chord" to (intArrayOf(48, 52, 55, 60, 64, 67) to 127))
        for (p in listOf("small-speaker", "full-range")) {
            val g = golden.getJSONObject("voiceRenders").getJSONObject(p).getJSONObject("soft-piano")
            for ((k, c) in cases) check("soft-piano $p $k", renderVoice(p, c.first, c.second), g.getJSONObject(k), 0.5, 1.0)
        }
    }

    @Test
    fun rockMatchesWebRenders() {
        for (p in listOf("small-speaker", "full-range")) {
            val g = golden.getJSONObject("beatRenders").getJSONObject(p)
            // Peaks get 2 dB: Chromium runs an oscillator's first partial 128-frame render quantum at the
            // param's default frequency (440 Hz), which shifts each kick's onset phase. Native starts clean.
            check("rock $p", renderBeat(p, null), g.getJSONObject("rock"), 0.5, 2.0)
            check("rock+chord $p", renderBeat(p, intArrayOf(60, 64, 67)), g.getJSONObject("rockPlusChord"), 0.5, 2.0)
        }
    }

    @Test
    fun beatStepsAreSampleExactAndTempoChangesApplyFromTheNextStep() {
        val sr = 48000.0
        val s = Synth(data, sr)
        val log = ArrayList<Pair<Int, Long>>()
        s.onStep = { step, frame -> log.add(step to frame) }
        s.beatStart("rock", 100.0, 0.05) // first step 2400 frames ahead, 7200 frames per step
        val buf = FloatArray(1000) // block size must not matter
        repeat(30) { s.render(buf, buf.size) } // 30000 frames
        assertEquals(listOf(0 to 2400L, 1 to 9600L, 2 to 16800L, 3 to 24000L), log)
        s.bpm = 200.0 // already queued step 4 at 31200 keeps its time; spacing after it is 3600
        repeat(10) { s.render(buf, buf.size) }
        assertEquals(listOf(4 to 31200L, 5 to 34800L, 6 to 38400L), log.drop(4))
        s.beatStop()
        log.clear()
        repeat(20) { s.render(buf, buf.size) }
        assertTrue(log.isEmpty() && !s.beatPlaying)
        // 16 steps wrap back to step 0 (non-integer step length at 44.1 kHz / 133 BPM rounds up per step)
        val s2 = Synth(data, 44100.0); val steps = ArrayList<Long>()
        s2.onStep = { st, f -> if (st == 0) steps.add(f) }
        s2.beatStart("rock", 133.0, 0.0)
        val big = FloatArray(44100 * 5); s2.render(big, big.size)
        val bar = 16 * 60.0 / 133 / 4 * 44100
        steps.forEachIndexed { i, f -> assertTrue(f >= i * bar && f < i * bar + 1) }
    }

    @Test
    fun sustainHoldsMidiNotesButNotTaps() {
        val s = Synth(data, 48000.0)
        val buf = FloatArray(4800)
        s.sustain(true)
        s.noteOn(60, 100)
        s.noteOff(60, true)
        s.render(buf, buf.size)
        assertTrue("held by pedal", rms(buf) > 1e-3)
        s.sustain(false)
        repeat(10) { s.render(buf, buf.size) } // 1 s: past the 0.18 s release
        assertTrue("released after pedal up", rms(buf) < 1e-5)
        s.sustain(true)
        s.noteOn(62, 100)
        s.noteOff(62, false) // a tap is not held by the pedal
        repeat(10) { s.render(buf, buf.size) }
        assertTrue("tap released", rms(buf) < 1e-5)
    }
}
