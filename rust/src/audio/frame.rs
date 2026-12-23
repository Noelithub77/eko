pub const SAMPLE_RATE: u32 = 48_000;
pub const CHANNELS: usize = 2;
/// A packet cannot leave before it is full, so its length is delay every listener pays.
pub const FRAME_MS: u64 = 10;
pub const FRAMES_PER_PACKET: usize = SAMPLE_RATE as usize / 1_000 * FRAME_MS as usize;
pub const SAMPLES_PER_PACKET: usize = FRAMES_PER_PACKET * CHANNELS;
/// About 60 ms, the age at which the encoder drops a frame as stale.
pub const CAPTURE_QUEUE_FRAMES: usize = 60 / FRAME_MS as usize;

#[derive(Clone, Debug)]
pub struct AudioFrame {
    pub samples: Vec<f32>,
    pub captured_at: std::time::Instant,
    pub queued_at: std::time::Instant,
    pub capture_latency_us: Option<u64>,
}

#[derive(Clone, Debug)]
pub struct EncodedAudioFrame {
    pub data: Vec<u8>,
    pub duration_ms: u64,
}

impl AudioFrame {
    pub fn new(samples: Vec<f32>) -> Self {
        let now = std::time::Instant::now();
        Self { samples, captured_at: now, queued_at: now, capture_latency_us: None }
    }
}
