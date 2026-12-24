import { useEffect, useRef, type RefObject } from "react";

type EchoWaveProps = {
  className?: string;
  isPlaying: boolean;
  levelsRef: RefObject<readonly number[]>;
};

type Strand = { color: string; phase: number; height: number; stretch: number };

const SOUND: Strand = { color: "#ff6b5b", phase: 0.2, height: 0.19, stretch: 34 };
const ECHO: Strand = { color: "#2ec4b6", phase: 2.5, height: 0.15, stretch: 37 };
const TRAILS = [0.95, 0.5, 0.3, 0.18, 0.1];
/** The width the curves were drawn for. */
const DESIGN_WIDTH = 304;
const STEP = 4;

/** A coral line for the sound, and a teal one that follows it a moment later. */
export function EchoWave({ className, isPlaying, levelsRef }: EchoWaveProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const energyRef = useRef({ sound: 0, echo: 0, time: 0 });

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const energy = energyRef.current;
    const isStill = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let previous = performance.now();
    let frame = 0;

    const draw = (now: number) => {
      const seconds = Math.min(0.1, (now - previous) / 1000);
      previous = now;
      const target = isPlaying ? loudness(levelsRef.current) : 0;
      energy.sound = approach(energy.sound, target, seconds * 9);
      energy.echo = approach(energy.echo, energy.sound, seconds * 4);
      if (!isStill) energy.time += seconds * 1.3;

      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      const ratio = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
      if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      drawStrand(context, SOUND, energy.sound, energy.time, width, height);
      drawStrand(context, ECHO, energy.echo, energy.time, width, height);

      // Once a paused wave has settled there is nothing left to draw.
      if (isPlaying || energy.echo > 0.002) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [isPlaying, levelsRef]);

  return <canvas aria-label="Live sound" className={className} ref={canvasRef} role="img" />;
}

function drawStrand(context: CanvasRenderingContext2D, strand: Strand, energy: number, time: number, width: number, height: number) {
  const scale = width / DESIGN_WIDTH;
  const rest = strand === SOUND ? -4 : 4;
  context.strokeStyle = strand.color;
  context.lineCap = "round";
  TRAILS.forEach((opacity, trail) => {
    const phase = strand.phase + trail * 0.17 + time;
    const tall = height * strand.height * (1 - trail * 0.17) * energy;
    context.globalAlpha = opacity;
    context.lineWidth = trail === 0 ? 2.6 : 1.4;
    context.beginPath();
    for (let x = 0; x <= width; x += STEP) {
      const place = x / scale;
      // The ends stay calm, so the wave seems to rise out of the edges.
      const swell = Math.sin((Math.PI * x) / width) ** 1.6;
      const curve = Math.sin(place / strand.stretch + phase) + 0.38 * Math.sin(place / (strand.stretch * 0.47) + phase * 1.9);
      context.lineTo(x, height / 2 + rest * (1 - energy) + swell * tall * curve);
    }
    context.stroke();
  });
  context.globalAlpha = 1;
}

/** Zero for silence and about one for loud music. Bass and voices count most. */
function loudness(levels: readonly number[]): number {
  if (levels.length === 0) return 0;
  const heard = levels.slice(0, Math.ceil(levels.length / 3));
  const average = heard.reduce((sum, level) => sum + level, 0) / heard.length;
  return Math.min(1.1, Math.max(0, (average - 0.2) / 0.5));
}

function approach(value: number, target: number, amount: number): number {
  return value + (target - value) * Math.min(1, amount);
}
