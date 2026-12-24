package com.codialo.eko.update

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.ConnectivityManager
import android.os.Build
import android.util.Log
import com.codialo.eko.BuildConfig
import com.codialo.eko.media.EkoMediaService
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import org.json.JSONObject

/**
 * Updates the copy of eko that came from GitHub. The Google Play build has SELF_UPDATE off, because
 * Play updates its own apps and forbids any other way.
 */
object EkoUpdater {
  private const val TAG = "EkoUpdater"
  private const val MANIFEST = "https://github.com/Noelithub77/eko/releases/latest/download/latest.json"
  private const val TIMEOUT_MS = 15_000

  /** Android wants the user to confirm, so the next install waits for a tap. */
  @Volatile private var needsTap = false

  private class Release(val version: String, val url: String, val sha256: String)

  /** Downloads a newer release if there is one. Returns its version once it is ready to install. */
  @Synchronized
  fun prepare(context: Context): String? {
    if (!BuildConfig.SELF_UPDATE) return null
    val installed = installedVersion(context)
    readyApk(context, installed)?.let { return versionOf(it) }
    val network = context.getSystemService(ConnectivityManager::class.java)
    // Nobody wants eko to use up their mobile data. Offline counts as metered too.
    if (network.isActiveNetworkMetered) throw IOException("Updates wait for Wi-Fi.")
    val release = latestRelease() ?: return null
    if (!isNewer(release.version, installed)) return null
    download(context, release)
    return release.version
  }

  fun needsUser(context: Context): Boolean =
    needsTap || Build.VERSION.SDK_INT < Build.VERSION_CODES.S || !context.packageManager.canRequestPackageInstalls()

  /** Installing closes eko, so it only happens out of sight and while nothing plays. */
  fun installUnseen(context: Context) {
    if (!BuildConfig.SELF_UPDATE || EkoMediaService.isInUse || needsUser(context)) return
    val apk = readyApk(context, installedVersion(context)) ?: return
    install(context, apk, asked = false)
  }

  fun installNow(context: Context) {
    val apk = readyApk(context, installedVersion(context)) ?: throw IOException("There is no update to install.")
    install(context, apk, asked = true)
  }

  fun userMustConfirm() {
    needsTap = true
  }

  fun discard(context: Context) {
    folder(context).deleteRecursively()
  }

  private fun install(context: Context, apk: File, asked: Boolean) {
    val installer = context.packageManager.packageInstaller
    val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
    params.setAppPackageName(context.packageName)
    params.setSize(apk.length())
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
    }
    val id = installer.createSession(params)
    installer.openSession(id).use { session ->
      session.openWrite("eko", 0, apk.length()).use { output ->
        apk.inputStream().use { it.copyTo(output) }
        session.fsync(output)
      }
      val result = Intent(context, EkoUpdateReceiver::class.java).putExtra(EkoUpdateReceiver.ASKED, asked)
      // The system adds the outcome to this intent, so it must stay mutable.
      val mutable = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
      val callback = PendingIntent.getBroadcast(context, id, result, PendingIntent.FLAG_UPDATE_CURRENT or mutable)
      session.commit(callback.intentSender)
    }
  }

  private fun latestRelease(): Release? {
    val manifest = open(MANIFEST).use { JSONObject(it.bufferedReader().readText()) }
    val android = manifest.optJSONObject("android") ?: return null
    return Release(manifest.getString("version"), android.getString("url"), android.getString("sha256"))
  }

  private fun download(context: Context, release: Release) {
    discard(context)
    val folder = folder(context).apply { mkdirs() }
    val partial = File(folder, "download")
    val digest = MessageDigest.getInstance("SHA-256")
    open(release.url).use { input ->
      partial.outputStream().use { output ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
          val count = input.read(buffer)
          if (count < 0) break
          digest.update(buffer, 0, count)
          output.write(buffer, 0, count)
        }
      }
    }
    val sha256 = digest.digest().joinToString("") { "%02x".format(it) }
    if (sha256 != release.sha256) {
      partial.delete()
      throw IOException("The update did not download completely.")
    }
    if (!partial.renameTo(File(folder, "${release.version}.apk"))) throw IOException("Could not keep the update.")
    Log.i(TAG, "Version ${release.version} is ready")
  }

  private fun open(url: String): java.io.InputStream {
    val connection = URL(url).openConnection() as HttpURLConnection
    connection.connectTimeout = TIMEOUT_MS
    connection.readTimeout = TIMEOUT_MS
    if (connection.responseCode != HttpURLConnection.HTTP_OK) {
      connection.disconnect()
      throw IOException("GitHub answered ${connection.responseCode}.")
    }
    return connection.inputStream
  }

  private fun readyApk(context: Context, installed: String): File? =
    folder(context).listFiles()?.firstOrNull { it.extension == "apk" && isNewer(versionOf(it), installed) }

  private fun versionOf(apk: File): String = apk.nameWithoutExtension

  private fun folder(context: Context) = File(context.cacheDir, "update")

  private fun installedVersion(context: Context): String =
    context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "0"

  private fun isNewer(candidate: String, installed: String): Boolean {
    val next = numbers(candidate)
    val current = numbers(installed)
    for (index in 0 until maxOf(next.size, current.size)) {
      val difference = next.getOrElse(index) { 0 } - current.getOrElse(index) { 0 }
      if (difference != 0) return difference > 0
    }
    return false
  }

  private fun numbers(version: String): List<Int> = version.split('.').map { it.toIntOrNull() ?: 0 }
}
