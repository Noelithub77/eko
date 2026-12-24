use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use oboe::{
    AudioOutputCallback, AudioOutputStreamSafe, AudioStream, AudioStreamAsync, AudioStreamBuilder,
    DataCallbackResult, Output, PerformanceMode, SharingMode, Stereo,
};
use tauri::{AppHandle, Emitter};

use super::sample_buffer::PlaybackBuffer;
use crate::domain::NativeReceiverEvent;

const REOPEN_INTERVAL: Duration = Duration::from_millis(500);

/// Media controls call in from Android, so they need the app and the audio that plays now.
static APP: OnceLock<AppHandle> = OnceLock::new();
static PAUSED: AtomicBool = AtomicBool::new(false);
static PLAYING: Mutex<Weak<Mutex<PlaybackBuffer>>> = Mutex::new(Weak::new());

pub(super) fn connect_controls(app: &AppHandle) {
    APP.get_or_init(|| app.clone());
}

pub(super) struct NativeAudioPlayer {
    samples: Arc<Mutex<PlaybackBuffer>>,
    closed: Arc<AtomicBool>,
    stream: AudioStreamAsync<Output, NativeAudioCallback>,
    reopened_at: Instant,
}

impl NativeAudioPlayer {
    pub(super) fn start() -> Result<Self, String> {
        let samples = Arc::new(Mutex::new(PlaybackBuffer::new(is_paused())));
        {
            let mut playing = PLAYING.lock().map_err(|error| error.to_string())?;
            // A pause that arrived while the buffer was being made only changed the flag.
            samples.lock().map_err(|error| error.to_string())?.set_paused(is_paused());
            *playing = Arc::downgrade(&samples);
        }
        let closed = Arc::new(AtomicBool::new(false));
        let stream = open_stream(&samples, &closed)?;
        Ok(Self { samples, closed, stream, reopened_at: Instant::now() })
    }

    pub(super) fn push_samples(&mut self, decoded: &[f32]) {
        self.reopen_if_closed();
        if let Ok(mut samples) = self.samples.lock() {
            samples.push(decoded);
        }
    }

    pub(super) fn buffer_ms(&self) -> Option<f64> {
        self.samples.lock().ok().map(|samples| samples.buffer_ms())
    }

    /// Android closes the output when headphones or a speaker connect or leave.
    fn reopen_if_closed(&mut self) {
        if !self.closed.load(Ordering::Acquire) || self.reopened_at.elapsed() < REOPEN_INTERVAL {
            return;
        }
        self.reopened_at = Instant::now();
        let closed = Arc::new(AtomicBool::new(false));
        match open_stream(&self.samples, &closed) {
            Ok(stream) => {
                self.stream = stream;
                self.closed = closed;
                log::info!("Audio output reopened on the current device");
            }
            Err(error) => log::warn!("Audio output could not reopen: {error}"),
        }
    }
}

impl Drop for NativeAudioPlayer {
    fn drop(&mut self) {
        let _ = self.stream.stop();
    }
}

fn open_stream(
    samples: &Arc<Mutex<PlaybackBuffer>>,
    closed: &Arc<AtomicBool>,
) -> Result<AudioStreamAsync<Output, NativeAudioCallback>, String> {
    let callback = NativeAudioCallback { samples: Arc::clone(samples), closed: Arc::clone(closed) };
    let mut stream = AudioStreamBuilder::default()
        .set_performance_mode(PerformanceMode::LowLatency)
        .set_sharing_mode(SharingMode::Shared)
        .set_format::<f32>()
        .set_channel_count::<Stereo>()
        .set_sample_rate(48_000)
        .set_callback(callback)
        .open_stream()
        .map_err(|error| format!("{error:?}"))?;
    stream.start().map_err(|error| format!("{error:?}"))?;
    Ok(stream)
}

pub(super) fn is_paused() -> bool {
    PAUSED.load(Ordering::Relaxed)
}

fn set_paused(paused: bool) {
    PAUSED.store(paused, Ordering::Relaxed);
    if let Some(samples) = PLAYING.lock().ok().and_then(|playing| playing.upgrade()) {
        if let Ok(mut samples) = samples.lock() {
            samples.set_paused(paused);
        }
    }
    if let Some(app) = APP.get() {
        let _ = app.emit(super::EVENT_NAME, NativeReceiverEvent::Playback { is_playing: !paused });
    }
}

struct NativeAudioCallback {
    samples: Arc<Mutex<PlaybackBuffer>>,
    closed: Arc<AtomicBool>,
}

impl AudioOutputCallback for NativeAudioCallback {
    type FrameType = (f32, Stereo);

    fn on_error_after_close(&mut self, _stream: &mut dyn AudioOutputStreamSafe, _error: oboe::Error) {
        self.closed.store(true, Ordering::Release);
    }

    fn on_audio_ready(
        &mut self,
        _stream: &mut dyn AudioOutputStreamSafe,
        frames: &mut [(f32, f32)],
    ) -> DataCallbackResult {
        if let Ok(mut samples) = self.samples.try_lock() {
            samples.render(frames);
        } else {
            frames.fill((0.0, 0.0));
        }
        DataCallbackResult::Continue
    }
}

#[no_mangle]
pub extern "system" fn Java_com_codialo_eko_media_EkoMediaBridge_setNativePlaybackPaused(
    _env: *mut c_void,
    _class: *mut c_void,
    paused: u8,
) {
    set_paused(paused != 0);
}
