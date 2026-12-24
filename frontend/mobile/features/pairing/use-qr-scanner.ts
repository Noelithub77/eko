import { BrowserQRCodeReader } from "@zxing/browser";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { QrPairingPayload } from "@shared/types/stream";
import { parseQrPayload } from "@shared/utils/signaling-client";
import { useIsVisible } from "../../hooks/use-is-visible";

/** Sharp enough to fill the phone, and close to its shape. */
const CAMERA: MediaStreamConstraints = {
  video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
};
const INVERTED_SCAN_MS = 250;
const INVERTED_SCAN_SIZE = 640;
/** Android asks once, so later starts can open the camera at once. */
const ALLOWED_KEY = "eko-camera-allowed";

type Camera = "off" | "on" | "refused";

export function useQrScanner(videoRef: RefObject<HTMLVideoElement | null>, onScanned: (payload: QrPairingPayload) => void) {
  const isVisible = useIsVisible();
  const [camera, setCamera] = useState<Camera>(() => (localStorage.getItem(ALLOWED_KEY) ? "on" : "off"));
  const [isWrongCode, setIsWrongCode] = useState(false);
  const isScanning = camera === "on" && isVisible;
  // A new handler must not restart the camera.
  const onScannedRef = useRef(onScanned);

  useEffect(() => {
    onScannedRef.current = onScanned;
  }, [onScanned]);

  useEffect(() => {
    const video = videoRef.current;
    if (!isScanning || !video) return;
    const reader = new BrowserQRCodeReader();
    let isActive = true;

    const handleText = (text: string) => {
      if (!isActive) return;
      const payload = parseQrPayload(text);
      setIsWrongCode(!payload);
      if (!payload) return;
      isActive = false;
      onScannedRef.current(payload);
    };

    const starting = reader
      .decodeFromConstraints(CAMERA, video, (result) => {
        if (result) handleText(result.getText());
      })
      .then((controls) => {
        localStorage.setItem(ALLOWED_KEY, "yes");
        return controls;
      })
      .catch(() => {
        if (!isActive) return undefined;
        localStorage.removeItem(ALLOWED_KEY);
        setCamera("refused");
        return undefined;
      });

    // The desktop QR is light on dark, which zxing cannot read, so also try inverted frames.
    const canvas = document.createElement("canvas");
    const invertedTimer = window.setInterval(() => {
      const text = decodeInvertedFrame(reader, video, canvas);
      if (text) handleText(text);
    }, INVERTED_SCAN_MS);

    return () => {
      isActive = false;
      window.clearInterval(invertedTimer);
      void starting.then((controls) => controls?.stop());
    };
  }, [isScanning, videoRef]);

  const allow = useCallback(() => setCamera("on"), []);
  return { camera, isWrongCode, allow };
}

function decodeInvertedFrame(reader: BrowserQRCodeReader, video: HTMLVideoElement, canvas: HTMLCanvasElement): string | null {
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.videoWidth === 0) return null;
  const scale = Math.min(1, INVERTED_SCAN_SIZE / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.filter = "invert(1)";
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  try {
    return reader.decodeFromCanvas(canvas).getText();
  } catch {
    // No code in this frame.
    return null;
  }
}
