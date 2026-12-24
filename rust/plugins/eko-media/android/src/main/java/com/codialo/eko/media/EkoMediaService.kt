package com.codialo.eko.media

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService

/** Android only lets eko play with the screen off while this service shows its media controls. */
class EkoMediaService : MediaSessionService() {
  private var player: EkoSessionPlayer? = null
  private var mediaSession: MediaSession? = null

  override fun onCreate() {
    super.onCreate()
    // Android can also create this in a process without the app, where there is no audio to control.
    if (!requested) return stopSelf()
    val nextPlayer = EkoSessionPlayer(this)
    val builder = MediaSession.Builder(this, nextPlayer)
    packageManager.getLaunchIntentForPackage(packageName)?.let { intent ->
      builder.setSessionActivity(PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE))
    }
    val nextSession = builder.build()
    player = nextPlayer
    mediaSession = nextSession
    activePlayer = nextPlayer
    nextPlayer.setLive(live)
    nextPlayer.play()
    addSession(nextSession)
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = mediaSession

  /** The audio ends with the app's process, so Android must not bring back the service alone. */
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    super.onStartCommand(intent, flags, startId)
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    if (activePlayer === player) activePlayer = null
    mediaSession?.release()
    mediaSession = null
    player?.stopEkoPlayback()
    player = null
    super.onDestroy()
  }

  /** Only used on the main thread. */
  companion object {
    private var activePlayer: EkoSessionPlayer? = null
    private var live = false
    @Volatile private var requested = false

    /** True from picking a desktop until leaving it, also while paused or reconnecting. */
    val isInUse: Boolean get() = requested

    fun setPaused(paused: Boolean): Boolean {
      val current = activePlayer ?: return false
      if (paused) current.pause() else current.play()
      return true
    }

    fun setLive(next: Boolean) {
      live = next
      activePlayer?.setLive(next)
    }

    /**
     * Call this while eko is on screen. Media3 moves the service to the foreground itself, and a
     * plain start cannot crash when the desktop refuses before that happens.
     */
    fun start(context: Context) {
      requested = true
      live = false
      val current = activePlayer
      if (current == null) {
        context.startService(Intent(context, EkoMediaService::class.java))
      } else {
        current.setLive(false)
        current.play()
      }
    }

    fun stop(context: Context) {
      requested = false
      live = false
      activePlayer = null
      context.stopService(Intent(context, EkoMediaService::class.java))
    }
  }
}
