package expo.modules.novawidgets

import android.content.Context
import android.graphics.Color
import org.json.JSONObject

/**
 * What the widgets draw, as JavaScript last sent it (`src/widgets/task.tsx`),
 * kept in SharedPreferences so a widget redraws — on add, on resize, after a
 * reboot — without the app running.
 */
data class WidgetState(
  val signedIn: Boolean,
  val orb: String,
  val approvals: Int,
  val at: String?,
  val colors: Colors,
  val nodes: List<Node>,
  val edges: List<Pair<Int, Int>>,
  val counts: Triple<Int, Int, Int>,
  /** Milliseconds per frame — the speed chosen in the app's Settings → Widgets. */
  val orbInterval: Int,
  val brainInterval: Int,
) {
  data class Node(val x: Float, val y: Float, val z: Float, val kind: String)

  /** The phone's theme tokens, resolved in JavaScript — a widget wears what the app wears. */
  data class Colors(
    /** The scenes' own ground — what the captured frames were drawn on. */
    val ink: Int,
    val panel: Int,
    val line: Int,
    val lineBright: Int,
    val text: Int,
    val textDim: Int,
    val textFaint: Int,
    val signal: Int,
    val signalDim: Int,
    val waiting: Int,
    val tool: Int,
  )

  companion object {
    private const val PREFS = "nova.widgets"
    private const val KEY = "state"

    /** Before the app has said anything: the default dark look, nothing loaded. */
    private val FALLBACK = Colors(
      ink = Color.parseColor("#05080d"),
      panel = Color.parseColor("#12161f"),
      line = Color.parseColor("#252b38"),
      lineBright = Color.parseColor("#3a4254"),
      text = Color.parseColor("#e6e9ef"),
      textDim = Color.parseColor("#9aa3b2"),
      textFaint = Color.parseColor("#6b7384"),
      signal = Color.parseColor("#4cc9f0"),
      signalDim = Color.parseColor("#1d6f8a"),
      waiting = Color.parseColor("#f4a261"),
      tool = Color.parseColor("#b48ead"),
    )

    fun save(context: Context, json: String) {
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, json).apply()
    }

    fun load(context: Context): WidgetState {
      val raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)
      return runCatching { parse(JSONObject(raw ?: "{}")) }.getOrElse { parse(JSONObject()) }
    }

    private fun parse(json: JSONObject): WidgetState {
      val c = json.optJSONObject("colors")
      fun color(name: String, fallback: Int): Int =
        c?.optString(name)?.takeIf { it.isNotEmpty() }?.let { runCatching { Color.parseColor(it) }.getOrNull() } ?: fallback
      val colors = Colors(
        ink = color("ink", FALLBACK.ink),
        panel = color("panel", FALLBACK.panel),
        line = color("line", FALLBACK.line),
        lineBright = color("lineBright", FALLBACK.lineBright),
        text = color("text", FALLBACK.text),
        textDim = color("textDim", FALLBACK.textDim),
        textFaint = color("textFaint", FALLBACK.textFaint),
        signal = color("signal", FALLBACK.signal),
        signalDim = color("signalDim", FALLBACK.signalDim),
        waiting = color("waiting", FALLBACK.waiting),
        tool = color("tool", FALLBACK.tool),
      )
      val brain = json.optJSONObject("brain")
      val nodes = mutableListOf<Node>()
      brain?.optJSONArray("nodes")?.let { array ->
        for (i in 0 until array.length()) {
          val n = array.optJSONArray(i) ?: continue
          nodes += Node(n.optDouble(0).toFloat(), n.optDouble(1).toFloat(), n.optDouble(2).toFloat(), n.optString(3, "doc"))
        }
      }
      val edges = mutableListOf<Pair<Int, Int>>()
      brain?.optJSONArray("edges")?.let { array ->
        for (i in 0 until array.length()) {
          val e = array.optJSONArray(i) ?: continue
          val a = e.optInt(0, -1)
          val b = e.optInt(1, -1)
          if (a in nodes.indices && b in nodes.indices) edges += a to b
        }
      }
      val counts = brain?.optJSONObject("counts")
      return WidgetState(
        signedIn = json.optBoolean("signedIn", false),
        orb = json.optString("orb", "idle"),
        approvals = json.optInt("approvals", 0),
        at = json.optString("at").takeIf { it.isNotEmpty() && it != "null" },
        colors = colors,
        nodes = nodes,
        edges = edges,
        counts = Triple(counts?.optInt("fact") ?: 0, counts?.optInt("tool") ?: 0, counts?.optInt("doc") ?: 0),
        orbInterval = json.optInt("orbInterval", 90).coerceIn(30, 1000),
        brainInterval = json.optInt("brainInterval", 120).coerceIn(30, 1000),
      )
    }
  }
}
