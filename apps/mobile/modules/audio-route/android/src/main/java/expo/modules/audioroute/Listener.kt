package expo.modules.audioroute

import com.k2fsa.sherpa.onnx.EndpointConfig
import com.k2fsa.sherpa.onnx.EndpointRule
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineTransducerModelConfig
import com.k2fsa.sherpa.onnx.OnlineModelConfig
import com.k2fsa.sherpa.onnx.OnlineRecognizer
import com.k2fsa.sherpa.onnx.OnlineRecognizerConfig
import com.k2fsa.sherpa.onnx.OnlineStream
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Nova's ears on the phone: a streaming zipformer that turns the microphone
 * into words as they are spoken, and says when an utterance has ended.
 *
 * Fed from `Capture` — the one owner of the microphone; a second recorder on
 * the same source gets silence — through a queue, so decoding never holds up
 * the read loop. Words go to JavaScript as they change (`onPartial`) and once
 * complete (`onFinal`); nothing is uploaded.
 *
 * While Nova speaks JavaScript closes it (`setOpen(false)`), exactly as it
 * muted the socket's audio before: the echo canceller is good, not perfect,
 * and her own voice transcribed is a turn nobody asked for.
 *
 * Decoding and `release` share `lock`: releasing the native recogniser while
 * the loop is inside `decode` is a use-after-free, and voice off during a
 * sentence did exactly that.
 *
 * **Accurate hearing** (the operator, 2026-10-05: "Phonon-2"): with
 * `accurateDir` set, the zipformer still shows the words live and still
 * decides when the utterance has ended, but what is *sent* is a second read
 * of the whole utterance by NeMo parakeet-tdt-0.6b-v3 — the model Phonon-2
 * was retrained from. Phonon-2 itself ships only for MLX and its own packed
 * format, nothing sherpa-onnx loads; its base is a sherpa-onnx release asset.
 * Offline, so it reads the utterance's samples kept since the last reset;
 * if it fails or hears nothing, the zipformer's words are sent instead.
 */
class Listener(
  dir: String,
  /** Quiet after speech that ends an utterance, in seconds — the phone's "Pause before she answers". */
  val endSilence: Float,
  /** A parakeet-tdt model directory for the second, accurate read — or null for the zipformer alone. */
  val accurateDir: String?,
  private val onPartial: (String) -> Unit,
  private val onFinal: (String) -> Unit,
  private val onError: (String) -> Unit,
) {
  private val recognizer: OnlineRecognizer
  private var stream: OnlineStream
  private val queue = LinkedBlockingQueue<FloatArray>()
  private var worker: Thread? = null
  private var last = ""

  @Volatile private var running = false
  @Volatile private var open = true
  @Volatile private var resetPending = false
  private val lock = Any()
  private var released = false
  private val accurate: OfflineRecognizer? = accurateDir?.let { loadAccurate(File(it)) }
  /** The utterance so far, for the accurate read — only kept when there is one. */
  private val utterance = ArrayList<FloatArray>()
  private var utteranceSamples = 0

  init {
    val base = File(dir)
    val config = OnlineRecognizerConfig(
      featConfig = FeatureConfig(sampleRate = Capture.SAMPLE_RATE, featureDim = 80),
      modelConfig = OnlineModelConfig(
        transducer = OnlineTransducerModelConfig(
          encoder = File(base, "encoder.onnx").path,
          decoder = File(base, "decoder.onnx").path,
          joiner = File(base, "joiner.onnx").path,
        ),
        tokens = File(base, "tokens.txt").path,
        numThreads = 2,
        modelType = "zipformer2",
      ),
      endpointConfig = EndpointConfig(
        // Nothing said for a while: start afresh (no event — it was not an utterance).
        rule1 = EndpointRule(false, 2.4f, 0.0f),
        // Speech, then this much quiet: the utterance is over. It was a fixed
        // 0.6 s, and an ordinary breath mid-sentence is longer than that — she
        // answered half a sentence. The operator sets it (default 1.2 s);
        // clamped so a mangled setting can neither cut every word nor never end.
        rule2 = EndpointRule(true, endSilence.coerceIn(MIN_END_SILENCE, MAX_END_SILENCE), 0.0f),
        // A monologue is cut at twenty seconds, as the server's cap did.
        rule3 = EndpointRule(false, 0.0f, 20.0f),
      ),
      enableEndpoint = true,
    )
    recognizer = OnlineRecognizer(null, config)
    stream = recognizer.createStream()
  }

  fun start() {
    if (running) return
    running = true
    worker = Thread({ loop() }, "nova-listener").also { it.start() }
  }

  /** From the capture thread: one 20 ms frame. */
  fun accept(samples: FloatArray) {
    if (running && open) queue.offer(samples)
  }

  /** Closed while Nova speaks. Reopening starts a fresh utterance, so her echo is not its start. */
  fun setOpen(value: Boolean) {
    if (open == value) return
    open = value
    queue.clear()
    resetPending = true
  }

  fun release() {
    running = false
    worker?.interrupt()
    synchronized(lock) {
      if (released) return
      released = true
      stream.release()
      recognizer.release()
      accurate?.release()
    }
    worker = null
  }

  private fun loop() {
    while (running) {
      val samples = try {
        queue.poll(100, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        return
      }
      synchronized(lock) {
        if (!released) step(samples)
      }
    }
  }

  private fun step(samples: FloatArray?) {
    if (resetPending) {
      resetPending = false
      recognizer.reset(stream)
      clearUtterance()
      if (last.isNotEmpty()) onPartial("")
      last = ""
    }
    if (samples == null) return
    try {
      keep(samples)
      stream.acceptWaveform(samples, Capture.SAMPLE_RATE)
      while (recognizer.isReady(stream)) recognizer.decode(stream)
      val text = recognizer.getResult(stream).text.trim()
      if (text != last) {
        last = text
        onPartial(text)
      }
      if (recognizer.isEndpoint(stream)) {
        if (text.isNotEmpty()) {
          val better = reread()
          if (!better.isNullOrEmpty() && better != text) onPartial(better)
          onFinal(if (better.isNullOrEmpty()) text else better)
        }
        recognizer.reset(stream)
        clearUtterance()
        last = ""
      }
    } catch (error: Throwable) {
      onError("Listening failed: ${error.message}")
      recognizer.reset(stream)
      clearUtterance()
      last = ""
    }
  }

  private fun keep(samples: FloatArray) {
    if (accurate == null) return
    // Past the cap the oldest audio goes: the zipformer cuts a monologue at 20 s anyway.
    while (utteranceSamples + samples.size > MAX_UTTERANCE_SAMPLES && utterance.isNotEmpty()) {
      utteranceSamples -= utterance.removeAt(0).size
    }
    utterance.add(samples)
    utteranceSamples += samples.size
  }

  private fun clearUtterance() {
    utterance.clear()
    utteranceSamples = 0
  }

  /** The whole utterance, read again by parakeet. Null when there is no accurate model or it failed. */
  private fun reread(): String? {
    val model = accurate ?: return null
    if (utteranceSamples == 0) return null
    val audio = FloatArray(utteranceSamples)
    var at = 0
    for (chunk in utterance) {
      chunk.copyInto(audio, at)
      at += chunk.size
    }
    return try {
      val offline = model.createStream()
      try {
        offline.acceptWaveform(audio, Capture.SAMPLE_RATE)
        model.decode(offline)
        model.getResult(offline).text.trim()
      } finally {
        offline.release()
      }
    } catch (error: Throwable) {
      onError("Accurate hearing failed, using the live words: ${error.message}")
      null
    }
  }

  /** parakeet-tdt as sherpa-onnx ships it — `encoder*.onnx`, `decoder*`, `joiner*`, int8 or not. */
  private fun loadAccurate(base: File): OfflineRecognizer {
    fun part(name: String): String =
      (base.listFiles() ?: emptyArray()).filter { it.name.startsWith(name) && it.name.endsWith(".onnx") }
        .minByOrNull { if (it.name.contains("int8")) 0 else 1 }?.path
        ?: throw IllegalStateException("The accurate hearing model has no $name file in ${base.path}")
    val config = OfflineRecognizerConfig(
      featConfig = FeatureConfig(sampleRate = Capture.SAMPLE_RATE, featureDim = 128),
      modelConfig = OfflineModelConfig(
        transducer = OfflineTransducerModelConfig(encoder = part("encoder"), decoder = part("decoder"), joiner = part("joiner")),
        tokens = File(base, "tokens.txt").path,
        numThreads = 2,
        modelType = "nemo_transducer",
      ),
    )
    return OfflineRecognizer(null, config)
  }

  companion object {
    const val MIN_END_SILENCE = 0.5f
    const val MAX_END_SILENCE = 4.0f
    /** 30 s at 16 kHz — past the zipformer's own 20 s cut. */
    const val MAX_UTTERANCE_SAMPLES = 30 * 16_000
  }
}
