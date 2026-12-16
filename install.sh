#!/usr/bin/env bash
# Устанавливает dotfiles: создаёт симлинки из ~/dotfiles/home/* в $HOME.
# Существующие файлы бэкапятся в ~/.dotfiles-backup/<timestamp>/.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOME_SRC="$REPO_DIR/home"
BACKUP_DIR="$HOME/.dotfiles-backup/$(date +%Y%m%d-%H%M%S)"

linked=0; backed=0

while IFS= read -r -d '' src; do
    rel="${src#"$HOME_SRC"/}"          # путь относительно home/
    dest="$HOME/$rel"

    # Пропускаем, если симлинк уже корректный
    if [ -L "$dest" ] && [ "$(readlink "$dest")" = "$src" ]; then
        continue
    fi

    # Бэкап существующего файла/ссылки
    if [ -e "$dest" ] || [ -L "$dest" ]; then
        mkdir -p "$BACKUP_DIR/$(dirname "$rel")"
        mv "$dest" "$BACKUP_DIR/$rel"
        backed=$((backed + 1))
    fi

    mkdir -p "$(dirname "$dest")"
    ln -s "$src" "$dest"
    linked=$((linked + 1))
done < <(find "$HOME_SRC" -type f -print0)

echo "Готово: $linked симлинков создано, $backed файлов в бэкапе."
[ "$backed" -gt 0 ] && echo "Бэкап: $BACKUP_DIR"

# Напоминание про systemd user-юниты
if [ -d "$HOME/.config/systemd/user" ]; then
    echo "Не забудь: systemctl --user daemon-reload (если менял юниты)"
fi