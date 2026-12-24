package com.codialo.eko.media

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager

/** Gives way to calls and other apps, and reports when headphones are unplugged. */
internal class EkoAudioFocus(
  private val context: Context,
  private val onChange: (State) -> Unit,
  private val onHeadphonesRemoved: () -> Unit,
) {
  enum class State { Held, Interrupted, Lost }

  private val manager = context.getSystemService(AudioManager::class.java)
  private val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
    .setAudioAttributes(
      AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
        .build(),
    )
    .setAcceptsDelayedFocusGain(true)
    .setOnAudioFocusChangeListener { change ->
      // Android lowers the volume for short sounds by itself, so those need no answer.
      when (change) {
        AudioManager.AUDIOFOCUS_GAIN -> onChange(State.Held)
        AudioManager.AUDIOFOCUS_LOSS -> onChange(State.Lost)
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> onChange(State.Interrupted)
      }
    }
    .build()
  private val headphones = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = onHeadphonesRemoved()
  }
  private var active = false

  fun acquire(): State {
    if (!active) {
      active = true
      context.registerReceiver(headphones, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
    }
    return when (manager.requestAudioFocus(request)) {
      AudioManager.AUDIOFOCUS_REQUEST_GRANTED -> State.Held
      AudioManager.AUDIOFOCUS_REQUEST_DELAYED -> State.Interrupted
      else -> State.Lost
    }
  }

  fun release() {
    if (!active) return
    active = false
    context.unregisterReceiver(headphones)
    manager.abandonAudioFocusRequest(request)
  }
}
