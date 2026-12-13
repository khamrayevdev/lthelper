<div align="center">

<img src="icons/logo.svg" width="112" alt="Логотип LThelper">

# LThelper

**Спенд, лимиты, статусы, профит и ROI всех кабинетов Facebook в одном окне Chrome**

[![Версия](https://img.shields.io/badge/версия-0.9.2-10B981?style=for-the-badge)](manifest.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest_V3-0891B2?style=for-the-badge&logo=googlechrome&logoColor=white)](#install)
[![Telegram-канал](https://img.shields.io/badge/Telegram-@traffdev-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)](https://t.me/traffdev)

<br>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/accounts-light.png">
  <img src="docs/screenshots/accounts-dark.png" width="780" alt="Раздел «Кабинеты»: спенд, профит и ROI по каждому кабинету">
</picture>

<sub>На скриншотах демо-данные</sub>

</div>

## Возможности

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/icons/accounts.svg" width="22" height="22" alt="" align="top">&nbsp; <b>Все кабинеты на одном экране</b><br>
      Спенд, дневной лимит, баланс, статус и отклонённые объявления. Группировка по BM, категориям и типам.
    </td>
    <td width="50%" valign="top">
      <img src="docs/icons/profit.svg" width="22" height="22" alt="" align="top">&nbsp; <b>Профит и ROI без трекера</b><br>
      Доход считается по событиям пикселя: конверсии × выплата или ценность события.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/icons/history.svg" width="22" height="22" alt="" align="top">&nbsp; <b>История</b><br>
      Графики спенда и профита по дням за 30, 60 и 90 дней.
    </td>
    <td width="50%" valign="top">
      <img src="docs/icons/analytics.svg" width="22" height="22" alt="" align="top">&nbsp; <b>Аналитика</b><br>
      Часы, гео, плейсменты и рейтинг креативов по названию сразу по всем кабинетам.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/icons/types.svg" width="22" height="22" alt="" align="top">&nbsp; <b>Свои типы</b><br>
      PWA, NUTRA или любые другие: свои ключевые слова, события, выплаты и фильтр.
    </td>
    <td width="50%" valign="top">
      <img src="docs/icons/alerts.svg" width="22" height="22" alt="" align="top">&nbsp; <b>Алерты в Chrome и Telegram</b><br>
      Бан, биллинг, отклонённые объявления, лимиты, молчащий пиксель и «Слив»: спенд без конверсий.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/icons/pixels.svg" width="22" height="22" alt="" align="top">&nbsp; <b>Пиксели</b><br>
      Активность за 24 часа, создание, привязка к кабинетам и тестовое событие CAPI.
    </td>
    <td width="50%" valign="top">
      <img src="docs/icons/comments.svg" width="22" height="22" alt="" align="top">&nbsp; <b>Комментарии</b><br>
      Поиск по словам, скрытие и удаление комментариев под рекламой Facebook и подключённого Instagram.
    </td>
  </tr>
</table>

<img src="docs/icons/speed.svg" width="22" height="22" alt="" align="top">&nbsp; **Быстрое обновление.** Сначала загружаются цифры за сегодня, остальные периоды догружаются следом. Сегодняшний день сравнивается со вчерашним до этого же часа.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/stats.png" alt="Раздел «Статистика»: кампании с профитом и ROI"></td>
    <td width="50%"><img src="docs/screenshots/history.png" alt="Раздел «История»: график спенда и профита по дням"></td>
  </tr>
  <tr>
    <td align="center"><sub>Статистика по кампаниям</sub></td>
    <td align="center"><sub>История по дням</sub></td>
  </tr>
</table>

<a id="install"></a>

## <img src="docs/icons/install.svg" width="26" height="26" alt="" align="top">&nbsp; Установка

1. Скачайте код: **Code → Download ZIP** и распакуйте, либо выполните:

   ```bash
   git clone https://github.com/khamrayevdev/lthelper.git
   ```

2. Откройте `chrome://extensions` и включите **Режим разработчика** (Developer mode).
3. Нажмите **Загрузить распакованное** (Load unpacked) и выберите папку `lthelper`.

Сборка и `npm install` не нужны.

## <img src="docs/icons/profit.svg" width="26" height="26" alt="" align="top">&nbsp; Первый запуск

1. Откройте Ads Manager в соседней вкладке Chrome.
2. Откройте LThelper и нажмите **Перехватить токен**.
3. В настройках ⚙ откройте **Конверсии и доход**, выберите событие пикселя и укажите выплату.
4. Если выплаты разные, добавьте свои типы в карточке **Типы (вертикали)**.

## <img src="docs/icons/keyboard.svg" width="26" height="26" alt="" align="top">&nbsp; Горячие клавиши

| Клавиша | Действие |
| :---: | --- |
| `Alt` + `Shift` + `L` | Открыть LThelper |
| `R` | Обновить данные |
| `/` | Поиск |
| `1` … `8` | Переключить раздел |

## <img src="docs/icons/shield.svg" width="26" height="26" alt="" align="top">&nbsp; Безопасность

- Токен Facebook хранится локально в вашем браузере и отправляется только на серверы Facebook.
- Telegram и сервис курсов валют подключаются, только если вы сами их включите.
- Нет аналитики, рекламы и сторонних библиотек.
- Изменения в Facebook (пиксели и комментарии) выполняются только после вашего подтверждения. Кампании, бюджеты и ставки расширение не меняет.

> [!WARNING]
> Токен даёт доступ к вашим рекламным кабинетам. Никому не отправляйте его и файл настроек, сохранённый вместе с токенами.

<div align="center">

<br>

### Новости и обновления

[![Подписаться на Telegram-канал](https://img.shields.io/badge/Подписаться-t.me/traffdev-26A5E4?style=for-the-badge&logo=telegram&logoColor=white)](https://t.me/traffdev)

<sub>LThelper не связан с Meta Platforms, Inc.</sub>

</div>
