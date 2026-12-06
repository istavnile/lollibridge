# Lollibridge — Lollipop Camera → Google Home

Integración para ver tu cámara Lollipop Baby Monitor desde Google Home.

## Arquitectura

```
[Cámara Lollipop] ──RTSP:554──► [go2rtc] ──HLS──► [Bridge Node.js]
                                                           │
[Google Home app] ◄──stream URL── [Google] ◄──webhook────┘
                                                           │
                                                     [Admin UI]
                                                  http://vps:3000/
```

## Requisitos

- VPS con Docker y Docker Compose (Easypanel recomendado)
- Dominio con HTTPS apuntando al VPS (requerido por Google Home)
- Port forwarding TCP 554 en tu router hacia la IP de la cámara
- Cuenta en [Google Home Developer Console](https://console.home.google.com)

## Setup

### 1. Configurar el VPS

```bash
git clone <este-repo> lollipop-bridge
cd lollipop-bridge
cp .env.example .env
# editar .env con tus valores
docker compose up -d
```

### 2. Variables de entorno (`.env`)

| Variable | Descripción |
|---|---|
| `BRIDGE_PUBLIC_URL` | URL pública del bridge, ej. `https://camera.tudominio.com` |
| `GOOGLE_CLIENT_ID` | OAuth client ID de Google Home Developer Console |
| `GOOGLE_CLIENT_SECRET` | OAuth client secret |
| `CAMERA_PUBLIC_HOST` | IP pública de tu casa o DDNS, ej. `home.tudominio.com` |
| `CAMERA_RTSP_PORT` | Puerto RTSP forwarded (default: `554`) |
| `GO2RTC_PUBLIC_URL` | URL pública de go2rtc, ej. `https://stream.tudominio.com` (opcional) |

### 3. Crear proyecto Google Home

1. Ir a [console.home.google.com](https://console.home.google.com) → **Add project**
2. Nombre del proyecto → **Smart Home**
3. En **Develop → Actions** → configurar **Fulfillment URL**:
   ```
   https://camera.tudominio.com/smarthome
   ```
4. En **Develop → Account linking** → **OAuth** → **Authorization Code**:
   - Client ID y Secret: los de tu `.env`
   - Authorization URL: `https://camera.tudominio.com/oauth/authorize`
   - Token URL: `https://camera.tudominio.com/oauth/token`
5. Guardar y activar modo **Test**

### 4. Port forwarding del router

En la interfaz de tu router, creá una regla:
```
Protocolo: TCP
Puerto externo: 554
IP destino: <IP local de la cámara Lollipop>
Puerto destino: 554
```

> **Alternativa más segura**: WireGuard VPN entre el VPS y tu router.
> Configurá el VPS como cliente WireGuard apuntando al servidor WireGuard de tu router.

### 5. Admin Dashboard

Accedé a `https://camera.tudominio.com/` para ver el dashboard con:
- Estado del bridge y go2rtc
- Lista de cámaras online/offline
- URLs pre-completadas para copiar en Google Home Developer Console
- Preview del stream HLS en el browser

### 6. Vincular en Google Home

App Google Home → **+** → **Configurar dispositivo** → **Compatible con Google** →
buscá tu proyecto → iniciá sesión con tus credenciales de Lollipop.

## Traefik / Easypanel

Descomentá las labels en `docker-compose.yml` y ajustá los hostnames:

```yaml
labels:
  traefik.enable: "true"
  traefik.http.routers.lollipop-bridge.rule: "Host(`camera.tudominio.com`)"
  traefik.http.routers.lollipop-bridge.tls: "true"
  traefik.http.routers.lollipop-bridge.tls.certresolver: "letsencrypt"
  traefik.http.services.lollipop-bridge.loadbalancer.server.port: "3000"
```

## Créditos

- Basado en la ingeniería reversa de [Benjamin Lafois](https://www.lafois.com/2022/02/04/lollipop-camera-reverse-engineering/)
- SDK reference: [altyaper/lollipop-camera-sdk](https://github.com/altyaper/lollipop-camera-sdk)
- Homebridge reference: [senorshaun/homebridge-lollipop](https://github.com/senorshaun/homebridge-lollipop) (MIT)
