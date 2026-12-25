---
"@usine/server": patch
---

The desktop app has an icon in the macOS menu bar, or in the system tray on Windows and Linux. Its menu lists what needs you, the failed runs, and the running runs, and approves a run without opening the window. Closing the window now keeps the app running while the icon shows. To quit, choose **Quit usine** in the menu. To make closing the window quit the app again, turn off **Show in menu bar** or **Show in system tray** in **Settings…**, or set `menu_bar` to `false` in `usine-rune/config.json`. **Settings…** also has a new switch, **Open at login**.
