# dotfiles

Мои персональные dotfiles: конфиги shell, X11, оконного менеджера и приложений,
плюс расширения и скрипты. Установлены через **симлинки** — файлы в репозитории
и есть живые конфиги в `$HOME`. Правишь файл в `~` → изменение сразу видно
в `git status`/`git diff` здесь; наоборот, `git pull` сразу применяется.

## Что внутри

```
dotfiles/
├── install.sh              # создаёт симлинки home/* → $HOME/*
├── home/                   # зеркало $HOME
│   ├── .bashrc             # bash (+ source ~/.bashrc_secrets для токенов)
│   ├── .bash_logout, .profile, .inputrc
│   ├── .gitconfig, .tmux.conf, .Xresources, .fehbg
│   ├── .config/
│   │   ├── i3/             # оконный менеджер i3
│   │   ├── polybar/        # статус-бар + скрипты (cpu, net, volume, vpn...)
│   │   ├── rofi/           # launcher
│   │   ├── wal/            # pywal: генерация палитры из обоев
│   │   ├── alacritty/      # терминал
│   │   ├── htop/, bpytop/  # системные мониторы
│   │   ├── keepassxc/, mc/
│   │   ├── opencode/       # конфиг opencode (+ свой экстеншн strip-browser)
│   │   ├── systemd/user/   # user-юниты: obscura, docker, audio-fix
│   │   └── wal/
│   ├── .pi/agent/          # pi harness: settings, models, extensions
│   │   └── extensions/
│   │       ├── obscura-web/          # web_fetch/web_search (README внутри)
│   │       └── bash-log/             # боковой лог bash-команд агента и !
│   ├── bin/                # strata-monitor
│   └── .local/
│       ├── bin/            # benchmark, docker_monitor, docker_stop,
│       │                   #   screenshot-region, set-display-1080p144.sh
│       └── share/obscura/  # start-obscura.sh + sync-firefox-cookies.py
│                           #   (зависимости obscura.service и web-тулов)
└── .gitignore
```

## Установка

```bash
git clone git@github.com:kugimiya/dotfiles.git ~/dotfiles
cd ~/dotfiles
./install.sh
```

`install.sh`:
- создаёт симлинк для каждого файла из `home/` в соответствующий путь `$HOME`
- существующие файлы **не удаляет**, а переносит в `~/.dotfiles-backup/<timestamp>/`
- идемпотентен: повторный запуск создаст ссылки только для недостающих файлов

После установки:

```bash
# если ставил systemd-юниты из .config/systemd/user/:
systemctl --user daemon-reload
systemctl --user enable --now obscura.service

# зависимости pi-экстеншна:
cd ~/.pi/agent/extensions/obscura-web && npm install
```

## Что намеренно НЕ в репо

- **секреты** — токены живут в `~/.bashrc_secrets` (вне репо, chmod 600),
  `~/.config/obscura/obscura.env`, `service.json` и пр. — всё под `.gitignore`
- **рантайм-состояние приложений** — `sessions/`, кэши, `auth.json` и т.п.
- **тяжёлые бинарники** — обои (~5 MB), `node_modules/`, установленные
  версии harness'ов (`~/.pi/agent/install/`)

## Повседневная работа

```bash
# поправил конфиг через nano/vim в ~ — закоммитить:
cd ~/dotfiles
git diff
git add -A && git commit -m "..." && git push

# новый файл в репо:
cp ~/.новый-конфиг home/путь/к/нему
./install.sh          # создаст симлинк
git add -A && git commit -m "..."
```