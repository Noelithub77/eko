const SAMPLE_RATE = 8_000;
const SECONDS = 10;

type AnchorEvents = {
  /** The system took audio away: a call, another media app or unplugged headphones. */
  onInterrupted: () => void;
  onResumed: () => void;
};

export type BackgroundAnchor = {
  /** Mobile browsers refuse this until the page was tapped once, so call it again after a tap. */
  start: () => void;
  stop: () => void;
};

/**
 * Loops silence beside the live stream. Browsers class a live WebRTC stream as a one-shot
 * sound, so on its own it gets no media notification and no foreground service, and the
 * phone stops it once the screen turns off. Ordinary looping media gets both.
 */
export function createBackgroundAnchor(events: AnchorEvents): BackgroundAnchor {
  let audio: HTMLAudioElement | null = null;
  let wanted = false;
  let interrupted = false;

  const create = (): HTMLAudioElement => {
    const element = new Audio(URL.createObjectURL(silentTrack()));
    element.loop = true;
    element.addEventListener("pause", () => {
      if (!wanted) return;
      interrupted = true;
      events.onInterrupted();
    });
    element.addEventListener("play", () => {
      if (!wanted || !interrupted) return;
      interrupted = false;
      events.onResumed();
    });
    return element;
  };

  return {
    start: () => {
      wanted = true;
      interrupted = false;
      audio ??= create();
      if (!audio.paused) return;
      void audio.play().catch((error: unknown) => {
        console.warn("[eko] background playback needs a tap:", error);
      });
    },
    stop: () => {
      wanted = false;
      interrupted = false;
      audio?.pause();
    },
  };
}

/** 16-bit mono WAV; its zero-filled samples are already silence. */
function silentTrack(): Blob {
  const dataBytes = SAMPLE_RATE * SECONDS * 2;
  const wav = new DataView(new ArrayBuffer(44 + dataBytes));
  const text = (offset: number, value: string): void => {
    for (let index = 0; index < value.length; index += 1) {
      wav.setUint8(offset + index, value.charCodeAt(index));
    }
  };
  text(0, "RIFF");
  wav.setUint32(4, 36 + dataBytes, true);
  text(8, "WAVEfmt ");
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, SAMPLE_RATE, true);
  wav.setUint32(28, SAMPLE_RATE * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  text(36, "data");
  wav.setUint32(40, dataBytes, true);
  return new Blob([wav.buffer], { type: "audio/wav" });
}
