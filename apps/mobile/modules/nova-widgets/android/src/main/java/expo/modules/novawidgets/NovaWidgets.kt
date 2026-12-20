package expo.modules.novawidgets

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.RemoteViews
import java.io.File
import java.io.FileOutputStream
import java.time.Duration
import java.time.Instant

/**
 * Draws and pushes the animated widgets.
 *
 * Each widget gets its frames rendered at its own size, written as PNGs the
 * launcher reads by URI (`WidgetFramesProvider`), and a layout whose
 * `ViewFlipper` flips through them on the launcher's own timer — the widget
 * keeps moving with the app closed and nothing of ours running.
 */
object NovaWidgets {
  /** Frames are rendered no larger than this: a launcher holds every frame decoded. */
  private const val ORB_MAX_PX = 300
  private const val BRAIN_MAX_W = 460
  private const val BRAIN_MAX_H = 240

  private val ORB_IDS = (0 until Frames.ORB_FRAMES).map { R.id::class.java.getField("nova_orb_f$it").getInt(null) }
  private val BRAIN_IDS = (0 until Frames.BRAIN_FRAMES).map { R.id::class.java.getField("nova_brain_f$it").getInt(null) }

  fun framesDir(context: Context): File = File(context.filesDir, "nova-widgets").also { it.mkdirs() }

  /**
   * Nova widgets on every home screen, redrawn from the saved state. `orbOnly`
   * is a voice-state change: only the orb's frame set changes, and redrawing
   * the brain for it was work done on every word she spoke.
   */
  @Synchronized
  fun updateAll(context: Context, orbOnly: Boolean = false) {
    val manager = AppWidgetManager.getInstance(context)
    val state = WidgetState.load(context)
    for (id in manager.getAppWidgetIds(ComponentName(context, NovaOrbWidget::class.java))) {
      runCatching { manager.updateAppWidget(id, orb(context, manager.getAppWidgetOptions(id), id, state)) }
    }
    if (orbOnly) return
    for (id in manager.getAppWidgetIds(ComponentName(context, NovaBrainWidget::class.java))) {
      runCatching { manager.updateAppWidget(id, brain(context, manager.getAppWidgetOptions(id), id, state)) }
    }
  }

  // ── Frames captured from the app's own scenes ──────────────────────────
  //
  // The app records its three.js orb and brain in a hidden WebView — the web's
  // exact scenes — and hands the frames over here. Until it has, the widgets
  // draw the Kotlin fallback in `Frames`.

  private const val CAPTURE_PREFS = "nova.widgets.capture"

  /** One recorded frame, written under the set's pending version. */
  fun saveFrame(context: Context, set: String, version: Long, index: Int, png: ByteArray) {
    File(framesDir(context), "cap-$set-$version-$index.png").writeBytes(png)
  }

  /** A set is complete: it replaces the one before it, and the widgets show it. */
  fun framesDone(context: Context, set: String, version: Long, count: Int) {
    val prefs = context.getSharedPreferences(CAPTURE_PREFS, Context.MODE_PRIVATE)
    prefs.edit().putLong("$set.version", version).putInt("$set.count", count).apply()
    framesDir(context).listFiles()?.forEach { file ->
      if (file.name.startsWith("cap-$set-") && !file.name.startsWith("cap-$set-$version-")) file.delete()
    }
    updateAll(context)
  }

  /** The captured frames of a set, or null while there are not enough of them. */
  private fun captured(context: Context, set: String, needed: Int): List<Uri>? {
    val prefs = context.getSharedPreferences(CAPTURE_PREFS, Context.MODE_PRIVATE)
    val version = prefs.getLong("$set.version", 0L)
    val count = prefs.getInt("$set.count", 0)
    if (version == 0L || count < needed) return null
    val uris = (0 until needed).map { index ->
      // Evenly through the recorded loop when it has more frames than slots.
      val source = index * count / needed
      val file = File(framesDir(context), "cap-$set-$version-$source.png")
      if (!file.exists()) return null
      uriOf(context, file.name)
    }
    return uris
  }

  private fun uriOf(context: Context, name: String): Uri = Uri.parse("content://${context.packageName}.novawidgetframes/$name")

  fun update(context: Context, ids: IntArray, orb: Boolean) {
    val manager = AppWidgetManager.getInstance(context)
    val state = WidgetState.load(context)
    for (id in ids) {
      runCatching {
        val options = manager.getAppWidgetOptions(id)
        manager.updateAppWidget(id, if (orb) orb(context, options, id, state) else brain(context, options, id, state))
      }
    }
  }

  private fun sizeOf(context: Context, options: Bundle?, fallbackW: Int, fallbackH: Int): Pair<Int, Int> {
    val density = context.resources.displayMetrics.density
    // Portrait: the narrow width and the tall height.
    val w = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)?.takeIf { it > 0 } ?: fallbackW
    val h = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT)?.takeIf { it > 0 } ?: fallbackH
    return (w * density).toInt() to (h * density).toInt()
  }

  private fun orb(context: Context, options: Bundle?, id: Int, state: WidgetState): RemoteViews {
    val (w, h) = sizeOf(context, options, 110, 110)
    val density = context.resources.displayMetrics.density
    val side = minOf(ORB_MAX_PX, minOf(w, h - (40 * density).toInt())).coerceAtLeast(64)
    val look = if (state.approvals > 0 && state.orb == "idle") "waiting" else state.orb
    val version = System.currentTimeMillis()
    val views = RemoteViews(context.packageName, R.layout.nova_orb_widget)
    val recorded = captured(context, if (look == "idle" || look == "waiting") "orb-idle" else "orb-active", ORB_IDS.size)
    // The recorded scene sits on the scenes' own ground, so the card wears it too.
    val ground = if (recorded != null) state.colors.copy(panel = state.colors.ink) else state.colors
    views.setImageViewUri(R.id.nova_bg, write(context, "w$id-bg", version, Frames.background(w, h, ground, 24 * density)))
    clearOld(context, id, version)
    for ((i, viewId) in ORB_IDS.withIndex()) {
      val uri = recorded?.get(i) ?: write(context, "w$id-orb-$i", version, Frames.orb(side, state.colors, look, i.toFloat() / Frames.ORB_FRAMES))
      views.setImageViewUri(viewId, uri)
    }
    val title = when {
      !state.signedIn -> "Sign in to your lab"
      state.orb == "listening" -> "Listening…"
      state.orb == "speaking" -> "Speaking"
      state.orb == "thinking" -> "Thinking"
      else -> "Tap to talk"
    }
    views.setInt(R.id.nova_flipper, "setFlipInterval", state.orbInterval)
    views.setTextViewText(R.id.nova_title, title)
    views.setTextColor(R.id.nova_title, state.colors.text)
    if (state.signedIn && state.approvals > 0) {
      views.setViewVisibility(R.id.nova_sub, View.VISIBLE)
      views.setTextViewText(R.id.nova_sub, "${state.approvals} review${if (state.approvals == 1) "" else "s"} waiting")
      views.setTextColor(R.id.nova_sub, state.colors.waiting)
      views.setOnClickPendingIntent(R.id.nova_sub, open(context, "homelab://review", 2))
    } else {
      views.setViewVisibility(R.id.nova_sub, View.GONE)
    }
    views.setOnClickPendingIntent(R.id.nova_root, open(context, if (state.signedIn) "homelab://?talk=1" else "homelab://connect", 1))
    return views
  }

  private fun brain(context: Context, options: Bundle?, id: Int, state: WidgetState): RemoteViews {
    val (w, h) = sizeOf(context, options, 250, 110)
    val density = context.resources.displayMetrics.density
    val drawW = minOf(BRAIN_MAX_W, w - (28 * density).toInt()).coerceAtLeast(64)
    val drawH = minOf(BRAIN_MAX_H, h - (56 * density).toInt()).coerceAtLeast(48)
    val version = System.currentTimeMillis()
    val views = RemoteViews(context.packageName, R.layout.nova_brain_widget)
    val recorded = captured(context, "brain", BRAIN_IDS.size)
    val ground = if (recorded != null) state.colors.copy(panel = state.colors.ink) else state.colors
    views.setImageViewUri(R.id.nova_bg, write(context, "w$id-bg", version, Frames.background(w, h, ground, 24 * density)))
    clearOld(context, id, version)
    for ((i, viewId) in BRAIN_IDS.withIndex()) {
      val uri = recorded?.get(i)
        ?: write(context, "w$id-brain-$i", version, Frames.brain(drawW, drawH, state.colors, state.nodes, state.edges, i.toFloat() / Frames.BRAIN_FRAMES))
      views.setImageViewUri(viewId, uri)
    }
    views.setInt(R.id.nova_flipper, "setFlipInterval", state.brainInterval)
    views.setTextViewText(R.id.nova_title, "Nova's brain")
    views.setTextColor(R.id.nova_title, state.colors.text)
    views.setTextViewText(R.id.nova_age, ago(state.at))
    views.setTextColor(R.id.nova_age, state.colors.textFaint)
    val (facts, tools, docs) = state.counts
    views.setTextViewText(
      R.id.nova_sub,
      when {
        !state.signedIn -> "Sign in to your lab"
        state.nodes.isEmpty() -> "Open Nova to load her memory"
        else -> "$facts memories · $tools tools · $docs docs"
      },
    )
    views.setTextColor(R.id.nova_sub, state.colors.textDim)
    views.setOnClickPendingIntent(R.id.nova_root, open(context, if (state.signedIn) "homelab://?brain=1" else "homelab://connect", 3))
    return views
  }

  /**
   * One frame to a file, and the URI the launcher reads it by. The version in
   * the name makes each redraw a new URI: launchers cache an image by its URI,
   * and an unchanged one would keep showing the old frame.
   */
  private fun write(context: Context, name: String, version: Long, bitmap: Bitmap): Uri {
    val file = File(framesDir(context), "$name-$version.png")
    FileOutputStream(file).use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    bitmap.recycle()
    return uriOf(context, file.name)
  }

  /**
   * Drops this widget's older frames, keeping the ones being written now *and*
   * the set before them: two updates a moment apart meant the launcher was
   * still loading the first when the second deleted its files, and the frame
   * came up blank ("Unable to open content", seen on a Redmi's launcher).
   */
  private fun clearOld(context: Context, id: Int, version: Long) {
    val prefs = context.getSharedPreferences("nova.widgets.versions", Context.MODE_PRIVATE)
    val previous = prefs.getLong("w$id", 0L)
    prefs.edit().putLong("w$id", version).apply()
    framesDir(context).listFiles()?.forEach { file ->
      val keep = file.name.endsWith("-$version.png") || (previous != 0L && file.name.endsWith("-$previous.png"))
      if (file.name.startsWith("w$id-") && !keep) file.delete()
    }
  }

  private fun open(context: Context, uri: String, code: Int): PendingIntent {
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(uri)).setPackage(context.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    return PendingIntent.getActivity(context, code, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  }

  private fun ago(at: String?): String {
    if (at == null) return ""
    val minutes = runCatching { Duration.between(Instant.parse(at), Instant.now()).toMinutes() }.getOrNull() ?: return ""
    return when {
      minutes < 1 -> "just now"
      minutes < 60 -> "${minutes}m ago"
      minutes < 60 * 24 -> "${minutes / 60}h ago"
      else -> "${minutes / (60 * 24)}d ago"
    }
  }
}
