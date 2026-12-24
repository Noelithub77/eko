/** Session text changes that stop a few lost packets from being heard, or from blocking audio. */

/**
 * Lets the receiver ask again for lost audio. Browsers can do this but never say so: the receiver
 * goes by the offer it reads, the sender by the answer. The second line lets the receiver time the
 * round trip, so it only asks when the replacement can still arrive in time.
 */
export function allowResends(sdp: string): string {
  return sdp.replace(
    /^a=rtpmap:(\d+) opus\/48000\/2\r\n/im,
    "$&a=rtcp-fb:$1 nack\r\na=rtcp-fb:$1 rrtr\r\n",
  );
}

/**
 * Makes the host start the encryption handshake, so the browser sends its last message. A browser
 * repeats that message if it gets lost; the desktop does not, and both sides would wait forever.
 */
export function letHostStart(offer: string): string {
  return offer.replace(/^a=setup:actpass/gm, "a=setup:active");
}
