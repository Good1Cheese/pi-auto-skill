# pi-auto-skill

Пакет расширений для Pi: сейчас содержит quota-ui; auto-skill планируется добавить позже.

## Установка

```sh
pi install git:github.com/Good1Cheese/pi-auto-skill
```

## quota-ui

Дополнение к [pi-multi-account](https://github.com/earendil-works/pi-multi-account): компактная строка состояния с квотами включённых аккаунтов и подробная информация по команде `/quota`. Проверено на Pi SDK 1.11.0 и 1.12.0; Cursor не поддерживается. Отдельный скрипт `quota-ui/scripts/quota-notify.ts` умеет отправлять уведомления ntfy о квотах и переключениях Codex; установка расширения сама по себе не запускает этот скрипт. Подробнее: [quota-ui/README.md](quota-ui/README.md).

## auto-skill

Планируется к добавлению.
