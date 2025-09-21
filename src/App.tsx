import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./App.css";

type ProcessSnapshot = {
  pid: number;
  name: string;
  cpu_usage: number;
  memory_kib: number;
};

type DashboardSnapshot = {
  timestamp: number;
  cpu_usage: number;
  memory_used_kib: number;
  memory_total_kib: number;
  swap_used_kib: number;
  swap_total_kib: number;
  load_average_one: number;
  processes: ProcessSnapshot[];
  network: NetworkSnapshot;
};

type NetworkInterfaceSnapshot = {
  name: string;
  down_kib_per_sec: number;
  up_kib_per_sec: number;
  total_received_kib: number;
  total_transmitted_kib: number;
};

type NetworkSnapshot = {
  down_kib_per_sec: number;
  up_kib_per_sec: number;
  total_received_kib: number;
  total_transmitted_kib: number;
  interfaces: NetworkInterfaceSnapshot[];
};

type ActivityEntry = {
  title: string;
  detail: string;
  timestamp: string;
};

type PlaybackState = "inactive" | "stopped" | "paused" | "playing";

type TrackPayload = {
  title: string;
  artist: string;
  album: string;
  source: string;
  artwork_url?: string | null;
  duration_sec: number;
  position_sec: number;
};

type NowPlayingPayload = {
  state: PlaybackState;
  track?: TrackPayload | null;
};

type TrackPlayback = {
  title: string;
  artist: string;
  album: string;
  source: string;
  artworkUrl?: string;
  durationSec: number;
  positionSec: number;
};

type LyricLine = {
  text: string;
  timestamp_ms?: number;
};

type LyricsPayload = {
  provider: string;
  synced: boolean;
  lines: LyricLine[];
};

type ActivityCard = {
  id: string;
  title: string;
  accent: string;
  description?: string;
  body: ReactNode;
  footer?: ReactNode;
};

type CardId = "music" | "system" | "network" | "trends" | "timeline";

const ALL_CARD_IDS: CardId[] = ["music", "system", "network", "trends", "timeline"];
const DEFAULT_VISIBLE_CARDS: CardId[] = ["music", "system", "network", "trends"];
const MIN_VISIBLE_CARDS = 2;
const MAX_VISIBLE_CARDS = 4;

const CARD_LABELS: Record<CardId, string> = {
  music: "Now Playing",
  system: "System Health",
  network: "Network Monitoring",
  trends: "Resource Trends",
  timeline: "Recent Activity",
};

const FALLBACK_ACTIVITY: ActivityEntry[] = [
  {
    title: "Visual Studio Code",
    detail: "Staged dashboard layout tweaks",
    timestamp: "Just now",
  },
  {
    title: "Spotify",
    detail: "Switched playlist to Focus Flow",
    timestamp: "4 min ago",
  },
  {
    title: "System Monitor",
    detail: "CPU spiked to 82% during build",
    timestamp: "12 min ago",
  },
];

const MAX_TREND_POINTS = 24;
const DASHBOARD_STORAGE_KEY = "dashboard-state";

type MemoryUnit = "auto" | "MB" | "GB";

type PersistedDashboardState = {
  snapshot: DashboardSnapshot | null;
  trendPoints: number[];
  memoryUnit: MemoryUnit;
  visibleCards: CardId[];
};

function formatSeconds(totalSeconds: number) {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return "--:--";
  }

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.floor(totalSeconds % 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatMemoryFromKiB(kib: number, unit: MemoryUnit = "auto") {
  if (kib <= 0) {
    return "0 GB";
  }

  let normalized = kib;
  const gbEstimate = normalized / (1024 * 1024);
  if (gbEstimate > 512) {
    normalized /= 1024;
  }

  const toMB = normalized / 1024;
  const toGB = toMB / 1024;

  if (unit === "MB") {
    return `${toMB.toFixed(toMB < 10 ? 1 : 0)} MB`;
  }

  if (unit === "GB") {
    return `${toGB.toFixed(toGB < 10 ? 1 : 0)} GB`;
  }

  if (toGB >= 1) {
    return `${toGB.toFixed(toGB < 10 ? 1 : 0)} GB`;
  }

  if (toMB >= 1) {
    return `${toMB.toFixed(toMB < 10 ? 1 : 0)} MB`;
  }

  return `${normalized.toFixed(0)} KB`;
}

function percentage(part: number, total: number) {
  if (!total || total <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, (part / total) * 100));
}

function formatThroughput(kibPerSec: number) {
  if (!Number.isFinite(kibPerSec) || kibPerSec <= 0.05) {
    return "0 Mbps";
  }

  const mbps = (kibPerSec * 8) / 1024;
  return `${mbps >= 10 ? mbps.toFixed(0) : mbps.toFixed(1)} Mbps`;
}


function sanitizeVisibleCards(visible: CardId[] | undefined): CardId[] {
  const unique: CardId[] = [];
  const source = visible ?? [];

  for (const id of source) {
    if (ALL_CARD_IDS.includes(id) && !unique.includes(id)) {
      unique.push(id);
    }
  }

  for (const id of DEFAULT_VISIBLE_CARDS) {
    if (!unique.includes(id) && unique.length < MAX_VISIBLE_CARDS) {
      unique.push(id);
    }
  }

  if (unique.length < MIN_VISIBLE_CARDS) {
    for (const id of ALL_CARD_IDS) {
      if (!unique.includes(id)) {
        unique.push(id);
      }
      if (unique.length >= MIN_VISIBLE_CARDS) {
        break;
      }
    }
  }

  return unique.slice(0, MAX_VISIBLE_CARDS);
}

function loadPersistedState(): PersistedDashboardState | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    const raw = window.localStorage.getItem(DASHBOARD_STORAGE_KEY);
    if (!raw) {
      return null;
    }

    const parsed = JSON.parse(raw) as PersistedDashboardState;
    if (!Array.isArray(parsed?.trendPoints)) {
      return null;
    }

    return {
      snapshot: parsed.snapshot ?? null,
      trendPoints: Array.isArray(parsed.trendPoints) ? parsed.trendPoints : [],
      memoryUnit: parsed.memoryUnit ?? "auto",
      visibleCards: sanitizeVisibleCards(parsed.visibleCards as CardId[] | undefined),
    };
  } catch (error) {
    console.error("Failed to load persisted dashboard state", error);
    return null;
  }
}

function persistState(next: PersistedDashboardState) {
  if (typeof window === "undefined") {
    return;
  }

  try {
    const payload: PersistedDashboardState = {
      snapshot: next.snapshot ?? null,
      trendPoints: next.trendPoints.slice(-MAX_TREND_POINTS),
      memoryUnit: next.memoryUnit,
      visibleCards: sanitizeVisibleCards(next.visibleCards),
    };

    window.localStorage.setItem(DASHBOARD_STORAGE_KEY, JSON.stringify(payload));
  } catch (error) {
    console.error("Failed to persist dashboard state", error);
  }
}

function formatPlaybackState(state: PlaybackState) {
  switch (state) {
    case "playing":
      return "Playing";
    case "paused":
      return "Paused";
    case "stopped":
      return "Stopped";
    default:
      return "Inactive";
  }
}

function App() {
  const persistedState = useMemo(() => loadPersistedState(), []);
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(
    () => persistedState?.snapshot ?? null,
  );
  const [trendPoints, setTrendPoints] = useState<number[]>(
    () => persistedState?.trendPoints?.slice(-MAX_TREND_POINTS) ?? [],
  );
  const [memoryUnit, setMemoryUnit] = useState<MemoryUnit>(
    () => persistedState?.memoryUnit ?? "auto",
  );
  const [visibleCards, setVisibleCards] = useState<CardId[]>(() =>
    sanitizeVisibleCards(persistedState?.visibleCards),
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButtonRef = useRef<HTMLButtonElement | null>(null);
  const settingsPanelRef = useRef<HTMLDivElement | null>(null);
  const [timestamp, setTimestamp] = useState(() => new Date());
  const sparklineGradientId = useId();
  const [nowPlaying, setNowPlaying] = useState<{ state: PlaybackState; track: TrackPlayback | null }>(
    () => ({ state: "inactive", track: null }),
  );
  const [trackDuration, setTrackDuration] = useState(0);
  const [trackProgress, setTrackProgress] = useState(0);
  const [nowPlayingUpdatedAt, setNowPlayingUpdatedAt] = useState<Date | null>(null);
  const [controlBusy, setControlBusy] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  const [lyrics, setLyrics] = useState<LyricsPayload | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);
  const [lyricsError, setLyricsError] = useState<string | null>(null);

  const currentTrackSignature = useMemo(() => {
    if (!nowPlaying.track) {
      return "";
    }
    return `${nowPlaying.track.title}::${nowPlaying.track.artist}::${nowPlaying.track.album}`;
  }, [nowPlaying.track?.album, nowPlaying.track?.artist, nowPlaying.track?.title]);

  const applySnapshot = useCallback(
    (data: DashboardSnapshot) => {
      setSnapshot(data);
      setTrendPoints((prev) => {
        const next = [...prev, data.cpu_usage];
        if (next.length > MAX_TREND_POINTS) {
          next.shift();
        }
        persistState({ snapshot: data, trendPoints: next, memoryUnit, visibleCards });
        return next;
      });
    },
    [memoryUnit, visibleCards],
  );

  const fetchSnapshot = useCallback(async () => {
    try {
      const data = await invoke<DashboardSnapshot>("get_dashboard_snapshot");
      applySnapshot(data);
    } catch (error) {
      console.error("Failed to refresh dashboard snapshot", error);
    }
  }, [applySnapshot]);

  const fetchNowPlaying = useCallback(async () => {
    try {
      const data = await invoke<NowPlayingPayload>("get_now_playing");
      const track = data.track
        ? (() => {
            const rawDuration = Number(data.track.duration_sec);
            const rawPosition = Number(data.track.position_sec);
            const durationSec = Number.isFinite(rawDuration) ? Math.max(0, rawDuration) : 0;
            const clampedPosition = Number.isFinite(rawPosition) ? Math.max(0, rawPosition) : 0;
            const positionSec = durationSec > 0 ? Math.min(durationSec, clampedPosition) : clampedPosition;

            return {
              title: data.track.title,
              artist: data.track.artist,
              album: data.track.album,
              source: data.track.source,
              artworkUrl: data.track.artwork_url ?? undefined,
              durationSec,
              positionSec,
            };
          })()
        : null;

      setNowPlaying({ state: data.state, track });
      if (track) {
        setTrackDuration(track.durationSec);
        setTrackProgress(track.positionSec);
      } else {
        setTrackDuration(0);
        setTrackProgress(0);
      }
      setNowPlayingUpdatedAt(new Date());
    } catch (error) {
      console.error("Failed to fetch Spotify playback state", error);
    }
  }, []);

  const triggerControl = useCallback(
    async (
      command: "spotify_play_pause" | "spotify_next_track" | "spotify_previous_track",
    ) => {
      setControlBusy(true);
      try {
        await invoke<void>(command);
        await fetchNowPlaying();
        setControlError(null);
      } catch (error) {
        console.error(`Failed to run ${command}`, error);
        const message =
          error instanceof Error ? error.message : "Could not reach Spotify";
        setControlError(message);
      } finally {
        setControlBusy(false);
      }
    },
    [fetchNowPlaying],
  );

  const handlePlayPause = useCallback(() => {
    void triggerControl("spotify_play_pause");
  }, [triggerControl]);

  const handleNext = useCallback(() => {
    void triggerControl("spotify_next_track");
  }, [triggerControl]);

  const handlePrevious = useCallback(() => {
    void triggerControl("spotify_previous_track");
  }, [triggerControl]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
        return;
      }

      if (event.code === "Space") {
        event.preventDefault();
        handlePlayPause();
      } else if (event.code === "ArrowRight") {
        event.preventDefault();
        handleNext();
      } else if (event.code === "ArrowLeft") {
        event.preventDefault();
        handlePrevious();
      }
    };

    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [handleNext, handlePlayPause, handlePrevious]);

  useEffect(() => {
    if (!settingsOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSettingsOpen(false);
      }
    };

    const handleClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        settingsPanelRef.current &&
        !settingsPanelRef.current.contains(target) &&
        settingsButtonRef.current &&
        !settingsButtonRef.current.contains(target)
      ) {
        setSettingsOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("mousedown", handleClick);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("mousedown", handleClick);
    };
  }, [settingsOpen]);

  useEffect(() => {
    let unsub: (() => void) | undefined;

    const subscribe = async () => {
      try {
        unsub = await listen<DashboardSnapshot>("system-metrics", (event) => {
          applySnapshot(event.payload);
        });
      } catch (error) {
        console.error("Failed to subscribe to system metrics", error);
      }
    };

    fetchSnapshot();
    void subscribe();

    return () => {
      if (unsub) {
        unsub();
      }
    };
  }, [applySnapshot, fetchSnapshot]);

  useEffect(() => {
    fetchNowPlaying();
    const interval = window.setInterval(fetchNowPlaying, 5_000);
    return () => window.clearInterval(interval);
  }, [fetchNowPlaying]);

  useEffect(() => {
    const timer = window.setInterval(() => setTimestamp(new Date()), 16);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!currentTrackSignature) {
      setLyrics(null);
      setLyricsError(null);
      setLyricsLoading(false);
      return;
    }

    let cancelled = false;
    setLyrics(null);
    setLyricsError(null);
    setLyricsLoading(true);

    invoke<LyricsPayload>("get_synced_lyrics", {
      title: nowPlaying.track?.title ?? "",
      artist: nowPlaying.track?.artist ?? "",
      durationSec: nowPlaying.track?.durationSec ?? null,
    })
      .then((payload) => {
        if (cancelled) {
          return;
        }
        const filtered = (payload.lines ?? []).filter(
          (line) => line.text && line.text.trim().length > 0,
        );
        setLyrics({
          ...payload,
          lines: filtered,
        });
      })
      .catch((error) => {
        if (cancelled) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        setLyrics(null);
        setLyricsError(message);
      })
      .finally(() => {
        if (!cancelled) {
          setLyricsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    currentTrackSignature,
    nowPlaying.track?.artist,
    nowPlaying.track?.durationSec,
    nowPlaying.track?.title,
  ]);

  useEffect(() => {
    if (nowPlayingUpdatedAt && nowPlaying.state === "playing") {
      const article = `${nowPlaying.track?.title} by ${nowPlaying.track?.artist}`;
      document.title = `${article} • Activity Monitor`;
      return () => {
        document.title = "Activity Monitor";
      };
    }
    document.title = "Activity Monitor";
    return undefined;
  }, [nowPlaying.state, nowPlaying.track?.artist, nowPlaying.track?.title, nowPlayingUpdatedAt]);

  useEffect(() => {
    if (nowPlaying.state !== "playing" || trackDuration <= 0 || !nowPlaying.track) {
      return;
    }

    const basePosition = nowPlaying.track.positionSec;
    const baseTimestamp = nowPlayingUpdatedAt?.getTime() ?? Date.now();

    const updateProgress = () => {
      const elapsed = (Date.now() - baseTimestamp) / 1000;
      const next = Math.min(trackDuration, basePosition + Math.max(0, elapsed));
      setTrackProgress(next);
    };

    updateProgress();
    const interval = window.setInterval(updateProgress, 200);
    return () => window.clearInterval(interval);
  }, [
    nowPlaying.state,
    nowPlaying.track,
    nowPlayingUpdatedAt,
    trackDuration,
  ]);

  const timeFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
      }),
    [],
  );

  const timeBreakdown = useMemo(() => {
    const parts = timeFormatter.formatToParts(timestamp);
    const hour =
      parts.find((part) => part.type === "hour")?.value ??
      String(timestamp.getHours()).padStart(2, "0");
    const minute =
      parts.find((part) => part.type === "minute")?.value ??
      String(timestamp.getMinutes()).padStart(2, "0");
    const second =
      parts.find((part) => part.type === "second")?.value ??
      String(timestamp.getSeconds()).padStart(2, "0");
    const dayPeriod = parts.find((part) => part.type === "dayPeriod")?.value ?? "";
    return { hour, minute, second, dayPeriod };
  }, [timeFormatter, timestamp]);

  const formattedDate = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
      }).format(timestamp),
    [timestamp],
  );

  const sparklineData = useMemo(() => {
    if (!trendPoints.length) {
      return {
        line: "",
        area: "",
        min: 0,
        max: 0,
        avg: 0,
        latest: 0,
      };
    }

    const max = Math.max(...trendPoints);
    const min = Math.min(...trendPoints);
    const range = max - min || 1;
    const lastIndex = trendPoints.length - 1 || 1;

    const coords = trendPoints.map((value, index) => {
      const x = (index / lastIndex) * 100;
      const y = 100 - ((value - min) / range) * 80 - 10;
      return { x, y };
    });

    const line = coords
      .map((point, index) => `${index === 0 ? "M" : "L"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
      .join(" ");

    const startX = coords[0].x.toFixed(2);
    const endX = coords[coords.length - 1].x.toFixed(2);
    const areaSegments = coords
      .map((point) => `L ${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
      .join(" ");
    const area = `M ${startX} 100 ${areaSegments} L ${endX} 100 Z`;

    const avg = trendPoints.reduce((total, value) => total + value, 0) / trendPoints.length;
    const latest = trendPoints[trendPoints.length - 1];

    return { line, area, min, max, avg, latest };
  }, [trendPoints]);

  const systemStats = useMemo(() => {
    if (!snapshot) {
      return [
        { label: "CPU Load", value: "–", meta: "Awaiting sample" },
        { label: "Memory", value: "–", meta: "Preparing snapshot" },
        { label: "Swap", value: "–", meta: "Preparing snapshot" },
      ];
    }

    const cpuValue = `${Math.round(snapshot.cpu_usage)}%`;
    const memoryRatio = `${formatMemoryFromKiB(snapshot.memory_used_kib, memoryUnit)} / ${formatMemoryFromKiB(snapshot.memory_total_kib, memoryUnit)}`;
    const memoryPercent = `${Math.round(percentage(snapshot.memory_used_kib, snapshot.memory_total_kib))}% used`;

    const swapValue = snapshot.swap_total_kib
      ? `${formatMemoryFromKiB(snapshot.swap_used_kib, memoryUnit)} / ${formatMemoryFromKiB(snapshot.swap_total_kib, memoryUnit)}`
      : "—";
    const swapMeta = snapshot.swap_total_kib ? `${Math.round(percentage(snapshot.swap_used_kib, snapshot.swap_total_kib))}% used` : "Swap disabled";

    return [
      { label: "CPU Load", value: cpuValue, meta: `1m avg ${snapshot.load_average_one.toFixed(2)}` },
      { label: "Memory", value: memoryRatio, meta: memoryPercent },
      { label: "Swap", value: swapValue, meta: swapMeta },
    ];
  }, [memoryUnit, snapshot]);

  const activityFeed = useMemo<ActivityEntry[]>(() => {
    if (!snapshot || snapshot.processes.length === 0) {
      return FALLBACK_ACTIVITY;
    }

    return snapshot.processes.map((process) => ({
      title: process.name,
      detail: `${process.cpu_usage.toFixed(1)}% CPU • ${formatMemoryFromKiB(process.memory_kib, memoryUnit)}`,
      timestamp: `PID ${process.pid}`,
    }));
  }, [memoryUnit, snapshot]);

  const networkStats = useMemo(() => {
    if (!snapshot?.network) {
      return {
        down: "0 Mbps",
        up: "0 Mbps",
        totalDown: "0 GB",
        totalUp: "0 GB",
        interfaces: [] as {
          name: string;
          down: string;
          up: string;
          totalDown: string;
          totalUp: string;
        }[],
      };
    }

    const down = formatThroughput(snapshot.network.down_kib_per_sec);
    const up = formatThroughput(snapshot.network.up_kib_per_sec);
    const totalDown = formatMemoryFromKiB(snapshot.network.total_received_kib, memoryUnit);
    const totalUp = formatMemoryFromKiB(snapshot.network.total_transmitted_kib, memoryUnit);

    const interfaces = snapshot.network.interfaces
      ?.map((iface) => ({
        name: iface.name,
        down: formatThroughput(iface.down_kib_per_sec),
        up: formatThroughput(iface.up_kib_per_sec),
        totalDown: formatMemoryFromKiB(iface.total_received_kib, memoryUnit),
        totalUp: formatMemoryFromKiB(iface.total_transmitted_kib, memoryUnit),
      }))
      .filter((iface) => iface.name.trim().length > 0)
      .slice(0, 3);

    return {
      down,
      up,
      totalDown,
      totalUp,
      interfaces,
    };
  }, [memoryUnit, snapshot]);

  const playbackProgressPercent = nowPlaying.track && trackDuration > 0 ? (trackProgress / trackDuration) * 100 : 0;
  const playbackProgressWidth = Math.min(100, Math.max(0, playbackProgressPercent));
  const playbackPositionLabel = nowPlaying.track ? formatSeconds(trackProgress) : "--:--";
  const playbackDurationLabel = nowPlaying.track ? formatSeconds(trackDuration) : "--:--";
  const playbackStateLabel = formatPlaybackState(nowPlaying.state);
  const controlsDisabled = controlBusy || nowPlaying.state === "inactive";
  const skipDisabled = controlsDisabled || !nowPlaying.track;
  const waveActive = nowPlaying.state === "playing";

  const waveBars = useMemo(() => {
    const bars = 17;
    const baseline = waveActive ? 20 : 14;
    const amplitude = waveActive ? 32 : 18;

    return Array.from({ length: bars }, (_, index) => {
      const t = index / (bars - 1);
      const envelope = Math.sin(Math.PI * t) ** 1.4;
      const phase = timestamp.getTime() / 600 + t * Math.PI * 2 + trackProgress * 0.25;
      const oscillation = (Math.sin(phase) + 1) / 2;
      const height = baseline + envelope * oscillation * amplitude + envelope * amplitude * 0.2;
      return Math.max(baseline, Math.min(baseline + amplitude, height));
    });
  }, [timestamp, trackProgress, waveActive]);

  const playbackSourceLabel =
    nowPlaying.track?.source ?? (nowPlaying.state !== "inactive" ? "Media Player" : "");

  const hasArtwork = Boolean(nowPlaying.track?.artworkUrl);

  const nowPlayingAccent = useMemo(() => {
    const active = nowPlaying.state === "playing";
    const source = playbackSourceLabel.toLowerCase();

    if (source.includes("spotify")) {
      return active
        ? "linear-gradient(135deg, rgba(30, 215, 96, 0.85), rgba(29, 185, 84, 0.65))"
        : "linear-gradient(135deg, rgba(30, 215, 96, 0.4), rgba(29, 185, 84, 0.25))";
    }

    if (source.includes("apple")) {
      return active
        ? "linear-gradient(135deg, rgba(236, 72, 153, 0.85), rgba(244, 114, 182, 0.65))"
        : "linear-gradient(135deg, rgba(236, 72, 153, 0.4), rgba(244, 114, 182, 0.25))";
    }

    return active
      ? "linear-gradient(135deg, rgba(99, 102, 241, 0.85), rgba(56, 189, 248, 0.65))"
      : "linear-gradient(135deg, rgba(99, 102, 241, 0.4), rgba(56, 189, 248, 0.25))";
  }, [nowPlaying.state, playbackSourceLabel]);

  const nowPlayingStyle = useMemo<CSSProperties>(() => {
    const style: CSSProperties = {};
    (style as Record<string, string>)["--now-playing-accent"] = nowPlayingAccent;

    if (hasArtwork && nowPlaying.track?.artworkUrl) {
      (style as Record<string, string>)["--now-playing-art"] = `url(${nowPlaying.track.artworkUrl})`;
    }

    return style;
  }, [hasArtwork, nowPlaying.track?.artworkUrl, nowPlayingAccent]);

  const eqBars = useMemo(
    () => waveBars.slice(0, 9).map((height) => Math.max(8, Math.min(42, height - 6))),
    [waveBars],
  );

  const activeLyricIndex = useMemo(() => {
    if (!lyrics?.synced || !lyrics.lines.length) {
      return -1;
    }

    const currentMs = Math.floor(trackProgress * 1000);
    let index = -1;
    for (let i = 0; i < lyrics.lines.length; i += 1) {
      const line = lyrics.lines[i];
      if (typeof line.timestamp_ms !== "number") {
        continue;
      }
      if (line.timestamp_ms <= currentMs) {
        index = i;
      } else {
        break;
      }
    }
    return index;
  }, [lyrics, trackProgress]);

  const activeLyric = useMemo(() => {
    if (!lyrics?.lines.length) {
      return null;
    }

    if (lyrics.synced) {
      if (activeLyricIndex >= 0 && lyrics.lines[activeLyricIndex]) {
        return lyrics.lines[activeLyricIndex];
      }
      return null;
    }

    return lyrics.lines[0] ?? null;
  }, [activeLyricIndex, lyrics]);

  const nextLyric = useMemo(() => {
    if (!lyrics?.synced || activeLyricIndex < 0) {
      return null;
    }

    return lyrics.lines[activeLyricIndex + 1] ?? null;
  }, [activeLyricIndex, lyrics]);

  const trendStats = useMemo(() => {
    const { min, max, avg, latest } = sparklineData;
    return {
      min: Math.round(min),
      max: Math.round(max),
      avg: Math.round(avg),
      latest: Math.round(latest),
    };
  }, [sparklineData]);

  const toggleCardVisibility = useCallback(
    (cardId: CardId) => {
      setVisibleCards((prev) => {
        const exists = prev.includes(cardId);
        if (exists) {
          if (prev.length <= MIN_VISIBLE_CARDS) {
            return prev;
          }
          const next = prev.filter((id) => id !== cardId);
          persistState({
            snapshot,
            trendPoints,
            memoryUnit,
            visibleCards: next,
          });
          return next;
        }

        if (prev.length >= MAX_VISIBLE_CARDS) {
          return prev;
        }

        const next = [...prev, cardId].sort(
          (a, b) => ALL_CARD_IDS.indexOf(a) - ALL_CARD_IDS.indexOf(b),
        );
        persistState({
          snapshot,
          trendPoints,
          memoryUnit,
          visibleCards: next,
        });
        return next;
      });
    },
    [memoryUnit, snapshot, trendPoints],
  );

  const nowPlayingDescription = nowPlaying.track
    ? `Live from ${playbackSourceLabel}`
    : "No playback detected";

  const nowPlayingFooter = useMemo<ReactNode>(() => {
    if (controlError) {
      return <span className="error-text">{controlError}</span>;
    }

    const statusText = (() => {
      switch (nowPlaying.state) {
        case "playing":
          return "Streaming from Spotify";
        case "paused":
          return "Spotify paused";
        case "stopped":
          return "Spotify stopped";
        default:
          return "Spotify inactive";
      }
    })();

    if (!nowPlayingUpdatedAt) {
      return <span>{statusText}</span>;
    }

    const timeLabel = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    }).format(nowPlayingUpdatedAt);

    return <span>{`${statusText} • Synced ${timeLabel}`}</span>;
  }, [controlError, nowPlaying.state, nowPlayingUpdatedAt]);

  const cards = useMemo<ActivityCard[]>(() => {
    const lyricLines = lyrics?.lines ?? [];
    const lyricHasLines = lyricLines.length > 0;
    const lyricProvider = lyrics?.provider ?? "Unavailable";
    const lyricSynced = Boolean(lyrics?.synced);

    const base: ActivityCard[] = [
      {
        id: "music",
        title: "Now Playing",
        accent: "var(--accent-music)",
        description: nowPlayingDescription,
        body: (
          <div className="now-playing-block">
            <div
              className={`now-playing ${nowPlaying.state}${hasArtwork ? " has-art" : ""}`}
              style={nowPlayingStyle}
            >
              <div className="now-playing-backdrop" aria-hidden="true" />
              {nowPlaying.track ? (
                <>
                  <div className="track-summary">
                    <div className="album-wrap">
                      {hasArtwork ? (
                        <img
                          src={nowPlaying.track.artworkUrl}
                          alt={`Album artwork for ${nowPlaying.track.album}`}
                          loading="lazy"
                        />
                      ) : (
                        <div className="track-artwork placeholder" aria-hidden="true">
                          <span>♪</span>
                        </div>
                      )}
                      <span className="album-ring" aria-hidden="true" />
                    </div>
                    <div className="track-meta">
                      <span className="track-source-badge">{playbackSourceLabel}</span>
                      <p className="track-title">{nowPlaying.track.title}</p>
                      <p className="track-artist">{nowPlaying.track.artist}</p>
                      <p className="track-album">{nowPlaying.track.album}</p>
                    </div>
                    <span className={`track-state ${nowPlaying.state}`}>{playbackStateLabel}</span>
                  </div>
                  <div className="progress-bar">
                    <div style={{ width: `${Math.round(playbackProgressWidth)}%` }} />
                  </div>
                  <div className="progress-meta">
                    <span>{playbackPositionLabel}</span>
                    <span>{playbackDurationLabel}</span>
                  </div>
                  <div className={`now-playing-eq ${waveActive ? "active" : ""}`} aria-hidden="true">
                    {eqBars.map((height, index) => (
                      <span key={index} style={{ height: `${height}px` }} />
                    ))}
                  </div>
                </>
              ) : (
                <div className="now-playing-empty">
                  <p className="empty-title">Nothing playing</p>
                  <p className="empty-subtitle">Start playback to see track details.</p>
                </div>
              )}
              <div className="player-controls">
                <button
                  type="button"
                  className="player-button"
                  aria-label="Previous track"
                  title="Previous track"
                  onClick={handlePrevious}
                  disabled={skipDisabled}
                >
                  ⏮
                </button>
                <button
                  type="button"
                  className="player-button primary"
                  aria-label={nowPlaying.state === "playing" ? "Pause" : "Play"}
                  title={nowPlaying.state === "playing" ? "Pause" : "Play"}
                  onClick={handlePlayPause}
                  disabled={controlsDisabled}
                >
                  {nowPlaying.state === "playing" ? "⏸" : "▶"}
                </button>
                <button
                  type="button"
                  className="player-button"
                  aria-label="Next track"
                  title="Next track"
                  onClick={handleNext}
                  disabled={skipDisabled}
                >
                  ⏭
                </button>
              </div>
              <div className="lyrics-toggle">
                {lyricsLoading ? (
                  <span className="lyrics-status">Searching lyrics…</span>
                ) : null}
                {!lyricsLoading && lyricsError ? (
                  <span className="lyrics-status error">{lyricsError}</span>
                ) : null}
              </div>
            </div>
            {lyrics && !lyricsError ? (
              <div className={`lyrics-caption${lyricSynced ? " synced" : ""}`} aria-live="polite">
                <div className="lyrics-caption-meta">
                  <span>
                    Lyrics • {lyricProvider}
                    {lyricSynced ? " (synced)" : lyricHasLines ? " (unsynced)" : ""}
                  </span>
                  {lyricsLoading ? <span className="lyrics-status">Searching…</span> : null}
                  {!lyricsLoading && lyricsError ? (
                    <span className="lyrics-status error">{lyricsError}</span>
                  ) : null}
                </div>
                <div className="lyrics-caption-body">
                  <span className="lyrics-caption-current">
                    {activeLyric?.text ?? lyricsError ?? "Lyrics unavailable"}
                  </span>
                  {nextLyric ? (
                    <span className="lyrics-caption-next">{nextLyric.text}</span>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        ),
        footer: nowPlayingFooter,
      },
      {
        id: "system",
        title: "System Health",
        accent: "var(--accent-system)",
        description: "Live snapshot across CPU, memory, and swap",
        body: (
          <div className="system-card">
            <div className="memory-unit-toggle" role="group" aria-label="Memory units">
              {([
                { label: "Auto", value: "auto" },
                { label: "GB", value: "GB" },
                { label: "MB", value: "MB" },
              ] as const).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={`memory-unit-button${memoryUnit === option.value ? " active" : ""}`}
                  onClick={() => {
                    setMemoryUnit(option.value);
                    persistState({ snapshot, trendPoints, memoryUnit: option.value, visibleCards });
                  }}
                  aria-pressed={memoryUnit === option.value}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <div className="stat-grid">
              {systemStats.map((stat) => (
                <div key={stat.label} className="stat-card">
                  <span className="stat-label">{stat.label}</span>
                  <span className="stat-value">{stat.value}</span>
                  <span className="stat-meta">{stat.meta}</span>
                </div>
              ))}
            </div>
          </div>
        ),
        footer: <span>Auto-refresh every 5s</span>,
      },
      {
        id: "network",
        title: "Network Monitoring",
        accent: "var(--accent-network)",
        description: "Averaged over the last 5 seconds",
        body: (
          <div className="network-card">
            <div className="network-throughput">
              <div>
                <span className="network-label">Download</span>
                <span className="network-value">{networkStats.down}</span>
              </div>
              <div>
                <span className="network-label">Upload</span>
                <span className="network-value">{networkStats.up}</span>
              </div>
            </div>
            <div className="network-totals">
              <span>Total in • {networkStats.totalDown}</span>
              <span>Total out • {networkStats.totalUp}</span>
            </div>
            {networkStats.interfaces?.length ? (
              <div className="network-interfaces">
                {networkStats.interfaces.map((iface) => (
                  <div key={iface.name} className="network-interface-row">
                    <span className="network-interface-name">{iface.name}</span>
                    <span className="network-interface-speed">
                      ↓ {iface.down} · ↑ {iface.up}
                    </span>
                    <span className="network-interface-total">
                      Σ {iface.totalDown} / {iface.totalUp}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ),
        footer: <span>Optimum below 20 Mbps sustained</span>,
      },
      {
        id: "trends",
        title: "Resource Trends",
        accent: "var(--accent-trend)",
        description: "Rolling CPU usage trend",
        body: (
          <div className="trend-card">
            <svg
              className="sparkline"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              role="img"
              aria-label="CPU usage trend"
            >
              <defs>
                <linearGradient id={sparklineGradientId} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor="rgba(59, 130, 246, 0.65)" />
                  <stop offset="100%" stopColor="rgba(59, 130, 246, 0.05)" />
                </linearGradient>
              </defs>
              <path className="sparkline-area" d={sparklineData.area} fill={`url(#${sparklineGradientId})`} />
              <path className="sparkline-line" d={sparklineData.line} />
            </svg>
            <div className="trend-meta">
              <span>
                Points {trendPoints.length}/{MAX_TREND_POINTS}
              </span>
              <span>
                Updated {snapshot ? new Date(snapshot.timestamp * 1000).toLocaleTimeString(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                }) : "–"}
              </span>
            </div>
            <div className="trend-stats">
              <span className="primary">{trendStats.latest}% current</span>
              <span>{trendStats.avg}% avg</span>
              <span>{trendStats.max}% high</span>
              <span>{trendStats.min}% low</span>
            </div>
            <ul className="trend-legend">
              <li>
                <span className="legend-dot cpu" /> CPU usage
              </li>
              <li>
                <span className="legend-dot memory" /> 1m load average
              </li>
            </ul>
          </div>
        ),
        footer: snapshot ? (
          <span>
            Last sampled {new Date(snapshot.timestamp * 1000).toLocaleTimeString(undefined, {
              hour: "numeric",
              minute: "2-digit",
            })}
          </span>
        ) : (
          <span>Waiting for samples…</span>
        ),
      },
      {
        id: "timeline",
        title: "Recent Activity",
        accent: "var(--accent-timeline)",
        description: "Top processes by CPU",
        body: (
          <ul className="activity-feed">
            {activityFeed.map((entry) => (
              <li key={`${entry.title}-${entry.timestamp}`}>
                <div>
                  <p className="feed-title">{entry.title}</p>
                  <p className="feed-detail">{entry.detail}</p>
                </div>
                <span className="feed-timestamp">{entry.timestamp}</span>
              </li>
            ))}
          </ul>
        ),
        footer: <span>Plan a break every 30 minutes</span>,
      },
    ];

    const allowed = new Set<CardId>(visibleCards);
    let filtered = base.filter((card) => allowed.has(card.id as CardId));

    if (filtered.length < MIN_VISIBLE_CARDS) {
      filtered = base.slice(0, MIN_VISIBLE_CARDS);
    }

    if (filtered.length > MAX_VISIBLE_CARDS) {
      filtered = filtered.slice(0, MAX_VISIBLE_CARDS);
    }

    return filtered;
  }, [
    activityFeed,
    activeLyricIndex,
    controlBusy,
    controlsDisabled,
    eqBars,
    handleNext,
    handlePlayPause,
    handlePrevious,
    hasArtwork,
    lyrics,
    lyricsError,
    lyricsLoading,
    memoryUnit,
    networkStats,
    nowPlaying.state,
    nowPlaying.track,
    nowPlayingDescription,
    nowPlayingFooter,
    nowPlayingStyle,
    playbackDurationLabel,
    playbackPositionLabel,
    playbackProgressWidth,
    playbackSourceLabel,
    playbackStateLabel,
    skipDisabled,
    snapshot,
    sparklineData,
    sparklineGradientId,
    systemStats,
    trendPoints.length,
    trendStats,
    visibleCards,
    waveActive,
    waveBars,
  ]);

  return (
    <div className="app-shell">
      <header className="top-bar">
        <div className="header-copy">
          <h1>Activity Monitor</h1>
          <p>Your personal dashboard of music, focus, and system health.</p>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="settings-button"
            ref={settingsButtonRef}
            onClick={() => setSettingsOpen((prev) => !prev)}
            aria-haspopup="true"
            aria-expanded={settingsOpen}
            aria-label="Toggle dashboard card settings"
          >
            ⚙
          </button>
          {settingsOpen ? (
            <div
              ref={settingsPanelRef}
              className="settings-panel"
              role="dialog"
              aria-label="Dashboard card settings"
            >
              <div className="settings-panel-header">
                <span className="settings-title">Dashboard cards</span>
                <span className="settings-subtitle">Choose 2–4 cards to display</span>
              </div>
              <ul>
                {ALL_CARD_IDS.map((cardId) => {
                  const isChecked = visibleCards.includes(cardId);
                  const disable = (!isChecked && visibleCards.length >= MAX_VISIBLE_CARDS) ||
                    (isChecked && visibleCards.length <= MIN_VISIBLE_CARDS);

                  return (
                    <li key={cardId}>
                      <label className={`settings-option${disable ? " disabled" : ""}`}>
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => {
                            if (!disable) {
                              toggleCardVisibility(cardId);
                            }
                          }}
                          disabled={disable}
                        />
                        {CARD_LABELS[cardId]}
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
          <div className="timestamp-card" aria-live="polite">
            <div className="timestamp-main">
              <span className="time-digit">{timeBreakdown.hour}</span>
              <span className="time-colon">:</span>
              <span className="time-digit">{timeBreakdown.minute}</span>
              <span className="time-colon blink">:</span>
              <span className="time-second">{timeBreakdown.second}</span>
              {timeBreakdown.dayPeriod ? (
                <span className="time-period">{timeBreakdown.dayPeriod}</span>
              ) : null}
            </div>
            <span className="timestamp-sub">{formattedDate}</span>
          </div>
        </div>
      </header>

      <main className="dashboard" aria-label="Activity overview">
        {cards.map((card) => (
          <section key={card.id} className="activity-card">
            <div className="card-header">
              <span className="card-accent" style={{ background: card.accent }} aria-hidden="true" />
              <div>
                <h2>{card.title}</h2>
                {card.description && <p className="card-description">{card.description}</p>}
              </div>
            </div>
            <div className="card-body">{card.body}</div>
            {card.footer ? <footer className="card-footer">{card.footer}</footer> : null}
          </section>
        ))}
      </main>
    </div>
  );
}

export default App;
