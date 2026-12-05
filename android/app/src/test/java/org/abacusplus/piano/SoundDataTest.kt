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
    fun parsesEveryVoiceAndBeatInTheFile() {
        val raw = JSONObject(repoFile("data/sound.json").readText())
        val ids = raw.getJSONObject("voices").getJSONArray("ids")
        assertEquals((0 until ids.length()).map { ids.getString(it) }.toSet(), data.voices.keys)
        val pats = raw.getJSONObject("beats").getJSONArray("patterns")
        assertEquals((0 until pats.length()).map { pats.getJSONObject(it).getString("id") }, data.beats.map { it.id })
        val organ = data.voices.getValue("organ")
        assertTrue(organ.sustain)
        assertEquals(0.82, organ.gainScale, 0.0)
        assertEquals(0.045, organ.release, 0.0)
        assertEquals(5, organ.oscs.size)
        assertEquals(false, organ.useProfileHarmonics)
        val ep = data.voices.getValue("electric-piano")
        assertEquals(4.07, ep.oscs[4].mul, 0.0)
        assertEquals(5, ep.oscs.size)
        assertEquals(6, data.beat("waltz")!!.stepsPerBar)
        assertEquals(12, data.beat("swing")!!.stepsPerBar)
        assertEquals(4, data.beat("click")!!.stepsPerBar)
        assertEquals(setOf("rim"), data.beat("click")!!.pat.keys)
    }

    @Test
    fun beatHitsMatchTheWebTableForEveryBeat() {
        // golden.beatHits[id] is what the web beatHits() returned for each step of that beat.
        val all = golden.getJSONObject("beatHits")
        for (b in data.beats) {
            val want = all.getJSONArray(b.id)
            assertEquals(b.id, want.length(), b.stepsPerBar)
            for (i in 0 until b.stepsPerBar) {
                val w = want.getJSONArray(i)
                val got = data.hits(b, i)
                assertEquals("${b.id} step $i", w.length(), got.size)
                for (j in got.indices) {
                    val o = w.getJSONObject(j)
                    assertEquals(o.getString("voice"), got[j].voice)
                    assertEquals(o.getDouble("level"), got[j].level, 0.0)
                    assertEquals(o.getBoolean("accent"), got[j].accent)
                }
            }
            // The pattern repeats every bar.
            assertEquals(data.hits(b, 0).map { it.voice }, data.hits(b, b.stepsPerBar).map { it.voice })
        }
    }

    @Test
    fun stepLengthsForWaltzAndSwing() {
        val waltz = data.beat("waltz")!!   // 3/4, eighth-note steps: 6 steps = 3 beats
        val swing = data.beat("swing")!!   // 4/4 shuffle: triplet steps, 12 per bar
        val click = data.beat("click")!!   // one step per beat
        assertEquals(60.0 / 90 / 2, data.stepSeconds(waltz, 90.0), 1e-12)
        assertEquals(3.0 * 60 / 90, waltz.stepsPerBar * data.stepSeconds(waltz, 90.0), 1e-12) // a bar is 3 beats
        assertEquals(60.0 / 110 / 3, data.stepSeconds(swing, 110.0), 1e-12)
        assertEquals(4.0 * 60 / 110, swing.stepsPerBar * data.stepSeconds(swing, 110.0), 1e-12) // a bar is 4 beats
        assertEquals(60.0 / 100, data.stepSeconds(click, 100.0), 1e-12)
        // Swing: the shuffle is in the pattern, not in uneven step times (equal spacing, like the web).
        val kick = swing.pat.getValue("kick")
        assertEquals(listOf(0, 3, 6, 9), kick.indices.filter { kick[it] != '.' })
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
    private fun renderVoice(voice: String, profile: String, notes: IntArray, vel: Int): FloatArray {
        val sr = 44100.0
        val s = Synth(data, sr).also { it.setProfile(profile); it.setVoice(voice) }
        val out = FloatArray(Math.ceil(sr * 1.2).toInt())
        val lead = Math.round(0.02 * sr).toInt()
        val a = FloatArray(lead); s.render(a, lead); System.arraycopy(a, 0, out, 0, lead)
        notes.forEach { s.noteOn(it, vel) }
        val rest = FloatArray(out.size - lead)
        s.render(rest, rest.size)
        System.arraycopy(rest, 0, out, lead, rest.size)
        return out
    }

    /** Same schedule as the web beats.render(id, 2 bars, chord, bpm): steps from 0.05 s, 0.5 s tail. */
    private fun renderBeat(id: String, profile: String, chord: IntArray?, bpm: Int = data.beat(id)!!.bpm,
                           chordVoice: String = "soft-piano", chordVel: Int = 90): FloatArray {
        val sr = 44100.0
        val b = data.beat(id)!!
        val secs = 2 * b.bar * 60.0 / bpm
        val total = Math.ceil(sr * (secs + 0.5)).toInt()
        val s = Synth(data, sr).also { it.setProfile(profile); it.setVoice(chordVoice) }
        s.beatStart(id, bpm.toDouble(), 0.05)
        val out = FloatArray(total)
        var pos = 0
        fun run(n: Int) { if (n <= 0) return; val bf = FloatArray(n); s.render(bf, n); System.arraycopy(bf, 0, out, pos, n); pos += n }
        if (chord != null) { run(Math.round(0.05 * sr).toInt()); chord.forEach { s.noteOn(it, chordVel) } }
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
    fun everyVoiceMatchesWebRenders() {
        val cases = mapOf("C4" to (intArrayOf(60) to 100), "C2" to (intArrayOf(36) to 100),
            "C5" to (intArrayOf(72) to 127), "chord" to (intArrayOf(48, 52, 55, 60, 64, 67) to 127))
        for (p in listOf("small-speaker", "full-range")) for (vid in data.voices.keys) {
            val g = golden.getJSONObject("voiceRenders").getJSONObject(p).getJSONObject(vid)
            for ((k, c) in cases) check("$vid $p $k", renderVoice(vid, p, c.first, c.second), g.getJSONObject(k), 0.5, 1.0)
        }
    }

    @Test
    fun everyBeatMatchesWebRenders() {
        for (p in listOf("small-speaker", "full-range")) for (b in data.beats) {
            val g = golden.getJSONObject("beatRenders").getJSONObject(p)
            // Swing's RMS reads about -0.4 dB: the web's offline render adds one extra kick at its very end
            // (its float-accumulated clock lands just under the end), which the native step count does not.
            // Peaks get 2 dB: Chromium runs an oscillator's first partial 128-frame render quantum at the
            // param's default frequency (440 Hz), which shifts each tone hit's onset phase. Native starts clean.
            check("${b.id} $p", renderBeat(b.id, p, null), g.getJSONObject(b.id), 0.5, 2.0)
        }
        for (p in listOf("small-speaker", "full-range")) {
            val g = golden.getJSONObject("beatRenders").getJSONObject(p)
            check("rock+chord $p", renderBeat("rock", p, intArrayOf(60, 64, 67), 100), g.getJSONObject("rockPlusChord"), 0.5, 2.0)
        }
    }

    @Test
    fun loudChordPlusAnyBeatDoesNotClip() {
        val chord = intArrayOf(36, 48, 52, 55, 60, 64, 67, 72)
        for (p in listOf("small-speaker", "full-range")) for (v in data.voices.keys) for (b in data.beats) {
            val pk = peak(renderBeat(b.id, p, chord, b.bpm, v, 127))
            println("HEADROOM %-14s %-13s %-6s peak %.3f".format(p, v, b.id, pk))
            assertTrue("$p $v ${b.id} peak $pk", pk < 0.98)
        }
    }

    @Test
    fun waltzAndSwingStepsLandOnTheWebTimes() {
        // Native step frames vs the web scheduler (beatAdvance): time_i = start + sum of step lengths.
        for (id in listOf("waltz", "swing", "click", "bossa")) {
            val sr = 48000.0
            val b = data.beat(id)!!
            val s = Synth(data, sr)
            val log = ArrayList<Pair<Int, Long>>()
            s.onStep = { step, frame -> log.add(step to frame) }
            s.beatStart(id, b.bpm.toDouble(), 0.05)
            val buf = FloatArray(512)
            repeat(((2.2 * b.bar * 60 / b.bpm * sr) / 512).toInt() + 1) { s.render(buf, buf.size) }
            val stepLen = data.stepSeconds(b, b.bpm.toDouble()) * sr
            assertTrue("$id logged steps", log.size > b.stepsPerBar)
            log.forEachIndexed { i, (step, frame) ->
                assertEquals("$id step index", i % b.stepsPerBar, step)
                // A step starts on the first whole frame at or after its exact time.
                val exact = 0.05 * sr + i * stepLen
                assertTrue("$id #$i frame $frame vs $exact", frame >= exact - 1e-6 && frame < exact + 1.0 + 1e-6)
            }
        }
    }

    @Test
    fun organSustainsWhileHeldAndReleasesQuicklyOnNoteOff() {
        val sr = 48000.0
        val s = Synth(data, sr).also { it.setVoice("organ") }
        val buf = FloatArray(4800)
        s.noteOn(60, 100)
        repeat(30) { s.render(buf, buf.size) } // 3 s held
        val held = rms(buf)
        assertTrue("organ still sounding after 3 s", held > 1e-3)
        s.noteOff(60, false)
        s.render(buf, buf.size) // 100 ms: the 45 ms release plus pad is over
        s.render(buf, buf.size)
        assertTrue("organ silent after release", rms(buf) < 1e-5)
        // The piano, by contrast, decays on its own while held.
        val p = Synth(data, sr)
        p.noteOn(60, 100)
        repeat(100) { p.render(buf, buf.size) } // 10 s
        assertTrue("piano has decayed", rms(buf) < held * 0.2)
    }

    @Test
    fun changingVoiceRestrikesHeldNotesAndAllNotesOffClearsEverything() {
        val sr = 48000.0
        val s = Synth(data, sr)
        val buf = FloatArray(4800)
        s.noteOn(60, 100); s.noteOn(64, 100)
        s.render(buf, buf.size)
        s.setVoice("organ")
        repeat(30) { s.render(buf, buf.size) }
        assertTrue("held notes sound as the organ (sustained)", rms(buf) > 1e-3)
        s.allNotesOff()
        repeat(3) { s.render(buf, buf.size) }
        assertTrue("no stuck notes after allNotesOff", rms(buf) < 1e-5)
        s.setVoice("nope") // unknown ids are ignored
        assertEquals("organ", s.voiceId)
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
