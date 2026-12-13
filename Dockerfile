# ==============================================================================
# cazador-de-chambas-v2 — Imagen Docker lista para Dokploy / VPS
# Incluye Node.js 24 (node:sqlite nativo), Playwright Chromium y soporte
# opcional bajo demanda para noVNC (activado solo cuando ENABLE_VNC=true).
# ==============================================================================
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    DATA_DIR=/app/.data \
    PRIVATE_DIR=/app/private \
    HEADLESS=true \
    ENABLE_VNC=false

WORKDIR /app

# Dependencias del sistema para gestión limpia de procesos (tini), zonas horarias (tzdata) y visor noVNC opcional
RUN apt-get update && apt-get install -y --no-install-recommends \
      tini \
      tzdata \
      ca-certificates \
      openssl \
      xvfb \
      fluxbox \
      x11vnc \
      novnc \
      websockify \
    && rm -rf /var/lib/apt/lists/*

# Instalar dependencias de Node (incluye devDependencies temporalmente para compilar TypeScript aunque NODE_ENV=production)
COPY package.json package-lock.json ./
RUN npm ci --include=dev

# Instalar Chromium y sus librerías nativas oficiales de Playwright
RUN npx playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

# Copiar código fuente, plantillas públicas y script de arranque
COPY tsconfig.json ./
COPY src ./src
COPY config ./config
COPY docker/entrypoint.sh ./docker/entrypoint.sh

# Compilar TypeScript, limpiar devDependencies y asegurar formato Unix (LF) en el entrypoint
RUN npm run build \
    && npm prune --omit=dev \
    && sed -i 's/\r$//' /app/docker/entrypoint.sh \
    && chmod +x /app/docker/entrypoint.sh \
    && mkdir -p /app/.data /app/private

# Puerto interno de noVNC (solo activo cuando ENABLE_VNC=true; no exponer públicamente)
EXPOSE 6080

ENTRYPOINT ["/usr/bin/tini", "--", "/app/docker/entrypoint.sh"]
