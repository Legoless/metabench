# python:3.11 for astropy 5.2.x wheel compatibility (matches the pinned checkout's
# era). astropy + a pinned numpy are baked in so the sandboxed (no-network) judge
# can run separability_matrix against the agent's separable.py offline.
FROM python:3.11-slim

RUN pip install --no-cache-dir "astropy==5.2.2" "numpy==1.24.4"
