#!/bin/bash
# When eras-game starts and stops the game, with the server and docker faked: bash aws/test/eras-game.test.sh
set -u
here=$(cd "$(dirname "$0")" && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"; printf '#!/bin/bash\nexit 0\n' > "$T/bin/flock"; chmod +x "$T/bin/flock"   # macOS has none
cat > "$T/common" <<'F'
RUN=$T; GAME_PORT=8083; prod=0 PROXY_PORT=(80)   # indexed: macOS's bash has no maps
activity() { if [ "$1" = 80 ]; then body=$PLATFORM; else body=$GAME; fi; [ -n "$body" ] && echo "$body"; }
game_running() { [ "$RUNNING" = yes ]; }
compose_game() { echo "docker $1"; }
F
failed=0
# check <what> <expected: start|stop|nothing> <mode> <game running> <started seconds ago> <platform> <game>
check() {
  local out got=nothing
  echo "$3" > "$T/game-mode"; echo $(($(date +%s) - $5)) > "$T/game-started"
  out=$(PATH="$T/bin:$PATH" T=$T ERAS_COMMON=$T/common LOCK=$T/lock RUNNING=$4 PLATFORM=$6 GAME=${7:-} bash "$here/../instance/bin/eras-game" tick 2>&1)
  case "$out" in *starting*) got=start ;; *stopping*) got=stop ;; esac
  if [ "$got" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1: $got, expected $2"; echo "$out"; failed=1; fi
}
site() { echo "{\"idleSeconds\":$1,\"siteUsedSeconds\":$2,\"gameWantedSeconds\":$3}"; }
rooms() { echo "{\"idleSeconds\":$1,\"activeRooms\":$2}"; }
check "someone enters the site: started"                  start   on-demand no  9999 "$(site 1 1 null)"
check "the server woke up with nobody on the site"        nothing on-demand no  9999 "$(site 5 null null)"
check "the platform does not answer yet"                  nothing on-demand no  9999 ""
check "always: not before the platform answers"           nothing always    no  9999 ""
check "always: started without anybody"                   start   always    no  9999 "$(site 5 null null)"
check "a player waits for a room"                         start   on-demand no  9999 "$(site 1000 null 3)"
check "the site was used long ago"                        nothing on-demand no  9999 "$(site 900 900 900)"
check "it did not start: not again before a minute"       nothing on-demand no  10   "$(site 1 1 1)"
check "nobody plays but someone is on the site: stays on" nothing on-demand yes 9999 "$(site 30 30 null)" "$(rooms 9999 0)"
check "a room open and nobody on the site: stays on"      nothing on-demand yes 9999 "$(site 9999 9999 null)" "$(rooms 9999 1)"
check "nobody at all for 15 minutes: stopped"             stop    on-demand yes 9999 "$(site 900 900 null)" "$(rooms 900 0)"
check "always: never stopped"                             nothing always    yes 9999 "$(site 9999 9999 null)" "$(rooms 9999 0)"
exit $failed
