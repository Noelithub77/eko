const PACKET_MS = 10;
const WANTED = { stereo: "1", maxaveragebitrate: "128000" };

/**
 * Asks for stereo music in short packets. Browsers decode Opus as mono unless the
 * receiver's own answer says otherwise, and a browser sender takes its packet length
 * and bitrate from the answer too.
 */
export function preferLiveMusicOpus(sdp: string): string {
  const payloadType = /^a=rtpmap:(\d+) opus\/48000\/2/im.exec(sdp)?.[1];
  if (!payloadType) return sdp;

  const lines = sdp.split("\r\n").filter((line) => !/^a=(ptime|maxptime):/.test(line));
  const rtpmap = lines.findIndex((line) => line.startsWith(`a=rtpmap:${payloadType} `));
  const prefix = `a=fmtp:${payloadType} `;
  const current = lines.findIndex((line) => line.startsWith(prefix));
  const params = new Map(
    (current >= 0 ? lines[current].slice(prefix.length) : "")
      .split(";")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry): [string, string] => {
        const [name, ...value] = entry.split("=");
        return [name, value.join("=")];
      }),
  );
  for (const [name, value] of Object.entries(WANTED)) params.set(name, value);
  const fmtp = prefix + [...params].map(([name, value]) => (value ? `${name}=${value}` : name)).join(";");

  if (current >= 0) lines[current] = fmtp;
  else lines.splice(rtpmap + 1, 0, fmtp);
  lines.splice(rtpmap + 1, 0, `a=ptime:${PACKET_MS}`);
  return lines.join("\r\n");
}
