#!/bin/sh
# Управление MSX Hub: sh msxctl.sh start|stop|restart|status|log
DIR="$(cd "$(dirname "$0")" && pwd)"
PIDFILE="$DIR/server.pid"

pid() {
  [ -f "$PIDFILE" ] || return 1
  P="$(cat "$PIDFILE")"
  [ -n "$P" ] && kill -0 "$P" 2>/dev/null && echo "$P"
}

start() {
  if P="$(pid)"; then echo "Уже запущен (PID $P)"; return 0; fi
  nohup sh "$DIR/start.sh" >/dev/null 2>&1 &
  sleep 1
  if P="$(pid)"; then echo "Запущен (PID $P)"; else echo "Не запустился, см. $DIR/server.log"; tail -n 20 "$DIR/server.log"; return 1; fi
}

stop() {
  if ! P="$(pid)"; then echo "Не запущен"; rm -f "$PIDFILE"; return 0; fi
  kill "$P"
  for i in 1 2 3 4 5; do kill -0 "$P" 2>/dev/null || break; sleep 1; done
  kill -0 "$P" 2>/dev/null && kill -9 "$P"
  rm -f "$PIDFILE"
  echo "Остановлен"
}

case "$1" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) if P="$(pid)"; then echo "Работает (PID $P)"; else echo "Не запущен"; exit 1; fi ;;
  log) tail -n 50 -f "$DIR/server.log" ;;
  *) echo "Использование: sh $0 start|stop|restart|status|log"; exit 1 ;;
esac
