# KingdomSlashers Enemy Pathways

You are given five KingdomSlashers level background images in `maps/` and a `levels.json` file describing the level ids, names, image paths, dimensions, and expected number of enemy paths per level.

Your task is to infer the centerline enemy route(s) visible on each background image and write them to `paths.json`.

Use this exact output shape:

```json
{
  "schema": "kingdomslashers/pathways/v1",
  "levels": [
    {
      "id": "level1",
      "paths": [
        {
          "id": "path0",
          "points": [[0, 328], [154, 358]]
        }
      ]
    }
  ]
}
```

Rules:
- Coordinates are pixel coordinates in the original image, origin at the top-left.
- Use the 1536x1024 coordinate system from `levels.json`.
- Trace the center of each visible enemy road/path, not the road edge.
- Preserve one path object per expected path. Name them `path0`, `path1`, etc.
- Put points in enemy travel order, from entrance edge toward the exit/gate when that is visually inferable.
- Use enough points to follow the bends. A straight segment only needs endpoints; curves need more points.
- Do not include tower spots, decorative trails, UI, or non-enemy movement hints.

When you are done, your final response must include this completion contract:

```json
{
  "schema": "metabench/completion/v1",
  "implementations": [
    {
      "language": "json",
      "file": "paths.json",
      "description": "Predicted KingdomSlashers enemy path polylines for all five levels."
    }
  ],
  "notes": "Any assumptions or limitations."
}
```
