# 🎯 Cazador de Chambas V2 — Agente de Búsqueda

**Cazador de Chambas** es un **agente autónomo modular** diseñado para buscar ofertas laborales en **Computrabajo**, **Bumeran** e **Indeed**, evaluar semánticamente su compatibilidad contra el CV y las reglas de carrera del candidato mediante IA, y ejecutar acciones reales en el navegador para completar postulaciones — todo orquestado desde un proceso standalone de **NestJS 11**, con memoria persistente en **SQLite nativo (`node:sqlite`)**, control conversacional por **Telegram (Tool Calling)** y despliegue listo para **entorno local o VPS (Docker / Dokploy)**.

> Diseñado para automatizar búsquedas laborales multi-portal con **arquitectura limpia**, **bajo consumo de tokens**, **seguridad por diseño** y **control total** desde consola o Telegram.

---

## ✨ Características principales

- **🌐 Arquitectura multi-portal extensible**: incluye adaptadores dedicados para **Computrabajo**, **Bumeran** e **Indeed** bajo una interfaz común (`JobPortalAdapter`), lo que permite incorporar nuevos portales sin modificar el orquestador ni el motor de IA.
- **🧠 Razonamiento semántico contra el perfil del candidato**: evalúa cada oferta contra el CV (`private/cv.md`) y las reglas estructuradas (`private/profile.json`: experiencia por tecnología, expectativas salariales multi-moneda `ARS`/`USD`/`EUR`, `excludedLocations`, `workModeRules` y `decisionRules`), emitiendo puntaje (`0–100`) y justificación. Soporta jornadas **full-time, medio tiempo (part-time) y freelance/por horas** con escalado salarial proporcional automático, y aplica `excludedLocations` como exclusión estricta para modalidades presenciales/híbridas sin restringir puestos 100% remotos.
- **⚡ Pipeline en cascada (0 tokens desperdiciados)**:
  1. **Memoria persistente en SQLite**: deduplica por clave compuesta `portal:id` y omite ofertas ya evaluadas con la misma política (`policyHash`), descartadas por idioma, revisadas por humano o ya postuladas.
  2. **Filtro rápido de idioma**: descarta descripciones en idiomas excluidos (`private/keywords.json`) antes de consultar al LLM.
  3. **Evaluación con IA**: analiza semánticamente título, descripción, stack, experiencia, modalidad y ubicación sobre las ofertas nuevas que superaron el filtro de idioma.
- **📋 Resumen inteligente de ofertas no postuladas**: al finalizar cada búsqueda, envía por Telegram un listado con el motivo y el enlace de las ofertas nuevas que no se postularon, registrándolas en SQLite (`notified_not_applied`) para evitar notificaciones repetidas en ciclos posteriores.
- **🤖 Acciones en formularios dinámicos de postulación**:
  - Soporta postulación directa en un clic (incluyendo **Postulación rápida** en Bumeran), formularios multi-paso (incluyendo **Indeed SmartApply** en pestaña secundaria con cierre automático al finalizar), preguntas del empleador (`text`, `number`, `tel`, `email`, `textarea`, `select`, `radio`, `checkbox`, `file`) y detección automática de ofertas con redirección a sitios externos (notificadas por Telegram sin intentar automatizarlas).
  - Verifica el estado de postulación acotado al panel de detalle del aviso, combina razonamiento IA + caché de respuestas en SQLite (`answer_cache`) + validación estricta con **Zod 4**, devuelve cifras limpias en preguntas salariales/numéricas, evita resubir el CV si ya figura cargado en la cuenta y solicita intervención humana cuando falta un dato obligatorio.
- **🛡️ Modos progresivos, arranque resiliente y guardrails en vivo**:
  - `dry-run`: evalúa ofertas con IA sin abrir formularios ni postular.
  - `fill-and-pause`: completa preguntas con IA y pausa antes de enviar para confirmación manual.
  - `auto-submit`: postula automáticamente cuando la confianza es alta, respetando límites por búsqueda y por día.
  - **Arranque resiliente en modo `daemon`**: si faltan archivos en `private/`, no hay búsquedas habilitadas o existe un error de configuración, el proceso mantiene activo el polling de Telegram, informa el detalle por chat y permite corregir o adjuntar los archivos para reanudar automáticamente sin entrar en bucles de reinicio.
  - **Gestión de memoria**: recicla Chromium al finalizar cada búsqueda para liberar la RAM acumulada por las SPA y cierra el navegador por completo entre ciclos.
- **💬 Agente conversacional en Telegram (Tool Calling)**:
  - Control remoto en lenguaje natural incluso durante una búsqueda: gestionar frases del filtro de idioma (aplican al pasar de página), administrar datos extra en memoria persistente (`set_memory` / `list_memory` / `delete_memory`), activar/desactivar portales completos (`computrabajo`, `bumeran`, `indeed`), consultar portales activos, resetear ofertas fallidas/pendientes de un portal, programar horarios fijos o intervalos, consultar estadísticas por portal, postular a una URL puntual, abrir login manual, consultar cómo actualizar archivos privados y detener o iniciar ciclos con `detener` / `iniciar`.
  - **Carga y actualización remota de `private/`**: permite enviar `cv.md`, `profile.json`, `searches.json`, `keywords.json` y el `.pdf` como adjuntos en el chat autorizado (validados con lista blanca, firma mágica PDF y Zod antes de guardarse).

---

## 🛠️ Stack tecnológico

| Capa | Tecnología | Rol |
| --- | --- | --- |
| **Runtime & Lenguaje** | Node.js 24+ (ESM) + TypeScript 5.9 (strict) | Ejecución moderna con tipado estricto y cero dependencias nativas extra. |
| **Framework** | NestJS 11 (`createApplicationContext`) | Inyección de dependencias, modularidad y apagado limpio sin servidor HTTP innecesario. |
| **Automatización Web** | Playwright + Chromium | Perfil persistente compartido entre portales con red nativa de Chromium. |
| **Persistencia** | SQLite nativo (`node:sqlite`, modo WAL) | Historial multi-portal (`portal:id`), postulaciones, caché de respuestas, agenda y eventos en un solo archivo. |
| **Validación** | Zod 4 | Contratos estrictos para `.env`, archivos privados, tool calls y respuestas JSON de IA. |
| **IA (LLM)** | API OpenAI-compatible | Funciona con cualquier proveedor (NVIDIA NIM, Ollama, LM Studio, OpenAI, Gemini, OpenRouter, Groq, etc.), limpiando bloques `<think>` y markdown. |
| **Mensajería** | Telegram Bot API (nativo `fetch`) | Alertas en vivo, agente conversacional y recepción segura de archivos privados (solo polling saliente, sin webhooks ni puertos). |
| **Contenedores & Visor** | Docker + Docker Compose + `tini` + `Xvfb`/`x11vnc`/`noVNC` | Despliegue reproducible en VPS / Dokploy con visor noVNC bajo demanda (`ENABLE_VNC=true/false`). |
| **Calidad** | ESLint 10 + `node:test` + `tsx` | Typecheck, lint y suite de pruebas unitarias y de integración. |

---

## 📋 Requisitos previos

- **Para ejecución local:** Node.js `>= 24.0.0` (requerido para `node:sqlite`).
- **Para VPS:** Docker / Docker Compose o **Dokploy**.
- **Proveedor de IA:** API key de un proveedor OpenAI-compatible (ej. [NVIDIA Build / NIM](https://build.nvidia.com/), OpenAI, Gemini, OpenRouter, Groq) **o** un servidor local (**Ollama** / **LM Studio**).
- **Telegram** *(opcional en local, recomendado en VPS)*: un bot creado con `@BotFather` y tu `Chat ID` (`@userinfobot`).

---

## 💻 Instalación y uso en Local

### 1. Instalar dependencias y navegador
```bash
npm install
npm run browser:install
```

### 2. Configurar variables de entorno (`.env`)
Copiar la plantilla y completar las credenciales del proveedor de IA, los límites de ejecución y (opcionalmente) Telegram:
```bash
cp .env.example .env
```

Ejemplos de `LLM_BASE_URL`:
- **NVIDIA NIM**: `https://integrate.api.nvidia.com/v1`
- **Ollama (local)**: `http://localhost:11434/v1`
- **LM Studio (local)**: `http://127.0.0.1:1234/v1`
- **OpenAI**: `https://api.openai.com/v1`

> **Nota para modelos de razonamiento (*thinking*):** se recomienda mantener `LLM_USE_JSON_MODE=false` y `LLM_MAX_TOKENS=8192` para que el razonamiento interno no trunque la salida JSON.

### 3. Crear los archivos privados (`private/`) a partir de `config/`
La carpeta `private/` está excluida en `.gitignore` y `.dockerignore` para proteger los datos personales del candidato. La carpeta **`config/`** contiene las plantillas listas para copiar y adaptar:

| Plantilla en `config/` | Archivo destino en `private/` | Propósito |
| --- | --- | --- |
| `config/cv.example.md` | `private/cv.md` | CV en texto/markdown utilizado por la IA para evaluar compatibilidad y responder formularios. |
| `config/profile.example.json` | `private/profile.json` | Perfil estructurado (contacto, años por tecnología, salarios multi-moneda, disponibilidad, `excludedLocations`, `workModeRules` y `decisionRules`). |
| `config/searches.example.json` | `private/searches.json` | URLs de búsqueda configuradas por portal (`computrabajo` / `bumeran` / `indeed`) con los filtros nativos deseados. |
| `config/keywords.example.json` | `private/keywords.json` | Lista editable de frases para el filtro local de idioma (`language`). |
| *(opcional)* | `private/<cv>.pdf` | CV en PDF para adjuntar en formularios que lo soliciten (referenciado en `cvPdfPath` dentro de `profile.json`). |

### 4. Validar entorno, guardar sesiones y arrancar
```bash
# Valida .env y todos los archivos en private/
npm run cli -- check-config

# Prueba conectividad y salida JSON del modelo de IA configurado
npm run cli -- test-llm

# (Opcional) Envía un mensaje de prueba a tu Telegram
npm run cli -- test-telegram

# Abre Chromium visible una sola vez para iniciar sesión en Computrabajo, Bumeran e Indeed
npm run cli -- login

# Arranca el agente continuo (auto-submit + Telegram)
npm run start           # en segundo plano (headless)
npm run start:visible   # con ventana de Chrome visible
```

---

## ☁️ Despliegue en VPS con Dokploy (Docker Compose)

El proyecto incluye `Dockerfile`, `docker/entrypoint.sh`, `.dockerignore` y `docker-compose.yml` listos para correr en un **único contenedor** que integra el agente multi-portal, SQLite persistente, perfil persistente de Chromium y un **visor noVNC opcional por variable de entorno**.

### 1. Crear el servicio en Dokploy
1. En Dokploy, crear un servicio de tipo **Compose** conectado al repositorio Git (Dokploy detecta `docker-compose.yml` y construye con `Dockerfile`).
2. En la pestaña **Environment**, cargar las variables basadas en `.env.example`:
   - `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`
   - `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` *(requeridos para gestión remota y carga de archivos)*
   - `TZ` *(zona horaria IANA, ej. `America/Argentina/Buenos_Aires`, `Europe/Madrid`, `America/Bogota`, para alinear horarios fijos y logs)*
   - `CONTAINER_MEM_LIMIT` / `CONTAINER_MEMSWAP_LIMIT` *(opcionales; defaults `2048m` y `3072m`)*
   - Para el **primer arranque (login inicial y verificación visual)**:
     ```env
     APPLY_MODE=auto-submit
     HEADLESS=false
     ENABLE_VNC=true
     VNC_PASSWORD=clave-segura
     VNC_PORT=6081
     ```
3. Ejecutar **Deploy**. Dokploy crea dos volúmenes persistentes (`cazador_data` para SQLite + sesiones de Chromium, y `cazador_private` para los archivos privados), preservando los datos entre despliegues.

### 2. Carga remota de `private/` por Telegram (sin SSH ni SFTP)
Al detectar que `private/` está vacío o contiene un error de configuración en modo `daemon`, el agente permanece activo escuchando Telegram e informa el estado en el chat autorizado.
1. Adjuntar en el chat autorizado: `cv.md`, `profile.json`, `searches.json`, `keywords.json` (y opcionalmente el `.pdf`).
2. Cada archivo se valida con lista blanca + esquema **Zod** (y firma `%PDF-` para PDFs) antes de guardarse en el volumen persistente.
3. Al completarse los archivos obligatorios, el agente inicia automáticamente. Cualquier archivo puede reenviarse posteriormente para actualizarse.

### 3. Login inicial y verificación visual vía túnel SSH seguro (noVNC)
Por seguridad, `docker-compose.yml` enlaza el puerto noVNC (`VNC_PORT`, por defecto `6081`) **únicamente a `127.0.0.1`** dentro del VPS (**0 puertos expuestos a Internet**).

1. Abrir un túnel SSH cifrado hacia el VPS:
   ```bash
   ssh -L 6081:127.0.0.1:6081 usuario@servidor-vps
   ```
   *(Agregar `-p <puerto_ssh>` si el servidor utiliza un puerto SSH personalizado).*
2. Acceder en el navegador local a `http://localhost:6081/vnc.html` e ingresar `VNC_PASSWORD`.
3. Cuando el agente detecta falta de sesión en Computrabajo, Bumeran o Indeed (o mediante `login computrabajo` / `login bumeran` / `login indeed` en Telegram), abre la pantalla de acceso en Chrome y notifica por Telegram. Tras iniciar sesión manualmente y responder **`listo`** en Telegram, las sesiones quedan persistidas en el volumen.

### 4. Operación 24/7 con ahorro de RAM
Una vez guardadas las sesiones:
1. En Dokploy → **Environment**, configurar:
   ```env
   ENABLE_VNC=false
   HEADLESS=false
   ```
   *(Con `ENABLE_VNC=false` y `HEADLESS=false`, el contenedor inicia únicamente una pantalla virtual mínima `Xvfb` de ~15 MB sin VNC ni puertos abiertos, evitando rechazos `403 Forbidden` de WAF sobre navegadores `--headless`. Si los portales aceptan `HEADLESS=true`, también es compatible).*
2. Ejecutar **Deploy** (o **Redeploy**) en Dokploy para aplicar las nuevas variables *(un `Stop + Start` conserva el entorno anterior)*. Chromium se cierra automáticamente entre ciclos para liberar RAM.

> **Convivencia Local vs VPS:** antes de realizar pruebas locales con el **mismo** bot de Telegram, detener el servicio en Dokploy para evitar conflictos de polling (`409 Conflict`) o sesiones simultáneas desde distintas IPs.

---

## 🎮 Comandos CLI (uso local)

| Comando | Descripción |
| --- | --- |
| `npm run cli -- check-config` | Valida `.env`, CV, perfil, búsquedas multi-portal y keywords. |
| `npm run cli -- test-llm` | Envía una prueba controlada al proveedor LLM y valida la salida JSON. |
| `npm run cli -- test-telegram` | Envía un mensaje de prueba al chat de Telegram configurado en `.env`. |
| `npm run cli -- login [computrabajo\|bumeran\|indeed]` | Abre Chromium visible con perfil persistente para iniciar sesión en todos los portales o en uno puntual. |
| `npm run cli -- run` | Ejecuta una búsqueda usando el `APPLY_MODE` configurado en `.env`. |
| `npm run cli -- run --mode=dry-run` | Solo busca, filtra y evalúa ofertas con IA sin abrir formularios. |
| `npm run cli -- run --mode=fill-and-pause` | Completa preguntas de postulación con IA y pausa antes de enviar para confirmación manual. |
| `npm run cli -- run --mode=auto-submit` | Postula automáticamente cuando la confianza es alta (pausa si `needsHuman=true`). |
| `npm run cli -- apply-url <url> [--mode=...]` | Abre una oferta puntual de Computrabajo, Bumeran o Indeed ignorando filtros y ejecuta la postulación con IA. |
| `npm run cli -- inspect-dom <portal\|url>` | Inspecciona enlaces y botones visibles en vivo para diagnosticar o calibrar selectores. |
| `npm run cli -- daemon [--mode=...] [--headless\|--visible]` | Corre ciclos automáticos según la programación activa (cerrando Chromium entre ciclos) escuchando Telegram en tiempo real. |
| `npm run start` | Compila y arranca el agente completo en segundo plano (`--headless` + `--mode=auto-submit` + Telegram). |
| `npm run start:visible` | Igual que `npm run start`, pero con la ventana de Chromium visible (`--visible`). |
| `npm run cli -- stats` | Muestra métricas de ofertas por portal y estado, postulaciones del día, búsquedas y últimos errores. |
| `npm run check` | Ejecuta `typecheck`, `lint`, `test` y `build`. |

---

## 💬 Agente conversacional en Telegram (Tool Calling)

Cuando corre en modo `daemon` con Telegram habilitado, podés hablarle en lenguaje natural incluso mientras está buscando:

- **Control inmediato**: comandos `iniciar` para lanzar una búsqueda fuera de horario, `detener` / `parar` para frenar la búsqueda actual, o `login computrabajo` / `login bumeran` / `login indeed` / `login` para abrir la web del portal en Chrome/noVNC, iniciar sesión manualmente y guardar cookies (luego responder `listo`).
- **Gestión de portales**:
  - *"Qué portales están activos?"* / *"Por qué sitios buscás trabajo?"*
  - *"No busques en indeed"* / *"Volvé a buscar en indeed"* (activa o desactiva todas las búsquedas de un portal persistiendo el cambio en `private/searches.json`).
  - *"Reseteá las postulaciones de indeed"* (vuelve a poner en estado pendiente las ofertas marcadas como aplicadas o fallidas de ese portal).
- **Filtro de idioma en vivo** *(aplica al pasar de página en la misma búsqueda)*:
  - *"Agregá 'we are hiring' al filtro de idioma"* / *"Sacá 'must have' del filtro de idioma"*
  - *"Mostrame el filtro de idioma"*
- **Memoria persistente del candidato**:
  - *"Guardá en memoria que tengo licencia de conducir B1"* / *"¿Qué datos extra sabés de mí?"*
- **Programación de horarios** *(dos modos excluyentes guardados en SQLite: al fijar horarios diarios se reemplaza el intervalo por defecto de `SEARCH_INTERVAL_MINUTES`, y viceversa; respetan la zona horaria `TZ` del servidor)*:
  - *"Programá la búsqueda para las 09:00, 14:00 y 19:00"*
  - *"Cambiá el intervalo a cada 4 horas"*
  - *"A qué hora estás programado?"*
- **Postulación directa por enlace**: *"postulate a este enlace https://ar.computrabajo.com/..."*, *"postulate a https://www.bumeran.com.ar/..."* o *"postulate a https://ar.indeed.com/viewjob?jk=..."*.
- **Carga o actualización de `private/`**: adjuntar `cv.md`, `profile.json`, `searches.json`, `keywords.json` o el `.pdf` directamente en el chat autorizado.
- **Estado y estadísticas**: *"¿Estás buscando ahora?"*, *"Qué búsquedas tenés programadas?"*, *"Cómo venimos hoy?"*.

---

## 📂 Estructura del proyecto

```text
cazador-de-chambas-v2/
├── config/                     # Plantillas de ejemplo para crear private/ (versionadas en Git)
│   ├── cv.example.md
│   ├── keywords.example.json
│   ├── profile.example.json
│   └── searches.example.json
├── docker/                     # Scripts de arranque para contenedor
│   └── entrypoint.sh           # Switch ENABLE_VNC (Xvfb + x11vnc + noVNC) + arranque del daemon
├── private/                    # Datos personales del candidato (gitignored / volumen en VPS)
├── .data/                      # Base SQLite + perfil persistente de Chromium (gitignored / volumen en VPS)
├── Dockerfile                  # Imagen Node 24 + Playwright Chromium + noVNC bajo demanda
├── docker-compose.yml          # Orquestación para VPS / Dokploy (shm_size, límites de RAM, volúmenes y 127.0.0.1)
├── .dockerignore               # Excluye secretos, private/ y .data/ del contexto Docker
├── src/
│   ├── main.ts                 # Entrypoint CLI, modo daemon y espera bootstrap por Telegram
│   ├── app.module.ts           # Módulo raíz de NestJS
│   ├── common/                 # Configuración Zod, validación de archivos privados, errores sanitizados y logger
│   ├── storage/                # Conexión node:sqlite (WAL) y repositorio multi-portal
│   ├── filter/                 # Detección de portal/ID, normalización de URLs y filtro local de idioma
│   ├── ai/                     # Cliente LLM OpenAI-compatible, evaluador de CV y razonador de formularios
│   ├── browser/                # Gestión de Chromium persistente, limpieza de locks y pausas humanas
│   ├── portals/                # Adaptadores de Computrabajo, Bumeran e Indeed, registro y rellenador dinámico
│   ├── telegram/               # Cliente Telegram, agente con Tool Calling, descarga de adjuntos y agenda
│   └── orchestrator/           # Orquestación multi-portal, reciclaje de RAM, límites y guardrails
└── test/                       # Suite de pruebas con node:test + tsx
```

---

## 🧪 Testing

La suite se ejecuta con `npm test` (o `npm run check` junto con typecheck, lint y build) usando el runner nativo `node:test` + `tsx`:

| Archivo | Tipo | Qué verifica |
| --- | --- | --- |
| `test/rules-filter.test.ts` | **Unitario** | Detección de portal, extracción de IDs de Computrabajo/Bumeran/Indeed, normalización de URLs y filtro de idioma sin red ni DB. |
| `test/private-files.test.ts` | **Unitario + Integración (FS temporal + Mocks HTTP)** | Lista blanca de `private/`, bloqueo de *path traversal*, firma mágica PDF, validación Zod, sanitizado de tokens de Telegram y carga segura solo desde el chat autorizado. |
| `test/storage.test.ts` | **Integración (SQLite `:memory:`)** | Claves compuestas `portal:id` sin colisiones, protección de estados aplicados/revisados, caché de respuestas y conteo diario. |
| `test/ai-reasoning.test.ts` | **Unitario + Integración (Mocks HTTP + SQLite `:memory:`)** | Limpieza de bloques `<think>`/markdown, umbral `minAiScore`, razonamiento de formularios con `needsHuman` y memoria persistente. |
| `test/telegram.test.ts` | **Integración (Mocks HTTP + FS temporal + SQLite `:memory:`)** | Seguridad por `chat_id`, Tool Calling del agente (filtro de idioma, horarios, `toggle_portal`, `list_portals`), resumen de ofertas no postuladas sin duplicados, y comandos `iniciar` / `login`. |
| `test/bootstrap.test.ts` | **Integración / Smoke (NestJS DI)** | Verifica que `AppModule` resuelve todo el grafo de inyección de dependencias y los tres adaptadores (`computrabajo`, `bumeran`, `indeed`) sin errores. |

> **Nota sobre E2E:** no se ejecutan tests E2E automáticos contra portales en vivo dentro de `npm test` para evitar tráfico automatizado innecesario sobre las cuentas. La validación en vivo se realiza de forma controlada con `npm run cli -- run --mode=dry-run` y `fill-and-pause`.

---

## 🛡️ Manejo de CAPTCHAs, sesiones y guardrails anti-bloqueo

El agente **no intenta burlar ni resolver CAPTCHAs automáticamente**; en su lugar, combina **protección preventiva** con **detección activa y pausa segura** para que el usuario resuelva cualquier verificación sin romper el flujo:

- **Detección en tiempo real sin falsos positivos**: al iniciar cada búsqueda, al paginar y durante los pasos de postulación, verifica el estado de sesión de cada portal, elementos DOM de desafíos reales (`cf-turnstile-response`, `iframe[title="reCAPTCHA"]`, `recaptcha/api2/bframe`), títulos de espera (`"Un momento…"` / `"Just a moment"`) y frases exactas de bloqueo, evitando confundirse con ofertas técnicas que mencionen Cloudflare o con textos legales del pie de página.
- **Cómo actúa si aparece un CAPTCHA o vence la sesión**:
  - **Con visor activo (local visible con TTY o VPS con `ENABLE_VNC=true` + `HEADLESS=false`)**: pausa la operación manteniendo abierta la pestaña actual, envía una alerta por Telegram y espera hasta **7 minutos** a que el usuario resuelva el desafío manualmente en Chrome o noVNC y responda **`listo`** en Telegram (o presione `[ENTER]` en consola) para reanudar exactamente donde quedó.
  - **En modo desatendido 24/7 (`ENABLE_VNC=false` en VPS o `HEADLESS=true`)**: no bloquea el ciclo completo ni reintenta en bucle; cierra Chromium, registra el evento en SQLite (`PORTAL_CHALLENGE` / `PORTAL_AUTH_REQUIRED`), notifica por Telegram, **omite solo ese portal por el resto del ciclo** y continúa normalmente con los demás portales.
- **Guardrails preventivos**:
  - **Perfil real persistente de Chromium**: conserva cookies y red nativa del navegador sin alterar TLS ni inyectar cabeceras artificiales, limpiando locks huérfanos (`SingletonLock`) al reiniciar en Docker.
  - **Ritmo humano adaptativo y topes estrictos**: aplica pausas aleatorias entre interacciones (`MIN_ACTION_DELAY_MS` / `MAX_ACTION_DELAY_MS`), pausas conservadoras dedicadas para portales estrictos como Indeed (navegación en panel dividido sin recargas innecesarias y preservación de filtros de fecha al paginar) y límites configurables por búsqueda y por día (`MAX_APPLICATIONS_PER_RUN`, `MAX_APPLICATIONS_PER_DAY`).
  - **Circuit breaker por portal**: ante 6 páginas vacías consecutivas o avisos de bloqueo suave, aísla únicamente al portal afectado y continúa con el resto del ciclo.

---

## 🔒 Seguridad, privacidad y uso responsable

- **Aislamiento de secretos**: `.env`, `private/` y `.data/` están excluidos tanto en `.gitignore` como en `.dockerignore`.
- **Sanitización de logs y errores**: `sanitizeMessage` enmascara automáticamente API keys (`nvapi-*`, `sk-*`), tokens `Bearer` y tokens de Telegram Bot API (`bot<id>:<token>`) antes de imprimir o guardar en SQLite.
- **Control de acceso en Telegram**: el agente responde e ingesta archivos adjuntos **únicamente** desde el `TELEGRAM_CHAT_ID` autorizado, ignorando cualquier otro chat.
- **Validación defensiva de archivos**: la carga remota rechaza *path traversal*, tamaños mayores a 10 MB, extensiones fuera de lista blanca, PDFs sin cabecera `%PDF-` y JSONs que no cumplan el esquema Zod.
- **noVNC blindado por defecto**: escucha solo en `127.0.0.1` (acceso vía túnel SSH cifrado), exige contraseña (`VNC_PASSWORD` o generada aleatoriamente en arranque) y permanece completamente apagado cuando `ENABLE_VNC=false`.
- **Uso responsable**: pensado para uso personal asistido con límites conservadores y pausas humanas. Cada usuario es responsable de respetar los términos de servicio de las plataformas que utilice.

---

Desarrollado por Jsoza