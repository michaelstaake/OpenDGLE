'use strict';
// Runs in the hidden audio window. Reads the computer's sound output into an
// analyser and sends out its spectrum. The sound itself never leaves this page
// and is never recorded.

const SLICE_MS = 25;
const STALLED_SLICES = 6;

window.capture = async () => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    stream.getVideoTracks().forEach((t) => t.stop());
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('No sound output to listen to');

    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;
    ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    await ctx.resume();

    // Capture stays on the device it started with, so start over when that changes.
    let restarting = null;
    const restart = () => {
      clearTimeout(restarting);
      restarting = setTimeout(() => window.host.emit({ type: 'restart' }), 500);
    };
    track.onended = restart;
    navigator.mediaDevices.ondevicechange = restart;

    window.host.emit({ type: 'listening' });
    const bins = new Float32Array(analyser.frequencyBinCount);
    let lastSum = null, stalled = 0;
    setInterval(() => {
      analyser.getFloatFrequencyData(bins);
      // A stalled stream keeps returning the same data. Report silence, not a held sound.
      // Empty bins are -Infinity even in normal sound, so leave them out of the comparison.
      const sum = bins.reduce((t, v) => (Number.isFinite(v) ? t + v : t), 0);
      stalled = sum === lastSum ? stalled + 1 : 0;
      lastSum = sum;
      if (stalled >= STALLED_SLICES) bins.fill(-Infinity);
      window.host.emit({ type: 'spectrum', bins, sampleRate: ctx.sampleRate });
    }, SLICE_MS);
  } catch (err) {
    window.host.emit({ type: 'error', message: `Could not listen to the computer's audio: ${err.message}` });
  }
};
