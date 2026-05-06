# Multi-runtime image: Python (Flask backend) + Node (genlayer-js helper).
# The /api/final-guess route shells out to scripts/gl_play.mjs, which is why
# we need both runtimes in one container.

FROM python:3.11-slim

# --- Node 20 (for scripts/gl_play.mjs + genlayer-js) ----------------------
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# --- Python deps ---------------------------------------------------------
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# --- Node deps -----------------------------------------------------------
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# --- App source ----------------------------------------------------------
COPY . .

# Render injects PORT at runtime; bind to all interfaces.
ENV HOST=0.0.0.0
ENV PYTHONUNBUFFERED=1

EXPOSE 5000

# Use gunicorn for a production-grade WSGI server. The /api/final-guess
# route can take 30-90s, so use a long worker timeout.
RUN pip install --no-cache-dir gunicorn==23.0.0
CMD ["sh", "-c", "gunicorn --bind 0.0.0.0:${PORT:-5000} --workers 2 --threads 4 --timeout 180 app:app"]
