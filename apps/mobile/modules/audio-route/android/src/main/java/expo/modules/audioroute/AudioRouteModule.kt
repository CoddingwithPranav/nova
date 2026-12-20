package expo.modules.audioroute

import android.content.Context
import android.media.session.MediaSession
import android.content.Intent
import android.view.KeyEvent
import android.media.AudioAttributes
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Nova's ears and voice on Android, and which headset they use.
 *
 * JavaScript owns the conversation — the socket and the turn — and this owns
 * what JavaScript cannot: a call-mode audio route onto a Bluetooth headset, a
 * microphone that survives the screen going off, the on-device recogniser and
 * synthesiser (sherpa-onnx), a speaker stream on the same route, and the
 * headset's button. Nova speaks and hears only here (ADR 0040), and audio
 * never crosses the bridge.
 */
class AudioRouteModule : Module() {
  private var routes: Routes? = null
  private var capture: Capture? = null
  private var player: Player? = null
  private var session: MediaSession? = null
  private var models: Models? = null
  private var listener: Listener? = null
  /** Lives with the module, not voice mode: Settings previews and speed tests use it too. */
  private val speaker = Speaker { player }
  /** A Settings preview plays as media, on the speaker, whether or not voice is on. */
  private var previewPlayer: Player? = null

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("AudioRoute")

    Events(
      "onRoutesChanged", "onSpeaking", "onMediaButton", "onError", "onNotificationAction",
      "onPartial", "onFinal", "onLevel", "onModelProgress",
    )

    OnCreate {
      models = Models(context)
      speaker.start()
      routes = Routes(context) { sendEvent("onRoutesChanged", mapOf("routes" to (routes?.list() ?: emptyList()))) }
        .also { it.watch() }
    }

    OnDestroy {
      stopVoice()
      routes?.unwatch()
      routes = null
      speaker.release()
      previewPlayer?.stop()
      previewPlayer = null
    }

    Function("listRoutes") {
      routes?.list() ?: emptyList<Map<String, Any>>()
    }

    Function("setRoute") { id: String? ->
      routes?.select(id) ?: false
    }

    /** Call mode, the foreground service, the microphone, the speaker and the button. */
    Function("startVoice") {
      if (capture != null) return@Function true
      // The notification's Stop and End voice buttons, as JavaScript events.
      VoiceService.onAction = { action -> sendEvent("onNotificationAction", mapOf("action" to action)) }
      VoiceService.start(context)
      routes?.begin()
      player = Player(onSpeaking = { speaking -> sendEvent("onSpeaking", mapOf("speaking" to speaking)) }).also { it.start() }
      capture = Capture(
        onError = { message -> sendEvent("onError", mapOf("message" to message)) },
        onLevel = { rms -> sendEvent("onLevel", mapOf("rms" to rms)) },
      ).also {
        it.listener = listener
        it.start()
      }
      session = headsetButton()
      true
    }

    Function("stopVoice") {
      stopVoice()
    }

    /** What the ongoing notification says — her state, readable from the lock screen. */
    Function("updateVoiceNotification") { title: String, text: String, speaking: Boolean ->
      if (capture != null) VoiceService.update(context, title, text, speaking)
    }

    Function("playFlush") {
      player?.flush()
    }

    // ---- On-device models ----------------------------------------------

    Function("modelsRoot") { models?.root?.path ?: "" }

    Function("modelsInstalled") { models?.installed() ?: emptyList<String>() }

    Function("removeModel") { id: String -> models?.remove(id) }

    /** Download, check and unpack one model; progress arrives as `onModelProgress`. */
    AsyncFunction("downloadModel") { id: String, url: String, sha256: String, promise: Promise ->
      val store = models ?: return@AsyncFunction promise.reject("E_MODELS", "Models are unavailable", null)
      Thread({
        try {
          store.download(id, url, sha256) { fraction -> sendEvent("onModelProgress", mapOf("id" to id, "fraction" to fraction)) }
          promise.resolve(true)
        } catch (error: Throwable) {
          promise.reject("E_DOWNLOAD", error.message ?: "The download failed", error)
        }
      }, "nova-model-$id").start()
    }

    // ---- Speaking on the phone -----------------------------------------

    /** Which engine speaks English and Hindi, and how fast. `{}` turns the phone's voice off. */
    Function("configureSpeech") { voices: Map<String, Map<String, Any?>>, speed: Double ->
      speaker.configure(voices.mapValues { (_, spec) -> engineOf(spec) }, speed.toFloat())
    }

    Function("speak") { text: String, language: String ->
      speaker.speak(text, language)
    }

    Function("stopSpeaking") {
      speaker.stop()
    }

    Function("warmSpeech") {
      speaker.warm()
    }

    /** Time to first audio and real-time factor for one engine on this phone. */
    AsyncFunction("benchmarkSpeech") { spec: Map<String, Any?>, text: String, speed: Double, promise: Promise ->
      Thread({
        try {
          promise.resolve(speaker.benchmark(engineOf(spec), text, speed.toFloat()))
        } catch (error: Throwable) {
          promise.reject("E_BENCHMARK", error.message ?: "The speed test failed", error)
        }
      }, "nova-benchmark").start()
    }

    /** One sentence in a voice, out of the speaker — Settings' preview, with no network. */
    AsyncFunction("previewSpeech") { spec: Map<String, Any?>, text: String, promise: Promise ->
      Thread({
        try {
          val (pcm, rate) = speaker.render(engineOf(spec), text)
          val out = previewPlayer ?: Player({}, AudioAttributes.USAGE_MEDIA).also { it.start(); previewPlayer = it }
          out.flush()
          out.write(pcm, rate)
          promise.resolve(true)
        } catch (error: Throwable) {
          promise.reject("E_PREVIEW", error.message ?: "The preview failed", error)
        }
      }, "nova-preview").start()
    }

    Function("stopPreview") {
      previewPlayer?.flush()
    }

    // ---- Hearing on the phone ------------------------------------------

    /**
     * Load the recogniser from a model directory and hear through it from now on; `endSilence` ends an
     * utterance; `accurateDir`, when given, is parakeet's directory for a second read of each utterance.
     */
    AsyncFunction("startListening") { dir: String, endSilence: Double, accurateDir: String?, promise: Promise ->
      Thread({
        try {
          // A changed pause or model needs a new recogniser: both are fixed at construction.
          val current = listener
          if (current != null && (current.endSilence != endSilence.toFloat() || current.accurateDir != accurateDir)) {
            capture?.listener = null
            current.release()
            listener = null
          }
          if (listener == null) {
            listener = Listener(
              dir,
              endSilence.toFloat(),
              accurateDir,
              onPartial = { text -> sendEvent("onPartial", mapOf("text" to text)) },
              onFinal = { text -> sendEvent("onFinal", mapOf("text" to text)) },
              onError = { message -> sendEvent("onError", mapOf("message" to message)) },
            ).also { it.start() }
          }
          capture?.listener = listener
          promise.resolve(true)
        } catch (error: Throwable) {
          promise.reject("E_LISTEN", error.message ?: "The recogniser could not be loaded", error)
        }
      }, "nova-listen-load").start()
    }

    /** Back to sending frames to JavaScript (the server hears). */
    Function("stopListening") {
      capture?.listener = null
      listener?.release()
      listener = null
    }

    /** Closed while Nova speaks. */
    Function("setListening") { open: Boolean ->
      listener?.setOpen(open)
    }
  }

  private fun engineOf(spec: Map<String, Any?>): Speaker.Engine = Speaker.Engine(
    kind = spec["kind"] as? String ?: "piper",
    dir = spec["dir"] as? String ?: "",
    model = spec["model"] as? String ?: "",
    lexicon = spec["lexicon"] as? String ?: "",
    lang = spec["lang"] as? String ?: "",
    sid = (spec["sid"] as? Number)?.toInt() ?: 0,
    gain = (spec["gain"] as? Number)?.toFloat() ?: 1f,
    steps = (spec["steps"] as? Number)?.toInt() ?: 4,
  )

  private fun stopVoice() {
    speaker.stop()
    capture?.stop()
    capture = null
    listener?.release()
    listener = null
    player?.stop()
    player = null
    session?.release()
    session = null
    routes?.end()
    VoiceService.onAction = null
    runCatching { VoiceService.stop(context) }
  }

  /**
   * One press of the headset's button — talk, or stop Nova mid-sentence.
   * JavaScript decides which; a headset that sends play/pause instead of
   * the hook key means the same thing.
   */
  private fun headsetButton(): MediaSession {
    val media = MediaSession(context, "nova-voice")
    media.setCallback(object : MediaSession.Callback() {
      override fun onMediaButtonEvent(mediaButtonIntent: Intent): Boolean {
        @Suppress("DEPRECATION")
        val event = mediaButtonIntent.getParcelableExtra<KeyEvent>(Intent.EXTRA_KEY_EVENT) ?: return false
        if (event.action != KeyEvent.ACTION_UP) return true
        return when (event.keyCode) {
          KeyEvent.KEYCODE_HEADSETHOOK,
          KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE,
          KeyEvent.KEYCODE_MEDIA_PLAY,
          KeyEvent.KEYCODE_MEDIA_PAUSE -> {
            sendEvent("onMediaButton", mapOf("key" to event.keyCode))
            true
          }
          else -> false
        }
      }
    })
    media.isActive = true
    return media
  }
}
