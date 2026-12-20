package expo.modules.novawidgets

import android.graphics.Bitmap
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.DashPathEffect
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * The widgets' animation, drawn as frames.
 *
 * A widget runs in the launcher's process, where no WebGL and no code of ours
 * runs — so the web's live scenes cannot be embedded. What a launcher *does*
 * run is a `ViewFlipper`, flipping on its own timer through images it was
 * given. These are those images: a loop that returns to its first frame, so
 * the flip reads as continuous motion.
 */
object Frames {
  const val ORB_FRAMES = 72
  const val BRAIN_FRAMES = 36

  private fun alpha(color: Int, a: Float): Int =
    Color.argb((a.coerceIn(0f, 1f) * 255).toInt(), Color.red(color), Color.green(color), Color.blue(color))

  /** The panel behind everything: a rounded card in the theme's colours. */
  fun background(width: Int, height: Int, colors: WidgetState.Colors, radius: Float): Bitmap {
    val bitmap = Bitmap.createBitmap(max(1, width), max(1, height), Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    val rect = RectF(1f, 1f, width - 1f, height - 1f)
    paint.color = colors.panel
    canvas.drawRoundRect(rect, radius, radius, paint)
    paint.style = Paint.Style.STROKE
    paint.strokeWidth = 2f
    paint.color = colors.line
    canvas.drawRoundRect(rect, radius, radius, paint)
    return bitmap
  }

  /**
   * One frame of the orb, `t` from 0 to 1 around the loop: a breathing core,
   * two rings turning opposite ways, particles orbiting on a tilted ring (in
   * front of the core on one side, behind it on the other), and — while she is
   * doing something — a sweeping arc. Speaking breathes twice as fast.
   */
  fun orb(size: Int, colors: WidgetState.Colors, state: String, t: Float): Bitmap {
    val s = max(1, size)
    val bitmap = Bitmap.createBitmap(s, s, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    val c = s / 2f
    val tau = (2 * PI).toFloat()
    val accent = if (state == "waiting") colors.waiting else colors.signal
    val beats = when (state) {
      "speaking" -> 2
      "listening", "thinking" -> 1
      else -> 1
    }
    val depth = when (state) {
      "speaking" -> 0.10f
      "listening" -> 0.07f
      else -> 0.04f
    }
    val breath = sin(tau * t * beats)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)

    // Glow.
    val glowR = c * (0.92f + 0.06f * breath)
    paint.shader = RadialGradient(c, c, glowR, intArrayOf(alpha(accent, 0.55f), alpha(accent, 0.14f), alpha(accent, 0f)), floatArrayOf(0f, 0.55f, 1f), Shader.TileMode.CLAMP)
    canvas.drawCircle(c, c, glowR, paint)
    paint.shader = null

    // Particles behind the core.
    drawParticles(canvas, c, s, colors, accent, t, behind = true)

    // Rings, turning opposite ways.
    paint.style = Paint.Style.STROKE
    val r1 = s * 0.36f
    paint.strokeWidth = s * 0.008f
    paint.color = alpha(accent, 0.45f)
    paint.pathEffect = DashPathEffect(floatArrayOf(s * 0.05f, s * 0.025f), t * 2 * PI.toFloat() * r1)
    canvas.drawCircle(c, c, r1, paint)
    val r2 = s * 0.30f
    paint.strokeWidth = s * 0.006f
    paint.color = alpha(accent, 0.28f)
    paint.pathEffect = DashPathEffect(floatArrayOf(s * 0.015f, s * 0.03f), -t * 2 * PI.toFloat() * r2)
    canvas.drawCircle(c, c, r2, paint)
    paint.pathEffect = null

    // The sweep, while she is at work.
    if (state != "idle") {
      paint.strokeWidth = s * 0.022f
      paint.strokeCap = Paint.Cap.ROUND
      paint.color = accent
      val r3 = s * 0.43f
      canvas.drawArc(RectF(c - r3, c - r3, c + r3, c + r3), 360f * t - 90f, 70f, false, paint)
    }
    paint.style = Paint.Style.FILL

    // The core, breathing.
    val coreR = s * 0.2f * (1f + depth * breath)
    paint.shader = RadialGradient(
      c - coreR * 0.3f, c - coreR * 0.35f, coreR * 1.4f,
      intArrayOf(alpha(colors.text, 0.95f), accent, colors.signalDim),
      floatArrayOf(0f, 0.45f, 1f),
      Shader.TileMode.CLAMP,
    )
    canvas.drawCircle(c, c, coreR, paint)
    paint.shader = null

    // Particles in front.
    drawParticles(canvas, c, s, colors, accent, t, behind = false)
    return bitmap
  }

  private fun drawParticles(canvas: Canvas, c: Float, s: Int, colors: WidgetState.Colors, accent: Int, t: Float, behind: Boolean) {
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    val count = 18
    val radius = s * 0.33f
    for (k in 0 until count) {
      val a = (2 * PI * (k.toFloat() / count + t)).toFloat()
      val depth = sin(a) // -1 behind, 1 in front
      if ((depth < 0) != behind) continue
      val x = c + radius * cos(a)
      val y = c + radius * 0.32f * depth - s * 0.02f * cos(a)
      val near = (depth + 1f) / 2f
      paint.color = alpha(if (k % 3 == 0) colors.text else accent, 0.35f + 0.6f * near)
      canvas.drawCircle(x, y, s * (0.008f + 0.012f * near), paint)
    }
  }

  /**
   * One frame of the brain turning: every neuron at its stored 3D position,
   * rotated about the vertical axis by `t` of a full turn, seen from a fixed
   * tilt with perspective, drawn back to front — nearer points larger and
   * brighter, as the web's brain does.
   */
  fun brain(width: Int, height: Int, colors: WidgetState.Colors, nodes: List<WidgetState.Node>, edges: List<Pair<Int, Int>>, t: Float): Bitmap {
    val w = max(1, width)
    val h = max(1, height)
    val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    if (nodes.isEmpty()) return bitmap
    val canvas = Canvas(bitmap)

    // Centre the cloud and scale it to fit whatever way it faces.
    val cx0 = nodes.map { it.x }.average().toFloat()
    val cy0 = nodes.map { it.y }.average().toFloat()
    val cz0 = nodes.map { it.z }.average().toFloat()
    var reach = 0f
    for (n in nodes) reach = max(reach, sqrt((n.x - cx0) * (n.x - cx0) + (n.y - cy0) * (n.y - cy0) + (n.z - cz0) * (n.z - cz0)))
    if (reach == 0f) reach = 1f

    val theta = (2 * PI * t).toFloat()
    val tilt = 0.35f
    val camera = 3.2f
    val scale = min(w, h) * 0.44f
    val px = FloatArray(nodes.size)
    val py = FloatArray(nodes.size)
    val pz = FloatArray(nodes.size)
    for ((i, n) in nodes.withIndex()) {
      val x = (n.x - cx0) / reach
      val y = (n.y - cy0) / reach
      val z = (n.z - cz0) / reach
      val x1 = x * cos(theta) + z * sin(theta)
      val z1 = -x * sin(theta) + z * cos(theta)
      val y2 = y * cos(tilt) - z1 * sin(tilt)
      val z2 = y * sin(tilt) + z1 * cos(tilt)
      val f = camera / (camera - z2)
      px[i] = w / 2f + x1 * f * scale * (w.toFloat() / h).coerceAtMost(1.9f)
      py[i] = h / 2f - y2 * f * scale
      pz[i] = z2
    }

    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    paint.style = Paint.Style.STROKE
    paint.strokeWidth = 1.2f
    for ((a, b) in edges) {
      val near = ((pz[a] + pz[b]) / 2f + 1f) / 2f
      paint.color = alpha(colors.lineBright, 0.12f + 0.35f * near)
      canvas.drawLine(px[a], py[a], px[b], py[b], paint)
    }

    paint.style = Paint.Style.FILL
    val glow = Paint(Paint.ANTI_ALIAS_FLAG).apply { maskFilter = BlurMaskFilter(4f, BlurMaskFilter.Blur.NORMAL) }
    for (i in nodes.indices.sortedBy { pz[it] }) {
      val near = (pz[i] + 1f) / 2f
      val kind = nodes[i].kind
      val color = when (kind) {
        "fact" -> colors.signal
        "tool" -> colors.tool
        else -> colors.textDim
      }
      val r = (if (kind == "fact") 3.2f else 2.2f) * (0.6f + 0.8f * near)
      if (kind == "fact") {
        glow.color = alpha(color, 0.35f * near)
        canvas.drawCircle(px[i], py[i], r * 2.2f, glow)
      }
      paint.color = alpha(color, 0.35f + 0.6f * near)
      canvas.drawCircle(px[i], py[i], r, paint)
    }
    return bitmap
  }
}
