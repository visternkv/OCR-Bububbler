# Сборка для macOS

Нужны Node.js 20+, Python 3.10+, Go 1.25 и зависимости из `photoshop-plugin/package.json`. Из корня репозитория выполните

```sh
npm install --prefix photoshop-plugin --no-package-lock
node photoshop-plugin/build.mjs --mac
python3 checks/verify-mac.py OCR-Bububbler-1.6.1-macOS.zip
```

Команда собирает панель UXP и универсальный модуль WebKit для Photoshop 24 и 25. Модуль использует общий с Windows обмен файлами из `windows-compat/session.go`. В Photoshop 26+ движок загружает сама панель. ZIP не проходит подпись Developer ID и нотарификацию.

Для проверки в WebKit распакуйте ZIP во временную папку. Задайте `ILIN_MAC=1` и `ILIN_PANEL_DIR` с абсолютным путём к папке с `manifest.json`. Нужны Playwright Core с WebKit, jsdom и fflate. Создавайте тестовые файлы только в распакованной копии.

```sh
node checks/prepare-ocr-tests.cjs
node checks/ilin-uxp-panel.cjs
node checks/verify-offline.cjs
node checks/verify-bubble-groups.cjs
```

На Mac проверьте установку, повторную установку и открытие панели. Для Photoshop 24 и 25 отдельно проверьте запуск OCR-Bububbler-Worker при первом импорте и распознавании. На обеих архитектурах проверьте повторное открытие PSD и соответствие перевода номерам бабблов.
