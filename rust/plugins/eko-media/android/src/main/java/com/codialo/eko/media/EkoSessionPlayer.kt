package com.codialo.eko.media

import android.content.Context
import android.os.Looper
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

/** The media controls for audio that Rust receives and plays. */
class EkoSessionPlayer(context: Context) : SimpleBasePlayer(Looper.getMainLooper()) {
  private val focus = EkoAudioFocus(context, onChange = ::focusChanged, onHeadphonesRemoved = ::pause)
  private var wantsToPlay = false
  private var interrupted = false
  private var live = false

  override fun getState(): State {
    val metadata = MediaMetadata.Builder()
      .setTitle("eko")
      .setArtist(if (live) "Live desktop audio" else "Waiting for your desktop")
      .build()
    val item = MediaItem.Builder()
      .setMediaId(MEDIA_ID)
      .setMediaMetadata(metadata)
      .build()

    return State.Builder()
      // Media3 shows no notification, and so no foreground service, without a readable timeline.
      .setAvailableCommands(
        Player.Commands.Builder()
          .addAll(
            Player.COMMAND_PLAY_PAUSE,
            Player.COMMAND_GET_CURRENT_MEDIA_ITEM,
            Player.COMMAND_GET_TIMELINE,
            Player.COMMAND_GET_METADATA,
          )
          .build(),
      )
      .setPlaylist(
        listOf(MediaItemData.Builder(MEDIA_ID).setMediaItem(item).setMediaMetadata(metadata).build()),
      )
      .setCurrentMediaItemIndex(0)
      .setPlaybackState(if (live) Player.STATE_READY else Player.STATE_BUFFERING)
      .setPlayWhenReady(wantsToPlay, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
      .setPlaybackSuppressionReason(
        if (interrupted) Player.PLAYBACK_SUPPRESSION_REASON_TRANSIENT_AUDIO_FOCUS_LOSS
        else Player.PLAYBACK_SUPPRESSION_REASON_NONE,
      )
      .build()
  }

  override fun handleSetPlayWhenReady(playWhenReady: Boolean): ListenableFuture<*> {
    wantsToPlay = playWhenReady
    interrupted = false
    if (playWhenReady) {
      focusChanged(focus.acquire())
    } else {
      focus.release()
      applyPlayback()
    }
    return Futures.immediateVoidFuture()
  }

  fun setLive(next: Boolean) {
    live = next
    invalidateState()
  }

  fun stopEkoPlayback() {
    focus.release()
    EkoMediaBridge.setNativePlaybackPaused(true)
  }

  private fun focusChanged(state: EkoAudioFocus.State) {
    interrupted = state == EkoAudioFocus.State.Interrupted
    if (state == EkoAudioFocus.State.Lost) {
      wantsToPlay = false
      focus.release()
    }
    applyPlayback()
  }

  private fun applyPlayback() {
    EkoMediaBridge.setNativePlaybackPaused(!wantsToPlay || interrupted)
    invalidateState()
  }

  private companion object {
    const val MEDIA_ID = "eko-live-audio"
  }
}
