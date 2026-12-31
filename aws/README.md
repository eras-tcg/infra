# ERAS en AWS

Infraestructura de erastcg.com en AWS (proyecto `211078959523`, Región **us-east-2**), escrita en CDK (TypeScript).
Reemplazó al VPS de Contabo (apagado y cancelado el 2026-10-30). MongoDB Atlas, Cloudflare R2 (imágenes) y Google Drive (API) no cambian.

```
Usuario ──► CloudFront  erastcg.com (solo producción: staging se apagó el 2026-11-26)
              ├─ /*           → S3 (build Angular "aws", privado con OAC; rutas sin extensión → index.html)
              ├─ /wake        → Lambda Wake (StartInstances; responde solo con el header secreto)
              └─ /api/*, /ws  → EC2 :80, header X-Eras-Origin obligatorio
                                 nginx ─► {env}-drive-manager :8081   (/api/*, /ws)
                                       └► {env}-users-service :8082   (/api/auth|users|roles|permissions)
EC2 (t3a.small, Amazon Linux 2023, docker) ─► Atlas · R2 · Drive API · ECR
Se apaga solo tras 30 min sin actividad (eras-idle); la Lambda lo enciende.
```

## Stacks

| Stack | Contenido |
|---|---|
| `ErasZone` | Zona pública Route 53 `erastcg.com` (protegida contra borrado) |
| `ErasBackend` | VPC (1 subred pública, sin NAT), security group solo CloudFront, EC2 + IP elástica, ECR `eras/drive-manager` y `eras/users-service`, logs `/eras/prod` (14 días), bucket de backups de Mongo (30 días), Lambda Wake, presupuesto mensual con aviso por correo (destinatario en SSM `/eras/infra/budget-email`) |
| `ErasSiteProd` | Bucket del sitio + distribución CloudFront |
| `ErasDns` | Registros A/AAAA alias de `erastcg.com` y `www` a su distribución de CloudFront |
| `ErasCi` | Usuario IAM `eras-ci` con la política mínima de despliegue |
| `ErasMonitoring` | Dashboard CloudWatch `ERAS`, alarmas con aviso por correo (tópico SNS `eras-alerts`, mismo destinatario que el presupuesto) |

Restricciones del proyecto ("new AWS experience") que dan forma a esto:
- **Sin proveedores OIDC** (`iam:*Provider*` bloqueado): GitHub Actions usa una llave del usuario `eras-ci` guardada en secrets de GitHub.
- **Sin CloudFormation en us-east-1**: el certificado de CloudFront (que vive en us-east-1) se crea con `scripts/request-certificate.sh` y CDK recibe su ARN.
- Todo lo regional va en us-east-2.

## Comandos

Requisitos: Node 20+, AWS CLI v2 con el perfil `eras` (`aws login --profile eras`), `jq`, `openssl`. Desde `aws/`:

```bash
npm ci
npx cdk synth --strict --profile eras
npx cdk diff --profile eras
npx cdk deploy <Stack> --profile eras   # certificateArn está en cdk.json
```

**Nunca** usar el perfil `default` en este PC (son credenciales de otro trabajo).

## Puesta en marcha (orden)

1. `npx cdk bootstrap aws://211078959523/us-east-2 --profile eras` (una vez).
2. `scripts/bootstrap-params.sh` → secreto `/eras/infra/origin-secret`.
3. `npx cdk deploy ErasZone ErasBackend ErasSiteProd ErasDns ErasCi --profile eras`.
4. **Atlas**: agregar la IP de salida `ErasBackend.PublicIp` a *Network Access*.
5. **Variables de cada servicio** → SSM: `scripts/env-to-ssm.sh prod <servicio> <archivo.env>`. Ajustar los que nombran el dominio o la máquina (ver abajo).
6. **Imágenes** → ECR y primer deploy: `scripts/deploy-backend.sh <env> <servicio> <uri:tag>`.
7. **Front**: `ng build --configuration aws` y `scripts/deploy-site.sh <env> dist/eras-web/browser`.
8. Probar en las URLs `https://dxxxx.cloudfront.net` (salidas `Url` de los stacks del sitio).
9. **DNS**: en DonWeb cambiar los nameservers a los de `ErasZone.NameServers`. Como la zona copia DonWeb, nada cambia todavía.
10. `scripts/request-certificate.sh` → cuando el estado sea `ISSUED`: `npx cdk deploy ErasSiteProd -c certificateArn=<arn>`.
11. **Corte** (hecho el 2026-10-30): los registros de `ErasDns` pasaron de la IP del VPS a CloudFront, primero staging y luego prod.
12. Contabo apagado y cancelado; su IP quitada de Atlas.

## Configuración en SSM Parameter Store

| Parámetro | Tipo | Quién lo escribe |
|---|---|---|
| `/eras/infra/origin-secret` | String | `bootstrap-params.sh` |
| `/eras/infra/bundle` | String | CDK (`ErasBackend`): zip de `instance/` |
| `/eras/<env>/<servicio>/image` | String | `eras-deploy` en el servidor |
| `/eras/<env>/game/image`, `/eras/<env>/game/mode` | String | `eras-deploy`; el modo, a mano (ver «El juego aparte») |
| `/eras/<env>/<servicio>/env/<VARIABLE>` | SecureString | `env-to-ssm.sh` |

`eras-up` arma el `.env` de cada contenedor con esos parámetros. Cambiar una variable: `env-to-ssm.sh` (o
`aws ssm put-parameter`) y luego recrear: `deploy-backend.sh` con la misma imagen, o `sudo /opt/eras/current/bin/eras-up`
en el servidor.

Variables que cambian respecto del VPS:
- `SERVER_PORT` la fija compose (8081 / 8082): no hace falta en SSM.
- `CORS_ALLOWED_ORIGINS`: el dominio público (y la URL `*.cloudfront.net` mientras se prueba).
- Google Drive ya no se usa (2026-11-19): las cartas e imágenes se cargan desde la web (editor de cartas, R2). eras-server
  no lee ninguna variable `DRIVE_*` ni `NGROK_*`.
- `VERIFICATION_BASE_URL`: el dominio público.

## El servidor

- Sin SSH: acceso por **Session Manager** (`aws ssm start-session --target <InstanceId> --profile eras`, requiere el plugin de Session Manager) o la consola.
- `/opt/eras/current` → scripts de `instance/` (se sincronizan en cada arranque desde `/eras/infra/bundle`; a mano: `sudo eras-sync`).
- `eras.service` (al arrancar): `eras-sync` + `eras-up`. `eras-idle.timer`: cada 5 min; apaga si
  `/api/system/activity` de todos los entornos dice más de 1800 s sin uso y ninguna sala con jugadores
  (si ningún entorno responde ese endpoint, **no apaga**: las imágenes sin él quedan siempre encendidas). No apaga durante un `eras-deploy`.
- Logs: CloudWatch `/eras/prod`, un stream por servicio (`proxy` en `/eras/prod`).
- Memoria (t3a.small, 2 GB de RAM): tope por servicio 1000 MB, más 2 GB de swap; en reposo se usan ~1,1 GB.

### El juego aparte

Con una imagen en `/eras/prod/game/image`, `eras-up` deja `drive-manager` como **plataforma** (`ERAS_ROLE=plataforma`) y agrega el contenedor `prod-game` (`ERAS_ROLE=juego`, la misma imagen y variables de drive-manager), apagado. Sin ese parámetro, o con `none`, hay un solo servidor.

- `nginx/game.inc`: las rutas del juego. Si no responde, la petición va a la plataforma, que contesta 409 `GAME_OFF` y anota que un jugador lo necesita (`gameWantedSeconds` en su `/api/system/activity`).
- `eras-game` (servicio de systemd, lo activa `eras-up`): lo enciende apenas alguien usa la web (`siteUsedSeconds`; los sondeos no cuentan) o pide una sala, y lo detiene tras 15 min sin salas ni nadie en la web. Al despertar la máquina espera a que la plataforma responda. `/eras/prod/game/mode` = `always` lo deja encendido mientras la máquina lo esté (por defecto, `on-demand`; aplicar con `eras-up`).
- `eras-idle` mira también al juego si está encendido.
- Desplegar: `scripts/deploy-backend.sh prod game <uri de drive-manager:tag>`. No espera a las partidas: el juego avisa a las salas que se cierran por mantenimiento, da 3 s y se detiene; esas partidas no cuentan. La plataforma se despliega como siempre, sin cortar partidas.
- Volver a un solo servidor: `scripts/deploy-backend.sh prod game none`.
- Prueba de cuándo enciende y apaga: `bash aws/test/eras-game.test.sh`.
- **Ensayo corto antes de subir** (3 min): `bash aws/test/ensayo/ensayo.sh`. Usa los scripts de `instance/` en una máquina simulada de 2 GB y 2 CPU, con partidas de un par de turnos, primero con un servidor y luego con dos copias. Necesita el entorno local encendido, el jar del servidor compilado (`mvn verify`) en el carril del mismo nombre y las dependencias de la web. Trabaja sobre una copia de la base local, que borra al terminar.
- Logs: stream `game` en `/eras/prod`. Memoria medida en local: juego 300–370 MB, plataforma 220–265 MB.

## Backups de MongoDB

- Diario a las 04:30 UTC: workflow `backup-mongo.yml` → `scripts/backup-mongo.sh` → `eras-backup` en el servidor
  (lo enciende si duerme; Atlas solo acepta su IP) → `mongodump` de `eras_db` a
  `s3://<BackupBucket>/mongo/eras_db-<fecha>.archive.gz`. El bucket borra cada dump a los 30 días.
- Manual: Actions → `backup-mongo` → *Run workflow*, o `bash aws/scripts/backup-mongo.sh` con el perfil `eras`.
- `mongo/vps/`: los backups que tenía el VPS de Contabo (27–29 oct 2026).
- Restaurar (a una base nueva, desde un lugar con acceso a Atlas, p. ej. el servidor):
  ```bash
  aws s3 cp s3://<BackupBucket>/mongo/<archivo> - | docker run --rm -i -e URI="<uri>" mongo:7     sh -c 'mongorestore --uri "$URI" --gzip --archive --nsFrom "eras_db.*" --nsTo "<destino>.*"'
  ```

## Monitoreo

Dashboard **ERAS**: CloudWatch (us-east-2) → Dashboards → `ERAS` (URL en el output `ErasMonitoring.DashboardUrl`).
Muestra el estado de las alarmas, la CPU del servidor (sin línea = dormido, es lo normal), los despertares de la Lambda
Wake, visitas y % de 5xx de CloudFront por entorno (métricas de CloudFront leídas desde us-east-1), errores en los logs
del backend y las últimas líneas `ERROR` de prod.

Alarmas (correo al confirmar la suscripción de `eras-alerts`; avisan también al volver a OK). Sin datos = OK, porque
el servidor dormido no publica métricas:

| Alarma | Cuándo |
|---|---|
| `eras-server-broken` | El servidor está encendido pero falla los status checks de EC2 (3 de 5 minutos) |
| `eras-wake-failing` | La Lambda Wake falla: el sitio no puede despertar al servidor |
| `eras-prod-errors` | 5 o más líneas `ERROR` de Spring en `/eras/prod` en 5 minutos |
| `eras-server-never-sleeps` | El servidor lleva ~12 h seguidas encendido: `eras-idle` no lo está apagando (costo) |

Todo cabe en la capa gratuita (3 dashboards, 10 alarmas, 2 métricas de logs). No se usan health checks que llamen a la
API: mantendrían el servidor despierto.

## Contrato con la aplicación

- Front (build `aws`): `apiBaseUrl: ''`, `wakeUrl: '/wake'`. `POST /wake` responde `{"state": "pending|running|..."}`
  (202 mientras arranca, 200 si ya corre). Con el servidor apagado, `/api/*` falla rápido (CloudFront 502/504
  tras ~2 s): es la señal para mostrar "Encendiendo el servidor…" y llamar a `/wake`.
- `GET /api/drive/health` lo usa el front para saber si el backend responde.
- `GET /api/system/activity` → `{idleSeconds, activeRooms, startedAt}`: lo usa `eras-idle` (sin autenticación,
  solo alcanzable a través de CloudFront o desde el propio servidor).
- Healthchecks de `eras-deploy`: drive-manager `GET /api/drive/health` → 200; users-service `GET /api/auth/health` → 200.
- WebSocket del simulador en `/ws` (CloudFront lo soporta; nginx mantiene la conexión hasta 1 h).

## CI/CD (GitHub Actions)

Credenciales: secrets de la organización `eras-tcg` `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` del usuario
`eras-ci` (los crea y rota `scripts/ci-access-key.sh`; rotar cada 90 días). Los repos llaman a los workflows
reutilizables con `secrets: inherit`:

- Backends (`eras-server`, `eras-users`): `test` → `build` (imagen `ghcr.io/eras-tcg/<servicio>:<sha>`) →
  [`deploy-aws.yml`](../.github/workflows/deploy-aws.yml) con `service`, `environment` (production) e
  `image_tag`: copia la imagen a ECR y corre `scripts/deploy-backend.sh`. main → production (aprobación); no hay
  staging. Rollback: *Run workflow* con el sha de una imagen anterior.
  eras-server (2026-11-17): los PR van directo a `main`; en el PR corren pruebas, motor e imagen en paralelo y, si
  pasan, la imagen queda marcada `tree-<árbol git>`. El push a `main` con ese mismo árbol solo la promueve al sha y la
  despliega (sin repetir pruebas); `main` exige ramas al día. De ~1 hora por despliegue a ~10 minutos.
- Front (`eras-web`): `ng build --configuration aws` → artifact → [`deploy-site-aws.yml`](../.github/workflows/deploy-site-aws.yml)
  (`scripts/deploy-site.sh`). Rollback: re-ejecutar el job de deploy de un run anterior.
- Cartas programadas (`DriveManager`, `publish-cards.yml`): van al bucket del sitio, en `card-data/`; `deploy-site.sh` no las
  toca. El servidor las lee al arrancar por la dirección pública. Usa los permisos que `eras-ci` ya tiene.
- App Android (`eras-web`, job `android`): viaja con el sitio en `app/` (`ERAS.apk` con
  `application/vnd.android.package-archive`, `web-<versión>.zip` y `app-update.json`, todos `no-cache`; se invalida
  `/app/*`). Un build sin el APK (sin firmar) deja publicada la app anterior. No hace falta `cdk deploy`: las
  extensiones `.apk`/`.zip`/`.json` ya son archivos para `SpaRewrite`, y la app pide `app-update.json` con HTTP nativo
  (sin CORS).
- App de Windows (`eras-web`, job `desktop`): viaja con el sitio en `app/` (`ERAS-Setup.exe` como descarga, con
  `application/vnd.microsoft.portable-executable`, y `desktop.json`, que el sitio lee para ofrecerla). Cada app se
  publica solo si el build la trae: si falta una, queda la publicada antes. `.exe` también es un archivo para
  `SpaRewrite`.

## Costos esperados (USD/mes)

EC2 t3a.small ~0,019/h solo encendido (~3,5 con 6 h/día) · disco 30 GB ~2,4 · IP elástica ~3,6 · ECR < 1 ·
CloudFront, Lambda, S3, SSM ~0 con este tráfico · Route 53 0,50. Total ~10–12. Aviso por correo a USD 20 (gastado o previsto); límite de gasto del proyecto en AWS Settings: USD 35 (al alcanzarlo AWS pausa todo).
