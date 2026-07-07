#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");

const SAMPLE_STEP_PX = 8.0;
const TOLERANCE_PX = 96.0;
const MIN_LEVEL_PASS_SCORE = 0.85;
const GEOMETRY_WEIGHT = 0.85;
const COUNT_WEIGHT = 0.15;

function loadJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function parsePoint(raw) {
  let x;
  let y;
  if (Array.isArray(raw) && raw.length >= 2) {
    [x, y] = raw;
  } else if (raw && typeof raw === "object") {
    x = raw.x;
    y = raw.y;
  } else {
    return null;
  }
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

function parsePoints(raw) {
  if (!Array.isArray(raw)) return [];
  const points = [];
  for (const item of raw) {
    const point = parsePoint(item);
    if (point) points.push(point);
  }
  return points;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizePrediction(data) {
  if (!isObject(data)) return {};
  let levels = data.levels ?? [];
  if (isObject(levels)) {
    levels = Object.entries(levels).map(([id, value]) => (
      isObject(value) ? { id, ...value } : { id, paths: value }
    ));
  }
  if (!Array.isArray(levels)) return {};

  const out = {};
  levels.forEach((level, index) => {
    if (!isObject(level)) return;
    let levelId = String(level.id ?? `level${index + 1}`);
    if (/^\d+$/.test(levelId)) levelId = `level${levelId}`;

    let rawPaths = level.paths;
    if (rawPaths == null && Object.hasOwn(level, "points")) {
      rawPaths = [{ points: level.points }];
    }
    if (isObject(rawPaths)) {
      rawPaths = Object.entries(rawPaths).map(([id, value]) => (
        isObject(value) ? { id, points: value.points } : { id, points: value }
      ));
    }
    if (!Array.isArray(rawPaths)) return;

    out[levelId] = rawPaths.map((rawPath) => (
      isObject(rawPath) ? parsePoints(rawPath.points) : parsePoints(rawPath)
    ));
  });
  return out;
}

function segmentDistance(point, a, b) {
  const [px, py] = point;
  const [ax, ay] = a;
  const [bx, by] = b;
  const dx = bx - ax;
  const dy = by - ay;
  const denom = dx * dx + dy * dy;
  if (denom <= 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / denom));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

function polylineDistance(point, polyline) {
  if (polyline.length === 0) return Infinity;
  if (polyline.length === 1) return Math.hypot(point[0] - polyline[0][0], point[1] - polyline[0][1]);
  let best = Infinity;
  for (let i = 0; i < polyline.length - 1; i += 1) {
    best = Math.min(best, segmentDistance(point, polyline[i], polyline[i + 1]));
  }
  return best;
}

function samplePolyline(polyline, step) {
  if (polyline.length <= 1) return [...polyline];
  const samples = [];
  for (let i = 0; i < polyline.length - 1; i += 1) {
    const a = polyline[i];
    const b = polyline[i + 1];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const slices = Math.max(1, Math.ceil(length / step));
    for (let j = 0; j < slices; j += 1) {
      const t = j / slices;
      samples.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  samples.push(polyline[polyline.length - 1]);
  return samples;
}

function mean(values) {
  return values.length === 0 ? Infinity : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function geometryDistance(reference, predicted) {
  const refSamples = samplePolyline(reference, SAMPLE_STEP_PX);
  const predSamples = samplePolyline(predicted, SAMPLE_STEP_PX);
  const refToPred = mean(refSamples.map((point) => polylineDistance(point, predicted)));
  const predToRef = mean(predSamples.map((point) => polylineDistance(point, reference)));
  return (0.7 * refToPred) + (0.3 * predToRef);
}

function scorePath(reference, predicted) {
  if (reference.length < 2 || predicted.length < 2) return [0.0, Infinity];
  const forward = geometryDistance(reference, predicted);
  const reverse = geometryDistance(reference, [...predicted].reverse());
  const distance = Math.min(forward, reverse);
  const geometryScore = Math.max(0, 1 - (distance / TOLERANCE_PX));
  const countScore = Math.min(reference.length, predicted.length) / Math.max(reference.length, predicted.length);
  const score = (GEOMETRY_WEIGHT * geometryScore) + (COUNT_WEIGHT * countScore);
  return [Math.max(0, Math.min(1, score)), distance];
}

function main() {
  if (process.argv.length !== 4) {
    console.error("usage: judge.js <expected-paths.json> <paths.json>");
    process.exit(2);
  }
  const outPath = process.env.METABENCH_OUT;
  if (!outPath) {
    console.error("METABENCH_OUT env var required");
    process.exit(2);
  }

  const start = process.hrtime.bigint();
  const reference = loadJson(process.argv[2]);
  let predictedByLevel = {};
  let parseError = null;
  try {
    predictedByLevel = normalizePrediction(loadJson(process.argv[3]));
  } catch (err) {
    parseError = err.message;
  }

  const failures = [];
  const levelScores = [];
  for (const refLevel of reference.levels) {
    const levelId = refLevel.id;
    const refPaths = refLevel.paths.map((path) => parsePoints(path.points));
    const predPaths = predictedByLevel[levelId] ?? [];
    const pathScores = [];
    const pathDetails = [];
    const denominator = Math.max(refPaths.length, predPaths.length, 1);

    for (let i = 0; i < Math.min(refPaths.length, predPaths.length); i += 1) {
      const [score, distance] = scorePath(refPaths[i], predPaths[i]);
      pathScores.push(score);
      pathDetails.push(`path${i}=${score.toFixed(3)}@${distance.toFixed(1)}px`);
    }
    for (let i = predPaths.length; i < refPaths.length; i += 1) {
      pathScores.push(0);
      pathDetails.push(`path${i}=missing`);
    }
    for (let i = refPaths.length; i < predPaths.length; i += 1) {
      pathScores.push(0);
      pathDetails.push(`path${i}=extra`);
    }

    const levelScore = pathScores.reduce((sum, score) => sum + score, 0) / denominator;
    levelScores.push(levelScore);
    if (levelScore < MIN_LEVEL_PASS_SCORE) {
      failures.push({
        name: `${levelId} ${refLevel.name ?? ""}`.trim(),
        expected: `>= ${MIN_LEVEL_PASS_SCORE.toFixed(3)}`,
        actual: `${levelScore.toFixed(3)} (${pathDetails.join(", ")})`,
        message: parseError ? "invalid JSON" : "path geometry below threshold",
      });
    }
  }

  const total = 100 * reference.levels.length;
  const passed = Math.max(0, Math.min(total, Math.round(levelScores.reduce((sum, score) => sum + score, 0) * 100)));
  const failed = total - passed;
  const score = levelScores.length === 0 ? 0 : (levelScores.reduce((sum, value) => sum + value, 0) / levelScores.length) * 100;
  const result = {
    passed,
    failed,
    total,
    completion: total === 0 ? 0 : (passed / total) * 100,
    score: Math.round(Math.max(0, Math.min(100, score))),
    score_label: "path geometry",
    failures,
    duration_seconds: Number(process.hrtime.bigint() - start) / 1e9,
  };
  writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");
  console.error(`[judge] score=${passed}/${total} failures=${failures.length}`);
}

main();
