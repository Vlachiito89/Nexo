# Notification Hub

MVP para avisos internos de empresa, diseñado para exponerse mediante Cloudflare Tunnel sin abrir la base de datos a Internet.

## Componentes

- `apps/api`: API REST con autenticación, programación, destinatarios, adjuntos y confirmaciones de lectura.
- `apps/web`: panel administrativo responsive.
- `apps/mobile`: cliente Flutter inicial (cuando el SDK esté disponible en el equipo).
- PostgreSQL: única fuente de datos; solo la API se conecta a ella.

## Inicio local

1. Copie `.env.example` a `.env` y cambie `JWT_SECRET` y la contraseña de la base de datos.
2. Ejecute `docker compose up -d postgres` (el proyecto usa el puerto local `5433`, para no interferir con un PostgreSQL ya instalado en Windows).
3. Ejecute `npm install` en la raíz.
4. Ejecute `npm run dev:api` y `npm run dev:web` en terminales separadas.

La API crea las tablas y el administrador inicial al arrancar: `admin@empresa.local` / `Cambiar123!`. Cambie esa clave al primer despliegue.

## Cloudflare Tunnel

Publique únicamente la web y la API, por ejemplo:

```yaml
ingress:
  - hostname: avisos.empresa.com
    service: http://localhost:3000
  - hostname: api-avisos.empresa.com
    service: http://localhost:3001
  - service: http_status:404
```

No publique PostgreSQL. En desarrollo use `WEB_ORIGIN=http://localhost:5173`; en producción sustitúyalo por `https://avisos.empresa.com` y use HTTPS.

## Despliegue en el servidor del túnel

1. Clone el repositorio en el servidor que ejecuta `cloudflared`.
2. Copie `.env.server.example` a `.env.server` y reemplace sus tres valores por secretos seguros.
3. Ejecute `docker compose --env-file .env.server -f docker-compose.server.yml up -d --build`.
4. En Cloudflare Tunnel configure los servicios en ese mismo servidor:

```text
api.nexo.grosis-it.com → http://localhost:31871
nexo.grosis-it.com     → http://localhost:31872
```

PostgreSQL no queda expuesto públicamente. Para actualizar: `git pull` y repita el comando de `docker compose`.
