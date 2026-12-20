package expo.modules.audioroute

import com.k2fsa.sherpa.onnx.GeneratedAudio
import com.k2fsa.sherpa.onnx.GenerationConfig
import com.k2fsa.sherpa.onnx.OfflineTts
import com.k2fsa.sherpa.onnx.OfflineTtsConfig
import com.k2fsa.sherpa.onnx.OfflineTtsKokoroModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsSupertonicModelConfig
import com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.atomic.AtomicInteger

/**
 * Nova's voice made on the phone — Piper, Supertonic or Kokoro through sherpa-onnx — and
 * written straight into the same `Player` the server's audio used, so nothing
 * crosses the JavaScript bridge and the mute, echo tail and Stop behave as
 * they did.
 *
 * One worker thread, one queue of sentences: sentence N+1 is synthesised while
 * N plays, which is what lets Kokoro (slower than Piper by ~6×) keep up once
 * it has started.
 *
 * **Every synthesis holds `synth`.** A sherpa-onnx engine is not safe to use
 * from two threads at once, and a clash is a native crash, not an exception:
 * the warm-up's "Ready." was still being made (Kokoro takes seconds on an
 * older phone) when the first reply sentence reached the same engine, and the
 * app died mid-answer. Preview, speed test, warm-up and speech now take turns,
 * and an engine is only released under the same lock.
 *
 * `stop()` bumps a generation counter; the synthesis callback returns 0 on a
 * stale one, which is how sherpa-onnx is told to stop.
 */
class Speaker(private val player: () -> Player?) {
  /** One synthesiser as JavaScript describes it (`src/lib/voice/models.ts`). */
  data class Engine(
    val kind: String, // "kokoro" | "piper" | "supertonic"
    val dir: String,
    val model: String,
    val lexicon: String,
    val lang: String,
    val sid: Int,
    /** Kokoro comes out about half as loud as Piper; this evens them out. */
    val gain: Float,
    /** Supertonic's flow-matching steps: fewer is faster, more is cleaner. */
    val steps: Int = 4,
  ) {
    /**
     * What makes two engines one loaded model. Supertonic takes its language
     * per call, so English and Hindi share one copy; Kokoro fixes its language
     * when it loads, so each language is its own.
     */
    val key: String get() = if (kind == "supertonic") "$kind|$dir" else "$kind|$dir|$model|$lang|$lexicon"
  }

  private class Job(val text: String, val engine: Engine, val speed: Float, val generation: Int)

  private val queue = LinkedBlockingQueue<Job>()
  private val generation = AtomicInteger(0)
  private val loaded = HashMap<String, OfflineTts>()
  private val lastUsed = HashMap<String, Long>()
  private var worker: Thread? = null
  private val synth = Any()

  @Volatile private var running = false
  @Volatile private var voices: Map<String, Engine> = emptyMap()
  @Volatile private var speed = 1.0f

  fun start() {
    if (running) return
    running = true
    worker = Thread({ loop() }, "nova-speaker").also { it.start() }
  }

  /** Which engine speaks each language (`en`, `hi`), and how fast. Unused engines are freed. */
  fun configure(next: Map<String, Engine>, rate: Float) {
    voices = next
    speed = rate
    val keep = next.values.map { it.key }.toSet()
    synchronized(synth) {
      synchronized(loaded) {
        loaded.keys.filter { it !in keep }.forEach { key -> loaded.remove(key)?.release() }
      }
    }
  }

  fun configured(): Boolean = voices.isNotEmpty()

  /** Queue one sentence. A language with no engine of its own falls back to English. */
  fun speak(text: String, language: String) {
    val engine = voices[language] ?: voices["en"] ?: return
    player()?.hold(true)
    queue.offer(Job(text, engine, speed, generation.get()))
  }

  /** Everything queued and in synthesis is dropped, and the speaker falls silent now. */
  fun stop() {
    generation.incrementAndGet()
    queue.clear()
    player()?.hold(false)
    player()?.flush()
  }

  /**
   * Loads the English engine and synthesises a word, so the first real
   * sentence is not the slow one. Loading is the part that matters; the word
   * is skipped when a real sentence is already waiting, since it would only
   * make that sentence wait for a word nobody hears.
   */
  fun warm() {
    val engine = voices["en"] ?: return
    Thread({
      runCatching {
        synchronized(synth) {
          val tts = engineFor(engine)
          if (queue.isEmpty()) synthesize(tts, engine, "Ready.", 1.0f, samples { if (queue.isEmpty()) 1 else 0 })
        }
      }
    }, "nova-warm").start()
  }

  /**
   * How this phone does with an engine: time to the first audio and the
   * real-time factor, for a typical reply sentence. Blocking.
   */
  fun benchmark(engine: Engine, text: String, rate: Float): Map<String, Double> = synchronized(synth) {
    val loadStarted = System.nanoTime()
    val tts = engineFor(engine)
    val loadMs = (System.nanoTime() - loadStarted) / 1e6
    val started = System.nanoTime()
    var first = -1.0
    val audio = synthesize(
      tts,
      engine,
      text,
      rate,
      samples {
        if (first < 0) first = (System.nanoTime() - started) / 1e6
        1
      },
    )
    val elapsed = (System.nanoTime() - started) / 1e9
    val seconds = audio.samples.size.toDouble() / audio.sampleRate
    mapOf("firstMs" to first, "rtf" to elapsed / seconds, "seconds" to seconds, "loadMs" to loadMs)
  }

  /** One sentence, synthesised whole — for a preview through another player. Blocking. */
  fun render(engine: Engine, text: String): Pair<ByteArray, Int> = synchronized(synth) {
    val audio = synthesize(engineFor(engine), engine, text, speed, samples { 1 })
    pcm16(audio.samples, gainFor(engine, audio.samples)) to audio.sampleRate
  }

  /**
   * How loud to play a chunk. Piper and Kokoro come out at a steady level, so
   * a fixed gain evens them out. Supertonic does not: its flow matching starts
   * from noise, and the same sentence measured peaks from 0.33 to 1.57 across
   * runs — a fixed boost clipped some sentences and left others quiet. So each
   * of its sentences (one chunk, `maxNumSentences = 1`) is levelled to Piper's
   * loudness, never past a peak just under full scale.
   */
  private fun gainFor(engine: Engine, chunk: FloatArray): Float {
    if (engine.kind != "supertonic") return engine.gain
    var peak = 0f
    var sum = 0.0
    var voiced = 0
    for (sample in chunk) {
      val a = kotlin.math.abs(sample)
      if (a > peak) peak = a
      if (a > 0.01f) {
        sum += (sample * sample).toDouble()
        voiced++
      }
    }
    if (voiced == 0 || peak == 0f) return 1f
    val rms = kotlin.math.sqrt(sum / voiced).toFloat()
    return minOf(TARGET_RMS / rms, PEAK_CEILING / peak)
  }

  /**
   * One synthesis, whatever the engine. Supertonic is asked through a
   * `GenerationConfig` — its language and step count are per call, not per
   * model — and everything else through the plain callback call.
   */
  private fun synthesize(tts: OfflineTts, engine: Engine, text: String, rate: Float, callback: (FloatArray) -> Int): GeneratedAudio {
    if (engine.kind != "supertonic") return tts.generateWithCallback(text, engine.sid, rate, callback)
    val config = GenerationConfig(
      speed = rate,
      sid = engine.sid,
      numSteps = engine.steps,
      extra = mapOf("lang" to engine.lang.ifEmpty { "en" }),
    )
    return tts.generateWithConfigAndCallback(text, config, callback)
  }

  fun release() {
    running = false
    stop()
    worker?.interrupt()
    worker?.join(500)
    worker = null
    synchronized(synth) {
      synchronized(loaded) {
        loaded.values.forEach { it.release() }
        loaded.clear()
      }
    }
  }

  private fun loop() {
    while (running) {
      val job = try {
        queue.take()
      } catch (_: InterruptedException) {
        return
      }
      if (job.generation != generation.get()) continue
      runCatching {
        synchronized(synth) {
          if (job.generation != generation.get()) return@synchronized
          val tts = engineFor(job.engine)
          val rate = tts.sampleRate()
          synthesize(
            tts,
            job.engine,
            job.text,
            job.speed,
            samples { chunk ->
              if (job.generation != generation.get()) {
                0
              } else {
                player()?.write(pcm16(chunk, gainFor(job.engine, chunk)), rate)
                1
              }
            },
          )
        }
      }
      if (queue.isEmpty()) player()?.hold(false)
      synchronized(synth) { dropIdle() }
    }
  }

  private fun engineFor(engine: Engine): OfflineTts = synchronized(loaded) {
    lastUsed[engine.key] = System.currentTimeMillis()
    loaded.getOrPut(engine.key) { OfflineTts(null, configOf(engine)) }
  }

  /**
   * A second language's engine is a second copy of the model in memory — on a
   * phone with 3 GB that matters — so one idle for two minutes is let go.
   */
  private fun dropIdle() {
    val english = voices["en"]?.key
    val cutoff = System.currentTimeMillis() - IDLE_MS
    synchronized(loaded) {
      loaded.keys
        .filter { it != english && (lastUsed[it] ?: 0) < cutoff }
        .forEach { key -> loaded.remove(key)?.release() }
    }
  }

  private fun configOf(engine: Engine): OfflineTtsConfig {
    val dir = File(engine.dir)
    val tokens = File(dir, "tokens.txt").path
    val data = File(dir, "espeak-ng-data").path
    val model = when (engine.kind) {
      "supertonic" -> OfflineTtsModelConfig(
        supertonic = OfflineTtsSupertonicModelConfig(
          durationPredictor = File(dir, "duration_predictor.int8.onnx").path,
          textEncoder = File(dir, "text_encoder.int8.onnx").path,
          vectorEstimator = File(dir, "vector_estimator.int8.onnx").path,
          vocoder = File(dir, "vocoder.int8.onnx").path,
          ttsJson = File(dir, "tts.json").path,
          unicodeIndexer = File(dir, "unicode_indexer.bin").path,
          voiceStyle = File(dir, "voice.bin").path,
        ),
        numThreads = THREADS,
      )
      "kokoro" -> OfflineTtsModelConfig(
        kokoro = OfflineTtsKokoroModelConfig(
          model = File(dir, engine.model).path,
          voices = File(dir, "voices.bin").path,
          tokens = tokens,
          dataDir = data,
          lexicon = if (engine.lexicon.isEmpty()) "" else File(dir, engine.lexicon).path,
          lang = engine.lang,
        ),
        numThreads = THREADS,
      )
      else -> OfflineTtsModelConfig(
        vits = OfflineTtsVitsModelConfig(model = File(dir, engine.model).path, tokens = tokens, dataDir = data),
        numThreads = THREADS,
      )
    }
    return OfflineTtsConfig(model = model, maxNumSentences = 1)
  }

  /**
   * A synthesis callback sherpa-onnx can call.
   *
   * Its native code looks the callback's method up by exact signature —
   * `invoke([F)Ljava/lang/Integer;` — and a Kotlin lambda no longer has one:
   * current compilers turn it into an `invokedynamic` class with only the
   * erased `invoke(Object)`. The lookup failed inside native code, which
   * aborted the whole app on the first sentence Nova spoke (captured on a
   * Redmi Note 7 Pro, 2026-09-26). A real class, returning a boxed Int,
   * declares exactly the method the native side asks for.
   */
  private class SampleCallback(private val block: (FloatArray) -> Int) : (FloatArray) -> Int? {
    override fun invoke(chunk: FloatArray): Int? = block(chunk)
  }

  companion object {
    private const val IDLE_MS = 120_000L
    /** Piper's measured loudness (RMS of voiced samples), which the others are levelled to. */
    private const val TARGET_RMS = 0.14f
    private const val PEAK_CEILING = 0.95f

    @Suppress("UNCHECKED_CAST")
    private fun samples(block: (FloatArray) -> Int): (FloatArray) -> Int = SampleCallback(block) as (FloatArray) -> Int

    /**
     * One thread per *fast* core, two to four. ONNX splits each step evenly
     * across its threads and waits for the slowest, so a thread on a little
     * core holds the fast ones back: a Redmi Note 7 Pro is 2 × 2.0 GHz + 6 ×
     * 1.7 GHz, and the old rule (four on any eight-core phone) put half the
     * work on the slow cluster. Fast is within 10% of the quickest core.
     */
    val THREADS: Int = run {
      val speeds = (0 until Runtime.getRuntime().availableProcessors()).mapNotNull { cpu ->
        runCatching { java.io.File("/sys/devices/system/cpu/cpu$cpu/cpufreq/cpuinfo_max_freq").readText().trim().toLong() }.getOrNull()
      }
      val top = speeds.maxOrNull()
      if (top == null) 2 else speeds.count { it >= top * 0.9 }.coerceIn(2, 4)
    }

    fun pcm16(samples: FloatArray, gain: Float): ByteArray {
      val out = ByteArray(samples.size * 2)
      for (i in samples.indices) {
        val value = (samples[i] * gain).coerceIn(-1f, 1f)
        val s = (value * 32767f).toInt()
        out[2 * i] = (s and 0xFF).toByte()
        out[2 * i + 1] = ((s shr 8) and 0xFF).toByte()
      }
      return out
    }
  }
}
