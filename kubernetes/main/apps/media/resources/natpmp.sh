#!/bin/sh
gateway=10.2.0.1
lifetime=60
udp=1
tcp=2

byte() { printf '\\%o' "$1"; }

map() {
  printf '\0%b\0\0\0\0\0\0\0\0%b%b' "$(byte "$1")" "$(byte $((lifetime / 256)))" "$(byte $((lifetime % 256)))" |
    timeout 5 nc -u -w 2 "$gateway" 5351 |
    od -An -tu1 |
    awk 'NF == 16 && $3 + $4 == 0 { print $11 * 256 + $12 }'
}

while :; do
  map "$udp" >/dev/null
  port=$(map "$tcp")
  if [ -z "$port" ]; then
    echo "natpmp: no mapping from $gateway"
  else
    [ "$port" = "$last" ] || echo "natpmp: forwarded port $port"
    last=$port
    PORT=$port sh -c "$NATPMP_SYNC" || echo "natpmp: sync of port $port failed"
  fi
  sleep 15
done
