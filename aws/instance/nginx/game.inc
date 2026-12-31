# The game apart (the rooms and what goes on inside them): included in the server block of env.conf only while
# /eras/<env>/game/image holds an image. The paths are ServerRole's in DriveManager; the rest of /api/simulator only
# reads the database and stays with the platform.
# The game's container is stopped while nobody plays: with no answer (502: stopped or no such name; 504: only the
# connection can time out here), the platform says that the game is off and notes that a player wants it (eras-game).
location ~ ^/ws(/.*)?$ {
    resolver 127.0.0.11 valid=1s ipv6=off;
    set $game http://__ENV__-game:8081;
    proxy_pass $game;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_connect_timeout 2s;
    proxy_read_timeout 3600s;
    error_page 502 504 = @game_off;
}

location ~ ^/api/simulator/((health|rooms|queue|offline-games|card-names)(/.*)?|matches/[^/]+/replay)$ {
    resolver 127.0.0.11 valid=1s ipv6=off;
    set $game http://__ENV__-game:8081;
    proxy_pass $game;
    proxy_connect_timeout 2s;
    proxy_read_timeout 3600s;
    error_page 502 504 = @game_off;
}

location @game_off {
    set $upstream http://__ENV__-drive-manager:8081;
    proxy_pass $upstream;
}
