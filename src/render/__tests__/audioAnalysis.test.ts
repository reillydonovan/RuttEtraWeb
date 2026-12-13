import { describe, expect, it } from 'vitest';
import { levelsFromAnalysis, parseAudioAnalysis, resampleBands } from '../audioAnalysis';
import { harnessUrl, resolvePreset } from '../offline';
import { FFTAnalyzer } from '../../audio/FFTAnalyzer';
import { BeatDetector } from '../../audio/BeatDetector';
import { useOfflineDeterminism } from '../../platform/determinism';

function analysis(over: Record<string, unknown> = {}) {
  return {
    format: 'rutt-audio-analysis', version: 1, fps: 24, frameCount: 4,
    loudness: [0, 0.5, 1, 0.25], beat: [0, 1, 0, 1], onset: [0, 0.9, 0.1, 0.8],
    ...over,
  };
}

describe('audio analysis file', () => {
  it('accepts a valid file and keeps every series', () => {
    const a = parseAudioAnalysis(analysis());
    expect(a.frameCount).toBe(4);
    expect(a.loudness).toEqual([0, 0.5, 1, 0.25]);
    expect(a.onset).toEqual([0, 0.9, 0.1, 0.8]);
  });

  it('fails naming the field and frame instead of clamping', () => {
    expect(() => parseAudioAnalysis(analysis({ loudness: [0, 1.2, 0, 0] }))).toThrow(/loudness\[1\]/);
    expect(() => parseAudioAnalysis(analysis({ beat: [0, 0.5, 0, 0] }))).toThrow(/beat\[1\] must be 0 or 1/);
    expect(() => parseAudioAnalysis(analysis({ loudness: [0, 0, 0] }))).toThrow(/3 frames, frameCount is 4/);
    expect(() => parseAudioAnalysis(analysis({ format: 'x' }))).toThrow(/format/);
    expect(() => parseAudioAnalysis(analysis({ loudness: [0, NaN, 0, 0] }))).toThrow(/loudness\[1\]/);
    expect(() => parseAudioAnalysis(analysis({ bands: [[0, 1], [0, 1], [0], [0, 1]] }))).toThrow(/bands\[2\]/);
  });
});

describe('band resampling', () => {
  it('copies equal counts, splits fewer source bands, averages more', () => {
    const out4 = new Float32Array(4);
    resampleBands([0.1, 0.2, 0.3, 0.4], out4);
    expect(Array.from(out4).map((v) => +v.toFixed(5))).toEqual([0.1, 0.2, 0.3, 0.4]);
    resampleBands([0, 1], out4); // each source band covers two targets
    expect(Array.from(out4)).toEqual([0, 0, 1, 1]);
    const out2 = new Float32Array(2);
    resampleBands([0, 1, 0.5, 0.5], out2); // each target averages two sources
    expect(Array.from(out2)).toEqual([0.5, 0.5]);
    const out3 = new Float32Array(3);
    resampleBands([0.7], out3);
    expect(Array.from(out3).map((v) => +v.toFixed(5))).toEqual([0.7, 0.7, 0.7]);
  });
});

describe('frame stepping', () => {
  it('serves the frame it is set to: loudness in every band, or the resampled bands', () => {
    const l = levelsFromAnalysis(parseAudioAnalysis(analysis()));
    const out = new Float32Array(3);
    l.setFrame(2);
    l.levels(out);
    expect(Array.from(out)).toEqual([1, 1, 1]);
    expect(l.beat()).toBe(false);
    l.setFrame(3);
    expect(l.beat()).toBe(true);
    l.setFrame(99); // clamped to the last frame (the job checks frameCount up front)
    expect(l.beat()).toBe(true);

    const b = levelsFromAnalysis(parseAudioAnalysis(analysis({ bands: [[0, 0], [1, 0], [0, 1], [1, 1]] })));
    const o4 = new Float32Array(4);
    b.setFrame(1);
    b.levels(o4);
    expect(Array.from(o4)).toEqual([1, 1, 0, 0]);
  });

  it('drives the analyser bands through the usual attack/release, frame by frame', () => {
    const fft = new FFTAnalyzer();
    fft.setBandCount(8);
    fft.setBandShape({ attackMs: 1, releaseMs: 1, gain: 1, floor: 0, thresholdDb: -90 });
    const l = levelsFromAnalysis(parseAudioAnalysis(analysis()));
    fft.attachOfflineLevels(l);
    expect(fft.running).toBe(true);
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      l.setFrame(i);
      fft.tick(1 / 24); // 41.7 ms against 1 ms constants: settles inside one frame
      seen.push(+fft.getEnvelope().toFixed(3));
    }
    expect(seen).toEqual([0, 0.5, 1, 0.25]);
  });

  it('fires the beat pulse on the frames the analysis marks, and only when beat is enabled', () => {
    let t = 0;
    useOfflineDeterminism(() => t, 1);
    const fft = new FFTAnalyzer();
    const l = levelsFromAnalysis(parseAudioAnalysis(analysis()));
    fft.attachOfflineLevels(l);
    const beat = new BeatDetector(fft);
    beat.useOfflineBeats(() => l.beat());
    const pulses: number[] = [];
    for (let i = 0; i < 4; i++) {
      l.setFrame(i);
      t = (i / 24) * 1000;
      beat.tick(1 / 24);
      pulses.push(+beat.pulse.toFixed(3));
    }
    expect(pulses).toEqual([0, 0, 0, 0]); // detector disabled (the project's beatEnabled)
    beat.setEnabled(true);
    for (let i = 0; i < 4; i++) {
      l.setFrame(i);
      t = (i / 24) * 1000;
      beat.tick(1 / 24);
      pulses[i] = +beat.pulse.toFixed(3);
    }
    // frame 1 fires; frame 2 decays by 4.5/s * 1/24 s; frame 3 fires again
    expect(pulses).toEqual([0, 1, +(1 - 4.5 / 24).toFixed(3), 1]);
  });
});

describe('push harness and presets', () => {
  it('joins harness URLs whatever the slashes', () => {
    expect(harnessUrl('http://127.0.0.1:9/h/', '/frame?i=3')).toBe('http://127.0.0.1:9/h/frame?i=3');
    expect(harnessUrl('/h', 'status')).toBe('/h/status');
  });

  it('resolves a built-in preset by id or name, and refuses an unknown name', async () => {
    const byId = await resolvePreset('classic-1974');
    expect(byId.colorMode).toBe('grayscale');
    expect(await resolvePreset('Classic 1974')).toBe(byId);
    await expect(resolvePreset('no-such-look')).rejects.toThrow(/neither a built-in/);
  });
});
