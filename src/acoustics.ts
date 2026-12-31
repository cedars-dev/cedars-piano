// Keep a note from jumping to one side or vanishing in mono when a new
// recording takes over. Measure the attack, then apply one fixed stereo
// matrix to the whole sample, including its loop. Preserve stereo energy.
export function balanceSample(audio: AudioBuffer) {
  const l = audio.getChannelData(0), r = audio.getChannelData(1);
  const count = Math.min(l.length, Math.round(audio.sampleRate * 0.23));
  let ll = 0, rr = 0, lr = 0;
  for (let i = 0; i < count; i++) {
    ll += l[i] * l[i];
    rr += r[i] * r[i];
    lr += l[i] * r[i];
  }
  if (!ll || !rr) return;
  // A wide microphone pair can cancel a whole group of keys on a phone.
  // If the channels cancel, shift one just enough to reduce the loss.
  // Standard has matching samples immediately past the loop end.
  if (lr < 0) {
    const limit = Math.round(audio.sampleRate * 0.00045);
    let best = lr, shift = 0;
    for (let d = 1; d <= limit && best < 0; d++) {
      let a = 0, b = 0;
      for (let i = d; i < count; i++) {
        a += l[i] * r[i - d];
        b += l[i - d] * r[i];
      }
      if (Math.max(a, b) > best) {
        best = Math.max(a, b);
        shift = a > b ? d : -d;
      }
    }
    if (shift) (shift > 0 ? l : r).copyWithin(0, Math.abs(shift));
    lr = best;
  }
  const balance = Math.min(1.28, Math.max(0.78, (rr / ll) ** 0.18));
  const total = ll * balance ** 2 + rr / balance ** 2;
  const mid = Math.max(0, total + 2 * lr), side = Math.max(0, total - 2 * lr);
  const width = Math.min(2.2, Math.max(0.55, (0.80 * mid / side) ** 0.38));
  const gain = Math.sqrt((ll + rr) / (2 * (mid + side * width ** 2)));
  for (let i = 0; i < l.length; i++) {
    const a = l[i] * balance, b = r[i] / balance;
    const sum = (a + b) * gain, diff = (a - b) * gain * width;
    l[i] = sum + diff;
    r[i] = sum - diff;
  }
}

// The measured response contains reflections only. Web Audio resamples the
// impulse on decode. Scale its sum back to the mix calibrated at 24 kHz.
export function hallGain(sampleRate: number) {
  return 0.04569695 * 24000 / sampleRate;
}
