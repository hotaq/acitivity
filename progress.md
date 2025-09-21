# Dashboard TODO & Status

## ✅ Completed
- Implement four-card dashboard layout (Now Playing, System Health, Resource Trends, Recent Activity)
- Create Tauri `get_dashboard_snapshot` command for CPU, memory, swap, and top processes
- Add Spotify play/pause/next/previous controls via AppleScript commands
- Style UI with glassmorphism grid, centered clock card, and responsive design
- Replace waveform with smooth ambient animation independent of Spotify API
- Push system metrics every 5s from Tauri and handle updates via event subscription
- Detect Spotify or Apple Music playback and display real metadata/artwork
- Global keyboard shortcuts: Space (play/pause), ← (previous), → (next)
- Enhanced CPU trends with gradient area chart and live stats summary
- Persist dashboard snapshot/trend history between launches (local storage)
- Network monitoring card (download/upload throughput, totals, unit toggle)
- Card visibility settings (choose 2–4 cards, persisted locally)
- Dashboard clock displays live seconds with clear styling
- Lyrics overlay with Musixmatch/LRCLib integration and synced highlighting

## 🔄 In Progress / Planned
