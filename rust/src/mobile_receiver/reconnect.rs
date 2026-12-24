use std::time::{Duration, Instant};

const RETRY_DELAYS: [u64; 7] = [0, 1, 2, 4, 8, 15, 30];
/// A first connection that never works must say so while the user still looks at the screen.
const FIRST_CONNECTION_LIMIT: Duration = Duration::from_secs(15);
/// A phone that has played keeps trying through a desktop restart or a dead spot.
const RECONNECT_LIMIT: Duration = Duration::from_secs(10 * 60);

/// Decides when to try again after a connection ends, and when to stop trying.
#[derive(Default)]
pub(super) struct Reconnect {
    attempts: usize,
    failing_since: Option<Instant>,
    has_played: bool,
}

impl Reconnect {
    pub(super) fn playing(&mut self) {
        *self = Self { has_played: true, ..Self::default() };
    }

    /// The desktop answered. Its user may take any amount of time to allow this phone.
    pub(super) fn waiting_for_approval(&mut self) {
        self.failing_since = None;
    }

    /// The last connection was a good one, so its end starts a new row of attempts.
    pub(super) fn settled(&mut self) {
        self.attempts = 0;
    }

    /// The wait before the next attempt, or `None` to give up. Audio that still plays never gives up.
    pub(super) fn after_failure(&mut self, now: Instant, still_playing: bool) -> Option<Duration> {
        let delay = Duration::from_secs(RETRY_DELAYS[self.attempts.min(RETRY_DELAYS.len() - 1)]);
        self.attempts += 1;
        if still_playing {
            return Some(delay);
        }
        let failing_since = *self.failing_since.get_or_insert(now);
        let limit = if self.has_played { RECONNECT_LIMIT } else { FIRST_CONNECTION_LIMIT };
        (now.saturating_duration_since(failing_since) < limit).then_some(delay)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_first_connection_gives_up_soon_but_one_that_played_survives_a_desktop_restart() {
        let start = Instant::now();
        let later = start + Duration::from_secs(20);

        let mut first = Reconnect::default();
        assert!(first.after_failure(start, false).is_some());
        assert_eq!(first.after_failure(later, false), None);

        let mut played = Reconnect::default();
        played.playing();
        assert!(played.after_failure(start, false).is_some());
        assert!(played.after_failure(later, false).is_some());
        assert_eq!(played.after_failure(start + Duration::from_secs(601), false), None);
    }

    #[test]
    fn a_good_connection_makes_the_next_attempt_immediate_again() {
        let start = Instant::now();
        let mut reconnect = Reconnect::default();
        reconnect.playing();
        for _ in 0..4 {
            reconnect.after_failure(start, true);
        }
        assert_eq!(reconnect.after_failure(start, true), Some(Duration::from_secs(8)));
        reconnect.settled();
        assert_eq!(reconnect.after_failure(start, true), Some(Duration::ZERO));
    }

    #[test]
    fn a_long_wait_for_approval_does_not_count_as_failing() {
        let start = Instant::now();
        let mut reconnect = Reconnect::default();
        reconnect.after_failure(start, false);
        reconnect.waiting_for_approval();
        assert!(reconnect.after_failure(start + Duration::from_secs(300), false).is_some());
    }

    #[test]
    fn losing_only_signaling_never_ends_audio_that_still_plays() {
        let start = Instant::now();
        let mut reconnect = Reconnect::default();
        reconnect.playing();
        for minute in 0..60 {
            let now = start + Duration::from_secs(minute * 60);
            assert!(reconnect.after_failure(now, true).is_some());
        }
        // The outage that ends the audio starts its own clock.
        let lost = start + Duration::from_secs(3_600);
        assert!(reconnect.after_failure(lost, false).is_some());
    }
}
