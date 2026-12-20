package expo.modules.audioroute

import android.content.Context
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * The on-device models: downloaded once, checked, unpacked, kept in the app's
 * own files.
 *
 * Which models exist and where they come from is JavaScript's catalogue
 * (`src/lib/voice/models.ts`); this only fetches a URL, proves it is the file
 * the catalogue names by its SHA-256, and unpacks it. A half-finished download
 * or unpack never looks installed: both happen beside the final directory and
 * are renamed into place last.
 */
class Models(context: Context) {
  val root: File = File(context.filesDir, "models").also { it.mkdirs() }

  fun dirOf(id: String): File = File(root, id)

  fun installed(): List<String> =
    root.listFiles()?.filter { it.isDirectory && !it.name.startsWith(".") }?.map { it.name } ?: emptyList()

  fun remove(id: String) {
    dirOf(id).deleteRecursively()
  }

  /**
   * Fetches a `.tar.bz2`, checks it and unpacks it as `root/<id>`, dropping the
   * archive's own top-level folder. `onProgress` gets a fraction, at most a few
   * times a second. Blocking: call it off the main thread.
   */
  fun download(id: String, url: String, sha256: String, onProgress: (Double) -> Unit) {
    val archive = File(root, ".$id.tar.bz2")
    val staging = File(root, ".$id.unpacking")
    try {
      fetch(url, archive, sha256, onProgress)
      staging.deleteRecursively()
      unpack(archive, staging)
      val target = dirOf(id)
      target.deleteRecursively()
      if (!staging.renameTo(target)) throw IllegalStateException("Could not move $id into place")
      onProgress(1.0)
    } finally {
      archive.delete()
      staging.deleteRecursively()
    }
  }

  private fun fetch(url: String, into: File, sha256: String, onProgress: (Double) -> Unit) {
    var location = URL(url)
    var connection: HttpURLConnection
    // GitHub answers with a redirect to its object store on another host,
    // which HttpURLConnection will follow only within one host — so by hand.
    var hops = 0
    while (true) {
      connection = (location.openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = false
        connectTimeout = 20_000
        readTimeout = 60_000
      }
      val status = connection.responseCode
      if (status in 300..399) {
        val next = connection.getHeaderField("Location") ?: throw IllegalStateException("A redirect with nowhere to go")
        connection.disconnect()
        location = URL(location, next)
        if (++hops > 5) throw IllegalStateException("Too many redirects")
        continue
      }
      if (status != 200) throw IllegalStateException("The download answered $status")
      break
    }

    val total = connection.contentLengthLong
    val digest = MessageDigest.getInstance("SHA-256")
    var read = 0L
    var reported = 0L
    connection.inputStream.use { input ->
      FileOutputStream(into).use { output ->
        val buffer = ByteArray(1 shl 16)
        while (true) {
          val n = input.read(buffer)
          if (n < 0) break
          output.write(buffer, 0, n)
          digest.update(buffer, 0, n)
          read += n
          val now = System.currentTimeMillis()
          if (total > 0 && now - reported > 250) {
            reported = now
            // The download is most of the time; unpacking is the last tenth.
            onProgress(0.9 * read / total)
          }
        }
      }
    }
    connection.disconnect()
    val actual = digest.digest().joinToString("") { "%02x".format(it) }
    if (!actual.equals(sha256, ignoreCase = true)) {
      throw IllegalStateException("The downloaded file is not the one expected (checksum mismatch)")
    }
  }

  private fun unpack(archive: File, into: File) {
    into.mkdirs()
    val base = into.canonicalPath + File.separator
    TarArchiveInputStream(BZip2CompressorInputStream(BufferedInputStream(archive.inputStream(), 1 shl 16))).use { tar ->
      while (true) {
        val entry = tar.nextEntry ?: break
        // Drop the archive's own top folder (`kokoro-int8-multi-lang-v1_0/…`).
        val relative = entry.name.substringAfter('/', "")
        if (relative.isEmpty()) continue
        val out = File(into, relative)
        // Never write outside the target, whatever a path in the archive says.
        if (!out.canonicalPath.startsWith(base)) throw IllegalStateException("Unsafe path in archive: ${entry.name}")
        if (entry.isDirectory) {
          out.mkdirs()
        } else {
          out.parentFile?.mkdirs()
          FileOutputStream(out).use { tar.copyTo(it, 1 shl 16) }
        }
      }
    }
  }
}
