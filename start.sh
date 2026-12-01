#!/bin/sh
# Запуск MSX Hub на Synology (вызывается из Планировщика задач при загрузке NAS).
DIR="$(cd "$(dirname "$0")" && pwd)"
NODE=/usr/local/bin/node
[ -x "$NODE" ] || NODE="$(ls /var/packages/Node.js_v*/target/usr/local/bin/node 2>/dev/null | sort -V | tail -n1)"
if [ -z "$NODE" ]; then
  echo "Node.js не найден: установите пакет Node.js в Центре пакетов" >> "$DIR/server.log"
  exit 1
fi
# exec сохраняет PID, поэтому в server.pid попадает PID самого node (нужен для msxctl.sh).
echo $$ > "$DIR/server.pid"
cd "$DIR" && exec "$NODE" server.js >> "$DIR/server.log" 2>&1
