#!/bin/bash
# Short rehearsal of an upload, on this machine: the real scripts of aws/instance in a machine like the server (2 GB, 2 CPUs),
# with games of one or two turns, first with one server and then with the game apart. About 4 minutes.
#   bash aws/test/ensayo/ensayo.sh
# Needs the local stack (its Mongo: it works on a copy that it deletes) and the jar of the server's worktree next to this
# one, already built (mvn verify). Nothing leaves this machine: AWS is faked (fakes/).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); infra=$(git -C "$here" rev-parse --show-toplevel)
eras=$(cd "$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)/../.." && pwd)
case "$(basename "$infra")" in
  infra--*) lane=${infra##*/infra--}; SERVER=${SERVER:-$eras/.wt/drive-manager--$lane}; WEB=${WEB:-$eras/.wt/web--$lane} ;;
  *) SERVER=${SERVER:-$eras/local-dev/src/DriveManager}; WEB=${WEB:-$eras/eras-web} ;;
esac
MONGO=eras-local-mongo-1 NET=eras-local_default BASE=eras_ensayo; t0=$SECONDS
say() { printf '%4ss  %s\n' $((SECONDS - t0)) "$*"; }
fail() { echo "ensayo: $*" >&2; exit 2; }

jar=$(ls "$SERVER"/drive_manager/target/drive_manager-*.jar 2>/dev/null | grep -v original | head -1) || true
[ -n "$jar" ] || fail "falta el jar de $SERVER: compílalo con mvn verify"
[ -z "$(find "$SERVER/drive_manager/src/main" "$SERVER"/eras-engine/src/*Main -type f -newer "$jar" -print -quit)" ] || fail "el jar es anterior al código: vuelve a compilarlo"
[ -d "$WEB/node_modules/@stomp" ] || fail "faltan las dependencias de $WEB (npm ci)"
docker ps --format '{{.Image}}' | grep -qE '^(maven|gradle)' && fail "hay una compilación en curso en Docker: espera a que termine"
docker ps -a --format '{{.Names}}' | grep -q '^eras-ensayo-' && fail "hay otro ensayo en curso (contenedores eras-ensayo-*)"

tmp=$(mktemp -d)
clean() {
  docker rm -f -v eras-ensayo-maquina eras-ensayo-front >/dev/null 2>&1 || true
  docker rmi eras-ensayo:1 >/dev/null 2>&1 || true
  docker exec $MONGO mongosh --quiet $BASE --eval 'db.dropDatabase()' >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap clean EXIT; trap 'exit 130' INT TERM
openssl rand -hex 48 | tr -d '\n' > "$tmp/jwt"
ip() { docker inspect -f "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}" "$1"; }

# At once: the image, the machine and the copy of the database (read from the local one, never written)
mkdir "$tmp/img"; cp "$jar" "$tmp/img/app.jar"; cp "$here/Dockerfile" "$tmp/img/"
docker build -q --build-arg CARDS_NUMBER="$(git -C "$SERVER" log -1 --format=%ct)" -t eras-ensayo:1 "$tmp/img" >/dev/null & image=$!
docker exec $MONGO bash -c 'x=$(mongosh --quiet eras_db_staging --eval "db.getCollectionNames().filter(c=>c.startsWith(\"backup_\")).map(c=>\"--excludeCollection=\"+c).join(\" \")")
  mongodump --quiet --db eras_db_staging --archive $x | mongorestore --quiet --archive --drop --nsFrom "eras_db_staging.*" --nsTo "'$BASE'.*"' & copy=$!
for i in docker:dind nginx:1.27-alpine; do docker image inspect $i >/dev/null 2>&1 || docker pull -q $i >/dev/null; done
docker run -d --name eras-ensayo-maquina --privileged --memory 1900m --memory-swap 1900m --cpus 2 --oom-score-adj 1000 --network $NET \
  -e DOCKER_TLS_CERTDIR= -v "$infra/aws/instance:/opt/eras/current:ro" -v "$here/fakes:/fake:ro" docker:dind >/dev/null
docker exec eras-ensayo-maquina apk add -q bash curl jq flock coreutils util-linux
until docker exec eras-ensayo-maquina docker info >/dev/null 2>&1; do sleep 1; done
wait $image; wait $copy
docker run -d --name eras-ensayo-front --memory 40m --network $NET -p 127.0.0.1::80 -v "$here/front.conf:/etc/nginx/conf.d/default.conf:ro" nginx:1.27-alpine >/dev/null
docker exec eras-ensayo-front mkdir -p /usr/share/nginx/html/card-data
docker exec -i $MONGO mongosh --quiet $BASE < "$here/jugadores.js" >/dev/null
docker save eras-ensayo:1 nginx:1.27-alpine | docker exec -i eras-ensayo-maquina docker load -q >/dev/null
docker exec -i eras-ensayo-maquina sh -c 'cat > /tmp/drive.env' < "$eras/local-dev/drive.env"
docker exec -i eras-ensayo-maquina sh -c 'cat > /tmp/jwt' < "$tmp/jwt"
docker exec eras-ensayo-maquina bash -c '
  for n in 2 3 4; do docker tag eras-ensayo:1 eras-ensayo:$n; done
  mkdir -p /opt/eras/runtime /opt/fake /ssm/eras/infra /ssm/eras/prod/drive-manager/env
  printf "ACCOUNT=000000000000\nREGION=us-east-2\n" > /opt/eras/infra.env; printf ensayo > /ssm/eras/infra/origin-secret
  cd /ssm/eras/prod/drive-manager/env
  grep -E "^[A-Z0-9_]+=" /tmp/drive.env | while IFS="=" read -r k v; do printf %s "$v" > $k; done
  printf "mongodb://'"$(ip $MONGO):27017/$BASE"'" > MONGODB_URI
  printf http://localhost > CORS_ALLOWED_ORIGINS; cp /tmp/jwt JWT_SECRET; printf ensayo > R2_ACCOUNT_ID; printf http://'"$(ip eras-ensayo-front)"'/card-data > CARD_DATA_URL
  printf eras-ensayo:1 > ../image; echo 20 > /etc/game-idle; rm /tmp/drive.env /tmp/jwt
  for c in aws systemctl logger; do ln -sf /fake/$c /usr/bin/$c; done; ln -sf /fake/docker /opt/fake/docker'
docker exec eras-ensayo-maquina bash -c 'export PATH=/opt/fake:/opt/eras/current/bin:$PATH; eras-up' >"$tmp/up.log" 2>&1 || { tail -20 "$tmp/up.log"; fail "eras-up falló"; }
say "máquina lista"
code=0
URL=http://$(docker port eras-ensayo-front 80 | head -1) BASE=$BASE MONGO=$MONGO JWT=$tmp/jwt WEB=$WEB SERVER=$SERVER node "$here/pasos.mjs" || code=$?
say "total, sin contar la limpieza"
exit $code
