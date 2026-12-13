/**
 * Offline render: a per-frame audio analysis (beat / onset / loudness, optionally bands) that
 * stands in for live audio. The alternative to fft_frames.bin when all a driver has is a
 * music track's analysis, not a reconstruction of Chrome's AnalyserNode.
 *
 * File (`"audio"` in the job JSON):
 *
 *   { "format": "rutt-audio-analysis", "version": 1, "fps": 24, "frameCount": 480,
 *     "loudness": [0..1 x frameCount],
 *     "beat":     [0|1  x frameCount],
 *     "onset":    [0..1 x frameCount],          optional
 *     "bands":    [[0..1 x B] x frameCount] }   optional, B >= 1, low to high
 *
 * What it drives (FFTAnalyzer.attachOfflineLevels, BeatDetector.useOfflineBeats):
 *   - the analyser's raw band levels: `bands` resampled to the project's band count when
 *     given, otherwise `loudness` in every band. The project's attack/release, gain and floor
 *     then apply as live, so the envelope (`audio` source), `audioBand` slots and every graph
 *     audio node read the analysis through their usual code.
 *   - the beat pulse: a frame with beat = 1 fires the pulse (the project's `beatEnabled`
 *     still gates it, as live). The spectral-flux detector does not run.
 *   - `onset` is NOT read by the app: it is carried for drivers and validation. A look that
 *     wants transients uses the beat pulse or the graph's onset node (which fires on it).
 *
 * Values outside 0..1, a non-finite number or a length that is not frameCount are errors:
 * the render fails naming the field and frame, never clamps.
 */

export const AUDIO_ANALYSIS_FORMAT = 'rutt-audio-analysis';

export interface AudioAnalysis {
  format: typeof AUDIO_ANALYSIS_FORMAT;
  version: 1;
  fps: number;
  frameCount: number;
  loudness: number[];
  beat: number[];
  onset?: number[];
  bands?: number[][];
}

function unitSeries(name: string, v: unknown, n: number): number[] {
  if (!Array.isArray(v)) throw new Error(`audio analysis: "${name}" must be an array`);
  if (v.length !== n) throw new Error(`audio analysis: "${name}" has ${v.length} frames, frameCount is ${n}`);
  for (let i = 0; i < n; i++) {
    const x = v[i];
    if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1) {
      throw new Error(`audio analysis: ${name}[${i}] = ${JSON.stringify(x)} is not a number in 0..1`);
    }
  }
  return v as number[];
}

/** Validate a parsed analysis file. Throws naming the first problem. */
export function parseAudioAnalysis(raw: unknown): AudioAnalysis {
  if (!raw || typeof raw !== 'object') throw new Error('audio analysis: not a JSON object');
  const o = raw as Record<string, unknown>;
  if (o.format !== AUDIO_ANALYSIS_FORMAT) throw new Error(`audio analysis: format must be "${AUDIO_ANALYSIS_FORMAT}"`);
  if (o.version !== 1) throw new Error(`audio analysis: version ${JSON.stringify(o.version)} is not supported (1)`);
  const fps = o.fps, n = o.frameCount;
  if (typeof fps !== 'number' || !(fps > 0)) throw new Error('audio analysis: fps must be a positive number');
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw new Error('audio analysis: frameCount must be a positive integer');
  const out: AudioAnalysis = {
    format: AUDIO_ANALYSIS_FORMAT, version: 1, fps, frameCount: n,
    loudness: unitSeries('loudness', o.loudness, n),
    beat: unitSeries('beat', o.beat, n),
  };
  for (let i = 0; i < n; i++) {
    if (out.beat[i] !== 0 && out.beat[i] !== 1) throw new Error(`audio analysis: beat[${i}] must be 0 or 1`);
  }
  if (o.onset !== undefined) out.onset = unitSeries('onset', o.onset, n);
  if (o.bands !== undefined) {
    if (!Array.isArray(o.bands) || o.bands.length !== n) throw new Error(`audio analysis: "bands" must have frameCount (${n}) rows`);
    const b = Array.isArray(o.bands[0]) ? (o.bands[0] as unknown[]).length : 0;
    if (b < 1) throw new Error('audio analysis: bands[0] must be a non-empty array');
    o.bands.forEach((row, i) => {
      if (!Array.isArray(row) || row.length !== b) throw new Error(`audio analysis: bands[${i}] must have ${b} values like bands[0]`);
      unitSeries(`bands[${i}]`, row, b);
    });
    out.bands = o.bands as number[][];
  }
  return out;
}

/**
 * Resample B source bands into out.length target bands, low to high: target band k takes the
 * mean of the source bands its span [k*B/N, (k+1)*B/N) overlaps, weighted by overlap. Equal
 * counts copy; a single source band fills every target.
 */
export function resampleBands(src: ArrayLike<number>, out: Float32Array): void {
  const B = src.length, N = out.length;
  for (let k = 0; k < N; k++) {
    const a = (k * B) / N, b = ((k + 1) * B) / N;
    let sum = 0, w = 0;
    for (let j = Math.floor(a); j < Math.min(B, Math.ceil(b)); j++) {
      const ov = Math.min(b, j + 1) - Math.max(a, j);
      if (ov > 0) { sum += src[j] * ov; w += ov; }
    }
    out[k] = w > 0 ? sum / w : 0;
  }
}

/** What FFTAnalyzer / BeatDetector read in offline mode, one frame at a time. */
export interface OfflineLevelsSource {
  /** Raw band levels (0..1) of the current frame, written into `out` (the project's band count). */
  levels(out: Float32Array): void;
  /** True when the current frame is on a beat. */
  beat(): boolean;
}

export interface FramedLevels extends OfflineLevelsSource {
  fps: number;
  frameCount: number;
  setFrame(i: number): void;
}

/** A levels source over an analysis; `setFrame(i)` selects frame i (clamped to the file). */
export function levelsFromAnalysis(a: AudioAnalysis): FramedLevels {
  let cur = 0;
  return {
    fps: a.fps,
    frameCount: a.frameCount,
    setFrame(i: number) { cur = Math.min(Math.max(0, i | 0), a.frameCount - 1); },
    levels(out: Float32Array) {
      if (a.bands) resampleBands(a.bands[cur], out);
      else out.fill(a.loudness[cur]);
    },
    beat() { return a.beat[cur] === 1; },
  };
}
