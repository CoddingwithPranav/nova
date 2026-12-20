package expo.modules.audioroute

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor

/**
 * The microphone as 20 ms PCM16 frames at 16 kHz, fed straight to the
 * on-device recogniser — Nova hears only on the phone (ADR 0040), so audio
 * never crosses the bridge or leaves the device.
 *
 * VOICE_COMMUNICATION is the source for two reasons: it is the one that
 * follows the communication device onto a Bluetooth headset's microphone, and
 * it is the one the platform attaches its echo canceller to — the phone's own
 * speaker is the loudest thing near its microphone while Nova talks.
 *
 * The recogniser decides when an utterance ends; this only hands over audio,
 * and a level for the orb.
 */
class Capture(
  private val onError: (String) -> Unit,
  /** The microphone's loudness, ~12 times a second. */
  private val onLevel: (Double) -> Unit = {},
) {
  /** The on-device recogniser; frames arriving before it is loaded are dropped. */
  @Volatile var listener: Listener? = null

  private var record: AudioRecord? = null
  private var thread: Thread? = null
  private val effects = mutableListOf<android.media.audiofx.AudioEffect>()

  @Volatile private var running = false
  private var levelEnergy = 0.0
  private var levelFrames = 0

  @SuppressLint("MissingPermission") // RECORD_AUDIO is asked for in JS before start.
  fun start() {
    if (running) return
    val minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
    val recorder = AudioRecord(
      MediaRecorder.AudioSource.VOICE_COMMUNICATION,
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
      maxOf(minimum, FRAME_BYTES * 8),
    )
    if (recorder.state != AudioRecord.STATE_INITIALIZED) {
      recorder.release()
      onError("The microphone could not be opened.")
      return
    }
    attachEffects(recorder.audioSessionId)
    record = recorder
    running = true
    recorder.startRecording()

    thread = Thread({
      val frame = ByteArray(FRAME_BYTES)
      while (running) {
        var filled = 0
        while (running && filled < FRAME_BYTES) {
          val read = recorder.read(frame, filled, FRAME_BYTES - filled)
          if (read < 0) {
            running = false
            onError("The microphone stopped ($read).")
            break
          }
          filled += read
        }
        if (filled != FRAME_BYTES) continue
        val ears = listener ?: continue
        val samples = FloatArray(FRAME_BYTES / 2)
        var energy = 0.0
        for (i in samples.indices) {
          val value = ((frame[2 * i + 1].toInt() shl 8) or (frame[2 * i].toInt() and 0xFF)).toShort() / 32768f
          samples[i] = value
          energy += value * value
        }
        ears.accept(samples)
        levelEnergy += energy / samples.size
        if (++levelFrames == LEVEL_EVERY) {
          onLevel(Math.sqrt(levelEnergy / levelFrames))
          levelEnergy = 0.0
          levelFrames = 0
        }
      }
    }, "nova-capture").also { it.start() }
  }

  fun stop() {
    running = false
    thread?.join(500)
    thread = null
    record?.let {
      runCatching { it.stop() }
      it.release()
    }
    record = null
    effects.forEach { runCatching { it.release() } }
    effects.clear()
  }

  private fun attachEffects(session: Int) {
    if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(session)?.let { it.enabled = true; effects += it }
    if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(session)?.let { it.enabled = true; effects += it }
    if (AutomaticGainControl.isAvailable()) AutomaticGainControl.create(session)?.let { it.enabled = true; effects += it }
  }

  companion object {
    const val SAMPLE_RATE = 16_000
    /** 320 samples × 2 bytes. */
    const val FRAME_BYTES = 640
    /** Frames per level event: 80 ms, fast enough for the orb, few enough for the bridge. */
    const val LEVEL_EVERY = 4
  }
}
