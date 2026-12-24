#!/bin/bash
# macOS ships Bash 3.2. Only installation into a protected folder needs sudo.
set -eu
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
fail() { printf 'Ошибка. %s\n' "$*" >&2; exit 1; }
bundle=$(cd "$(dirname "$0")" && pwd -P)/OCR-Bububbler
worker=OCR-Bububbler-Worker
pluginid=ai.ilin.manhwa.ocr
value() { plutil -extract "$2" raw -o - "$1" 2>/dev/null || true; }
validate() {
  [ ! -L "$1" ] && [ "$(value "$1/manifest.json" id)" = "$pluginid" ] &&
    [ -f "$1/panel.js" ] && [ -f "$1/engine.js" ] && [ -d "$1/packed" ] &&
    [ -x "$1/$worker.app/Contents/MacOS/$worker" ]
}
install_plugin() {
  local parent="$1" target="$1/Plug-ins/OCR-Bububbler" stage old=""
  [ ! -L "$parent/Plug-ins" ] && [ ! -L "$target" ] || fail "Папка установки является ссылкой."
  if [ -e "$target" ]; then
    [ "$(value "$target/manifest.json" id)" = "$pluginid" ] || fail "В целевой папке находится другой плагин."
  fi
  if [ ! -w "$parent/Plug-ins" ] && { [ -d "$parent/Plug-ins" ] || [ ! -w "$parent" ]; }; then
    echo "Для записи в Plug-ins нужен пароль администратора."
    sudo -v
    run() { sudo "$@"; }
  else
    run() { "$@"; }
  fi
  run mkdir -p "$parent/Plug-ins"
  stage=$(run mktemp -d "$parent/Plug-ins/.bububbler.XXXXXXXX")
  run chmod 755 "$stage"
  run ditto "$bundle" "$stage/new"
  validate "$stage/new" || fail "Копия неполная. Старая версия сохранена."
  if [ -d "$target" ]; then
    old="$stage/previous"
    run mv "$target" "$old"
  fi
  if ! run mv "$stage/new" "$target"; then
    if [ -n "$old" ]; then run mv "$old" "$target"; fi
    fail "Не удалось установить новую версию."
  fi
  if [ -n "$old" ]; then
    # Remove the previous copy from Plug-ins only after the new one is ready.
    local trash="$HOME/.Trash/OCR-Bububbler-$(date +%Y%m%d-%H%M%S)-$$"
    if [ -d "$HOME/.Trash" ] && [ ! -e "$trash" ] && run mv "$old" "$trash"; then :
    else run mv "$old" "$parent/.OCR-Bububbler-previous-$(date +%s)-$$"; fi
  fi
  run rmdir "$stage"
}
main() {
  [ "$(uname -s)" = Darwin ] || fail "Требуется macOS."
  [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ] || fail "Требуется macOS 14 или новее."
  validate "$bundle" || fail "Распакуйте ZIP целиком и оставьте папку OCR-Bububbler рядом с Install.command."
  shopt -s nullglob
  local app plist version major choice i=0 count=0
  local apps=() versions=()
  for app in /Applications/Adobe\ Photoshop*/*.app "$HOME"/Applications/Adobe\ Photoshop*/*.app; do
    plist="$app/Contents/Info.plist"
    case "$(value "$plist" CFBundleIdentifier)" in com.adobe.Photoshop|com.adobe.PhotoshopBeta) ;; *) continue;; esac
    version=$(value "$plist" CFBundleShortVersionString)
    major=${version%%.*}
    [[ "$major" =~ ^[0-9]+$ ]] && [ "$major" -ge 24 ] || continue
    apps[$count]="$app"
    versions[$count]="$major"
    count=$((count + 1))
    printf '%s. %s (%s)\n' "$count" "$app" "$version"
  done
  [ "$count" -gt 0 ] || fail "Photoshop 24 и новее не найден в папках «Программы»."
  if [ "$count" -gt 1 ]; then
    read -r -p "Номер версии для установки → " choice
    [[ "$choice" =~ ^[1-9][0-9]*$ ]] && [ "$choice" -le "$count" ] || fail "Неверный номер."
    i=$((choice - 1))
  fi
  app=${apps[$i]}
  printf 'Папка установки — %s/Plug-ins/OCR-Bububbler\n' "$(dirname "$app")"
  read -r -p "Закройте Photoshop и нажмите Enter для установки или Ctrl+C для отмены. " choice
  if pgrep -x -f '.*/Adobe Photoshop[^/]*/Contents/MacOS/Adobe Photoshop.*' >/dev/null; then fail "Закройте Photoshop через ⌘Q."; fi
  install_plugin "$(dirname "$app")"
  if [ "${versions[$i]}" -lt 26 ]; then
    open -g "$(dirname "$app")/Plug-ins/OCR-Bububbler/$worker.app" || fail "Плагин скопирован, но macOS не открыла локальный модуль. См. INSTALL.txt."
  fi
  echo "Готово. Откройте Photoshop → Плагины → OCR-Bububbler."
}
main
