package org.abacusplus.piano

import org.json.JSONObject

/** The parts of data/sound.json the native engine uses (same file the web engine reads). */
class SoundData(
    val voices: Map<String, Voice>,
    val profiles: Map<String, Profile>,
    val defaultVoice: String,
    val drums: Drums,
    val beats: List<Beat>,
    val bpmMin: Int,
    val bpmMax: Int,
) {
    class Osc(val type: String, val detune: Double, val level: Double, val mul: Double)
    class Filter(val base: Double, val vel: Double, val sweep: Double, val sweepTime: Double, val minEnd: Double, val q: Double)
    class Voice(
        val oscs: List<Osc>, val useProfileHarmonics: Boolean, val filter: Filter,
        val attack: Double, val points: List<DoubleArray>, val sustain: Boolean,
        val gainScale: Double, val release: Double, val stopPad: Double,
    )
    class Compressor(val threshold: Double, val knee: Double, val ratio: Double, val attack: Double, val release: Double)
    class Profile(
        val boostDb: Double, val boostEnd: Double, val shelfHz: Double, val harmonics: DoubleArray,
        val highpassHz: Double, val compressor: Compressor, val peak: Double,
    )
    /** One drum layer: numbers may have an "Accent" variant and a per-profile override ("ByProfile"). */
    class Layer(val kind: String, val type: String, val filter: String, private val o: JSONObject) {
        fun num(key: String, accent: Boolean, profileId: String?): Double {
            var v = o.optDouble(key, 0.0)
            if (accent && o.has(key + "Accent")) v = o.getDouble(key + "Accent")
            val by = o.optJSONObject(key + "ByProfile")
            if (profileId != null && by != null && by.has(profileId)) v = by.getDouble(profileId)
            return v
        }
    }
    class Drums(
        val busGain: Double, val voices: List<String>, val levels: Map<Char, Double>, val noiseSeed: Long,
        val envAttack: Double, val envFloor: Double, val envStopPad: Double, val hits: Map<String, List<Layer>>,
    )
    class Beat(val id: String, val bpm: Int, val bar: Int, val sub: Int, val pat: Map<String, String>) {
        val stepsPerBar get() = bar * sub
    }
    class Hit(val voice: String, val level: Double, val accent: Boolean)

    fun beat(id: String): Beat? = beats.firstOrNull { it.id == id }

    fun clampBpm(v: Double, fallback: Int): Int {
        val r = if (v.isFinite()) Math.round(v).toInt() else fallback
        return r.coerceIn(bpmMin, bpmMax)
    }

    /** Seconds from one step to the next (a step is 1/sub of a beat), same as the web scheduler. */
    fun stepSeconds(b: Beat, bpm: Double): Double = 60.0 / (clampBpm(bpm, b.bpm) * b.sub)

    /** Drum hits on a step, in drum-voice order, like the web beatHits(). */
    fun hits(b: Beat, step: Int): List<Hit> {
        val n = b.stepsPerBar
        val i = ((step % n) + n) % n
        return drums.voices.mapNotNull { v ->
            val ch = b.pat[v]?.getOrNull(i) ?: return@mapNotNull null
            val level = drums.levels[ch] ?: return@mapNotNull null
            Hit(v, level, ch == 'X')
        }
    }

    companion object {
        fun parse(text: String): SoundData {
            val root = JSONObject(text)
            require(root.optInt("version") == 1) { "sound.json: unsupported version" }
            val v = root.getJSONObject("voices")
            val presets = v.getJSONObject("presets")
            val voices = presets.keys().asSequence().associateWith { id ->
                val p = presets.getJSONObject(id)
                val oscs = p.getJSONArray("oscs").let { a ->
                    (0 until a.length()).map { i ->
                        val o = a.getJSONObject(i)
                        Osc(o.getString("type"), o.optDouble("detune", 0.0), o.optDouble("level", 0.0), o.optDouble("mul", 1.0))
                    }
                }
                val f = p.getJSONObject("filter")
                val env = p.getJSONObject("env")
                val pts = env.getJSONArray("points").let { a ->
                    (0 until a.length()).map { i -> a.getJSONArray(i).let { doubleArrayOf(it.getDouble(0), it.getDouble(1)) } }
                }
                Voice(
                    oscs, p.optBoolean("useProfileHarmonics", true),
                    Filter(f.getDouble("base"), f.getDouble("vel"), f.getDouble("sweep"), f.getDouble("sweepTime"), f.getDouble("minEnd"), f.getDouble("q")),
                    env.getDouble("attack"), pts, p.optBoolean("sustain", false),
                    p.optDouble("gainScale", 1.0), p.optDouble("release", 0.18), p.optDouble("stopPad", 0.04),
                )
            }
            val pr = root.getJSONObject("profiles")
            val profiles = pr.keys().asSequence().associateWith { id ->
                val p = pr.getJSONObject(id)
                val h = p.getJSONArray("harmonics")
                val c = p.getJSONObject("compressor")
                Profile(
                    p.getDouble("boostDb"), p.getDouble("boostEnd"), p.getDouble("shelfHz"),
                    DoubleArray(h.length()) { h.getDouble(it) }, p.optDouble("highpassHz", 0.0),
                    Compressor(c.getDouble("threshold"), c.getDouble("knee"), c.getDouble("ratio"), c.getDouble("attack"), c.getDouble("release")),
                    p.getDouble("peak"),
                )
            }
            val d = root.getJSONObject("drums")
            val env = d.optJSONObject("env") ?: JSONObject()
            val lv = d.getJSONObject("levels")
            val hits = d.getJSONObject("hits")
            val drums = Drums(
                d.getDouble("busGain"),
                d.getJSONArray("voices").let { a -> (0 until a.length()).map { a.getString(it) } },
                lv.keys().asSequence().associate { it[0] to lv.getDouble(it) },
                d.optLong("noiseSeed", 12345),
                env.optDouble("attack", 0.002), env.optDouble("floor", 0.0001), env.optDouble("stopPad", 0.03),
                hits.keys().asSequence().associateWith { k ->
                    hits.getJSONObject(k).getJSONArray("layers").let { a ->
                        (0 until a.length()).map { i ->
                            val o = a.getJSONObject(i)
                            Layer(o.getString("kind"), o.optString("type", "sine"), o.optString("filter", "lowpass"), o)
                        }
                    }
                },
            )
            val b = root.getJSONObject("beats")
            val pats = b.getJSONArray("patterns")
            val beats = (0 until pats.length()).map { i ->
                val o = pats.getJSONObject(i)
                val pat = o.getJSONObject("pat")
                Beat(o.getString("id"), o.getInt("bpm"), o.getInt("bar"), o.getInt("sub"),
                    pat.keys().asSequence().associateWith { pat.getString(it) })
            }
            return SoundData(voices, profiles, v.getString("default"), drums, beats, b.optInt("bpmMin", 40), b.optInt("bpmMax", 200))
        }
    }
}
