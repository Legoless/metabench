#!/usr/bin/env python3
from __future__ import annotations

import json
import math
import os
import sys
import time
from typing import Any

SAMPLE_STEP_PX = 8.0
TOLERANCE_PX = 96.0
MIN_LEVEL_PASS_SCORE = 0.85
GEOMETRY_WEIGHT = 0.85
COUNT_WEIGHT = 0.15


def load_json(path: str) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def parse_point(raw: Any) -> tuple[float, float] | None:
    if isinstance(raw, list) and len(raw) >= 2:
        x, y = raw[0], raw[1]
    elif isinstance(raw, dict):
        x, y = raw.get("x"), raw.get("y")
    else:
        return None
    if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
        return None
    if not math.isfinite(float(x)) or not math.isfinite(float(y)):
        return None
    return (float(x), float(y))


def parse_points(raw: Any) -> list[tuple[float, float]]:
    if not isinstance(raw, list):
        return []
    points: list[tuple[float, float]] = []
    for item in raw:
        point = parse_point(item)
        if point is not None:
            points.append(point)
    return points


def normalize_prediction(data: Any) -> dict[str, list[list[tuple[float, float]]]]:
    if not isinstance(data, dict):
        return {}
    levels = data.get("levels", [])
    if isinstance(levels, dict):
        levels = [{"id": k, **(v if isinstance(v, dict) else {"paths": v})} for k, v in levels.items()]
    if not isinstance(levels, list):
        return {}

    out: dict[str, list[list[tuple[float, float]]]] = {}
    for index, level in enumerate(levels, start=1):
        if not isinstance(level, dict):
            continue
        raw_id = level.get("id", f"level{index}")
        level_id = str(raw_id)
        if level_id.isdigit():
            level_id = f"level{level_id}"

        raw_paths = level.get("paths")
        if raw_paths is None and "points" in level:
            raw_paths = [{"points": level.get("points")}]
        if isinstance(raw_paths, dict):
            raw_paths = [{"id": k, "points": v.get("points") if isinstance(v, dict) else v} for k, v in raw_paths.items()]
        if not isinstance(raw_paths, list):
            continue

        paths: list[list[tuple[float, float]]] = []
        for raw_path in raw_paths:
            if isinstance(raw_path, dict):
                points = parse_points(raw_path.get("points"))
            else:
                points = parse_points(raw_path)
            paths.append(points)
        out[level_id] = paths
    return out


def segment_distance(point: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
    px, py = point
    ax, ay = a
    bx, by = b
    dx = bx - ax
    dy = by - ay
    denom = dx * dx + dy * dy
    if denom <= 0:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / denom))
    cx = ax + t * dx
    cy = ay + t * dy
    return math.hypot(px - cx, py - cy)


def polyline_distance(point: tuple[float, float], polyline: list[tuple[float, float]]) -> float:
    if len(polyline) == 0:
        return float("inf")
    if len(polyline) == 1:
        return math.hypot(point[0] - polyline[0][0], point[1] - polyline[0][1])
    return min(segment_distance(point, polyline[i], polyline[i + 1]) for i in range(len(polyline) - 1))


def sample_polyline(polyline: list[tuple[float, float]], step: float) -> list[tuple[float, float]]:
    if len(polyline) <= 1:
        return list(polyline)
    samples: list[tuple[float, float]] = []
    for i in range(len(polyline) - 1):
        a = polyline[i]
        b = polyline[i + 1]
        length = math.hypot(b[0] - a[0], b[1] - a[1])
        slices = max(1, int(math.ceil(length / step)))
        for j in range(slices):
            t = j / slices
            samples.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
    samples.append(polyline[-1])
    return samples


def mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else float("inf")


def geometry_distance(reference: list[tuple[float, float]], predicted: list[tuple[float, float]]) -> float:
    ref_samples = sample_polyline(reference, SAMPLE_STEP_PX)
    pred_samples = sample_polyline(predicted, SAMPLE_STEP_PX)
    ref_to_pred = mean([polyline_distance(p, predicted) for p in ref_samples])
    pred_to_ref = mean([polyline_distance(p, reference) for p in pred_samples])
    return (0.7 * ref_to_pred) + (0.3 * pred_to_ref)


def score_path(reference: list[tuple[float, float]], predicted: list[tuple[float, float]]) -> tuple[float, float]:
    if len(reference) < 2 or len(predicted) < 2:
        return 0.0, float("inf")

    forward = geometry_distance(reference, predicted)
    reverse = geometry_distance(reference, list(reversed(predicted)))
    distance = min(forward, reverse)
    geometry_score = max(0.0, 1.0 - (distance / TOLERANCE_PX))
    count_score = min(len(reference), len(predicted)) / max(len(reference), len(predicted))
    score = (GEOMETRY_WEIGHT * geometry_score) + (COUNT_WEIGHT * count_score)
    return max(0.0, min(1.0, score)), distance


def main() -> int:
    start = time.monotonic()
    reference_path = sys.argv[1]
    responses_path = sys.argv[2]
    out_path = os.environ["METABENCH_OUT"]
    reference = load_json(reference_path)

    try:
        prediction = load_json(responses_path)
        predicted_by_level = normalize_prediction(prediction)
        parse_error = None
    except Exception as err:
        predicted_by_level = {}
        parse_error = str(err)

    failures = []
    level_scores: list[float] = []
    for ref_level in reference["levels"]:
        level_id = ref_level["id"]
        ref_paths = [parse_points(path["points"]) for path in ref_level["paths"]]
        pred_paths = predicted_by_level.get(level_id, [])
        path_scores: list[float] = []
        path_details: list[str] = []
        denominator = max(len(ref_paths), len(pred_paths), 1)

        for i in range(min(len(ref_paths), len(pred_paths))):
            score, distance = score_path(ref_paths[i], pred_paths[i])
            path_scores.append(score)
            path_details.append(f"path{i}={score:.3f}@{distance:.1f}px")
        for i in range(len(pred_paths), len(ref_paths)):
            path_scores.append(0.0)
            path_details.append(f"path{i}=missing")
        if len(pred_paths) > len(ref_paths):
            for i in range(len(ref_paths), len(pred_paths)):
                path_scores.append(0.0)
                path_details.append(f"path{i}=extra")

        level_score = sum(path_scores) / denominator
        level_scores.append(level_score)
        if level_score < MIN_LEVEL_PASS_SCORE:
            message = "invalid JSON" if parse_error else "path geometry below threshold"
            failures.append({
                "name": f"{level_id} {ref_level.get('name', '')}".strip(),
                "expected": f">= {MIN_LEVEL_PASS_SCORE:.3f}",
                "actual": f"{level_score:.3f} ({', '.join(path_details)})",
                "message": message,
            })

    total = 100 * len(reference["levels"])
    passed = round(sum(level_scores) * 100)
    passed = max(0, min(total, passed))
    failed = total - passed
    score = (sum(level_scores) / len(level_scores)) * 100 if level_scores else 0.0
    result = {
        "passed": passed,
        "failed": failed,
        "total": total,
        "completion": (passed / total) * 100 if total else 0.0,
        "score": int(round(max(0.0, min(100.0, score)))),
        "score_label": "path geometry",
        "failures": failures,
        "duration_seconds": time.monotonic() - start,
    }
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2)
    print(f"[judge] score={passed}/{total} failures={len(failures)}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
