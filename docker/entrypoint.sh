#!/usr/bin/env bash
set -euo pipefail
umask 077

workers=()
gateway_pid=
runtime_dir=$(mktemp -d)
cleanup() {
    if [[ -n $gateway_pid ]]; then
        kill -TERM "$gateway_pid" 2>/dev/null || true
        wait "$gateway_pid" 2>/dev/null || true
    fi
    if (( ${#workers[@]} )); then
        kill -TERM "${workers[@]}" 2>/dev/null || true
        wait "${workers[@]}" 2>/dev/null || true
    fi
    rm -rf -- "$runtime_dir"
}
trap cleanup EXIT
trap 'exit 0' TERM INT

export XDG_RUNTIME_DIR="$runtime_dir"
export XAUTHORITY="$runtime_dir/Xauthority"
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" MIT-MAGIC-COOKIE-1 "$(node -p "require('node:crypto').randomBytes(16).toString('hex')")"

desktop_password="$WS_STATE_DIR/desktop-password"
if [[ ! -s $desktop_password ]]; then
    node -p "require('node:crypto').randomBytes(6).toString('base64url')" > "$desktop_password"
fi
x11vnc -storepasswd "$(cat "$desktop_password")" "$runtime_dir/vnc.pass" > /dev/null

Xvfb "$DISPLAY" -nolisten tcp -screen 0 1366x900x24 -auth "$XAUTHORITY" &
workers+=("$!")
for ((attempt=0; attempt<50; attempt++)); do
    if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then break; fi
    if ! kill -0 "${workers[0]}" 2>/dev/null; then break; fi
    sleep 0.1
done
if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
    echo "WUSTSwitch: 无法启动浏览器桌面" >&2
    exit 1
fi

openbox --sm-disable &
workers+=("$!")
x11vnc -display "$DISPLAY" -auth "$XAUTHORITY" -listen 127.0.0.1 -rfbport 5900 \
    -rfbauth "$runtime_dir/vnc.pass" -forever -shared -xkb &
workers+=("$!")
websockify --web /usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 &
workers+=("$!")
"$@" &
gateway_pid=$!
wait -n "$gateway_pid" "${workers[@]}"
