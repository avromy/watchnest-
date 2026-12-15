"use client";
import { useContext } from "react";
import { SharedViewing, Stopped } from "./ViewingBoundary";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  api,
  Profile,
  Video,
  serializeBookmark,
  waitForBookmarks,
} from "./model";
import {
  classifyYouTubePlayerError,
  youtubeEmbedUrl,
} from "@/lib/youtube-player";
import {
  leaveImmersivePlayback,
  requestImmersivePlayback,
} from "@/lib/immersive-playback";
type Player = {
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  playVideo: () => void;
  pauseVideo: () => void;
  setVolume: (volume: number) => void;
  getIframe: () => HTMLIFrameElement;
  getVideoData: () => { video_id?: string };
  getVideoUrl: () => string;
  destroy: () => void;
};
type PlayerEvent = { target: Player; data: number };
type YouTube = {
  Player: new (
    element: HTMLElement,
    options: {
      videoId?: string;
      host?: string;
      playerVars?: Record<string, string | number>;
      events: {
        onReady: (event: { target: Player }) => void;
        onStateChange: (event: PlayerEvent) => void;
        onError: (event: { data: number }) => void;
        onAutoplayBlocked: () => void;
      };
    },
  ) => Player;
};
declare global {
  interface Window {
    YT?: YouTube;
    onYouTubeIframeAPIReady?: () => void;
  }
}
let apiPromise: Promise<YouTube> | undefined;
function loadPlayer(): Promise<YouTube> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!apiPromise)
    apiPromise = new Promise((resolve, reject) => {
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        previous?.();
        if (window.YT) resolve(window.YT);
      };
      let script = document.querySelector<HTMLScriptElement>(
        "script[data-watchnest-youtube]",
      );
      if (!script) {
        script = document.createElement("script");
        script.src = "https://www.youtube.com/iframe_api";
        script.dataset.watchnestYoutube = "true";
        script.onerror = () => {
          apiPromise = undefined;
          script?.remove();
          reject(new Error("youtube-api-script-error"));
        };
        document.head.appendChild(script);
      }
      setTimeout(() => {
        if (!window.YT?.Player) {
          apiPromise = undefined;
          script?.remove();
          reject(new Error("youtube-api-timeout"));
        }
      }, 15000);
    });
  return apiPromise;
}
type Playback = {
  profile: Profile;
  video: Video;
  next: Video | null;
  safe_playback_enabled: boolean;
  session_access?: {
    enabled: boolean;
    allowed: boolean;
    expiresAt: string | null;
    remainingSeconds: number | null;
    pausedSeconds: number | null;
    revision: number;
    state: "unlimited" | "active" | "paused" | "expired" | "ready" | "blocked";
    serverNow: string;
  };
};
type PlaybackAccess = NonNullable<Playback["session_access"]> & {
  localReceivedAt?: number;
  safetyMs?: number;
};

const SAFE_PLAYER_SANDBOX =
  "allow-scripts allow-same-origin allow-presentation";

function currentPlayerVideoId(player: Player) {
  try {
    const officialUrl = player.getVideoUrl();
    if (officialUrl)
      return new URL(officialUrl).searchParams.get("v") || undefined;
  } catch {}
  try {
    return player.getVideoData()?.video_id || undefined;
  } catch {}
  return undefined;
}
export default function ChildPlayer({ videoId }: { videoId: string }) {
  const [data, setData] = useState<Playback | null>(null);
  const [error, setError] = useState("");
  const [errorKind, setErrorKind] = useState<
    | "authorization"
    | "unavailable"
    | "embedding"
    | "initialization"
    | "provider"
    | "network"
    | "unknown"
  >("unknown");
  const [started, setStarted] = useState(false);
  const sharedViewing = useContext(SharedViewing);
  const [timeUp, setTimeUp] = useState(false);
  const [timeBlockKind, setTimeBlockKind] = useState<"paused" | "expired">(
    "expired",
  );
  const [sessionAccessState, setSessionAccessState] =
    useState<PlaybackAccess | null>(null);
  const [ended, setEnded] = useState(false);
  const [ready, setReady] = useState(false);
  const [playerNotice, setPlayerNotice] = useState("");
  const [replay, setReplay] = useState(0);
  const [helpSent, setHelpSent] = useState(false);
  const [helpBusy, setHelpBusy] = useState(false);
  const [helpError, setHelpError] = useState("");
  const [volume, setVolume] = useState(60);
  const volumeRef = useRef(60);
  useEffect(() => () => leaveImmersivePlayback(), []);
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem("watchnest-player-volume");
      if (stored === null || stored.trim() === "") return;
      const saved = Number(stored);
      if (Number.isFinite(saved) && saved >= 0 && saved <= 100) {
        volumeRef.current = saved;
        setVolume(saved);
      }
    } catch {
      // Volume persistence is optional; storage policy must not break playback.
    }
  }, []);
  async function askForHelp() {
    if (!data || helpSent || helpBusy) return;
    setHelpBusy(true);
    setHelpError("");
    try {
      await api("/api/child/requests", {
        kind: "video",
        message: `Playback problem: ${data.video.title}`.slice(0, 200),
      });
      setHelpSent(true);
    } catch (err) {
      setHelpError((err as Error).message);
    } finally {
      setHelpBusy(false);
    }
  }
  const mount = useRef<HTMLDivElement>(null);
  const player = useRef<Player | null>(null);
  const active = useRef(true);
  const remoteBlock = useRef<"time" | "network" | null>(null);
  function stopForTimeUp(kind: "paused" | "expired" = "expired") {
    remoteBlock.current = "time";
    active.current = false;
    try {
      player.current?.pauseVideo();
    } catch {}
    try {
      player.current?.destroy();
    } catch {}
    player.current = null;
    mount.current?.replaceChildren();
    const doc = document as Document & {
      webkitExitFullscreen?: () => void;
    };
    if (document.fullscreenElement)
      void document.exitFullscreen().catch(() => {});
    else {
      try {
        doc.webkitExitFullscreen?.();
      } catch {
        /* Already exited */
      }
    }
    setTimeUp(true);
    setTimeBlockKind(kind);
    setError("");
    setReady(false);
  }
  useEffect(() => {
    let cancelled = false;
    setData(null);
    setError("");
    setErrorKind("unknown");
    setEnded(false);
    setReady(false);
    setStarted(false);
    setTimeUp(false);
    setTimeBlockKind("expired");
    remoteBlock.current = null;
    setSessionAccessState(null);
    setPlayerNotice("");
    setHelpSent(false);
    setHelpError("");
    const requestStarted = Date.now();
    waitForBookmarks()
      .then(() =>
        api<Playback>(
          `/api/child/player?videoId=${encodeURIComponent(videoId)}`,
        ),
      )
      .then((d) => {
        if (!cancelled) {
          setData(d);
          setSessionAccessState(
            d.session_access
              ? {
                  ...d.session_access,
                  localReceivedAt: Date.now(),
                  safetyMs: Date.now() - requestStarted,
                }
              : null,
          );
          if (d.session_access && !d.session_access.allowed) {
            setTimeBlockKind(
              d.session_access.state === "paused" ? "paused" : "expired",
            );
            setTimeUp(true);
          }
        }
      })
      .catch((e) => {
        if (!cancelled) {
          const message = e instanceof Error ? e.message : "";
          if (/time.+up|more time/i.test(message)) {
            setTimeUp(true);
            return;
          }
          setError(message || "WatchNest could not open this video.");
          setErrorKind(
            /not in your library|no longer assigned/i.test(message)
              ? "authorization"
              : /sign in|session/i.test(message)
                ? "authorization"
                : /unavailable|removed|private/i.test(message)
                  ? "unavailable"
                  : /reach|network|connection/i.test(message)
                    ? "network"
                    : "unknown",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [videoId, replay]);
  useEffect(() => {
    const access = sessionAccessState;
    if (!access || !access.enabled || !access.expiresAt) return;
    const serverNow = Date.parse(access.serverNow);
    const expiresAt = Date.parse(access.expiresAt);
    const delay = expiresAt - serverNow - Math.max(0, access.safetyMs || 0);
    if (!Number.isFinite(delay) || delay <= 0) {
      stopForTimeUp();
      return;
    }
    const timer = window.setTimeout(stopForTimeUp, delay);
    return () => window.clearTimeout(timer);
  }, [sessionAccessState]);
  useEffect(() => {
    if (!data || timeUp || !mount.current) return;
    let disposed = false;
    let completed = false;
    let stopped = false;
    let startupPhase = "api-script";
    const isLive = () => !disposed && !stopped && !remoteBlock.current;
    let identityTimer: number | undefined;
    let identityWatch: number | undefined;
    active.current = true;
    const approvedVideoId = data.video.youtube_video_id;
    const historyAllowed = data.video.made_for_kids === false;
    function stopUnauthorized(target?: Player) {
      if (disposed || stopped) return;
      stopped = true;
      window.clearTimeout(startupTimer);
      window.clearTimeout(identityTimer);
      identityTimer = undefined;
      window.clearInterval(identityWatch);
      identityWatch = undefined;
      console.warn("[watchnest-player] blocked unexpected player identity", {
        videoId: data?.video.id,
      });
      try {
        target?.pauseVideo();
        target?.destroy();
      } catch {}
      // The iframe's own browsing context can navigate before the IFrame API
      // reports ready. Remove it directly so containment never depends on a
      // provider callback arriving first.
      mount.current?.replaceChildren();
      if (host.isConnected) host.remove();
      player.current = null;
      active.current = false;
      setErrorKind("authorization");
      setError("Only videos your parent added can play here.");
    }
    function verifyIdentity(target: Player, enforceUnknown = false) {
      if (!isLive()) return;
      const currentVideoId = currentPlayerVideoId(target);
      if (currentVideoId === approvedVideoId) {
        window.clearTimeout(identityTimer);
        identityTimer = undefined;
        return;
      }
      if (currentVideoId) {
        stopUnauthorized(target);
        return;
      }
      // WebKit can briefly expose no identity while the iframe is buffering.
      // Give that initialization state one bounded grace period; an identity
      // that remains unreadable still fails closed.
      if (enforceUnknown && identityTimer === undefined) {
        identityTimer = window.setTimeout(() => {
          identityTimer = undefined;
          if (isLive()) {
            const settledVideoId = currentPlayerVideoId(target);
            if (settledVideoId !== approvedVideoId) {
              stopUnauthorized(target);
            }
          }
        }, 2500);
      }
    }
    function save() {
      const p = player.current;
      if (!p || !historyAllowed) return;
      const current = p.getCurrentTime();
      const rawEnded = completed;
      // Capture before destroying the iframe; serialize to prevent a delayed
      // position response/write from resurrecting an ended bookmark.
      void serializeBookmark(async () => {
        try {
          await api(
            "/api/child/progress",
            {
              videoId,
              currentTimeSeconds:
                Number.isFinite(current) && current >= 0 ? current : 0,
              watchedSeconds: 0,
              completed: rawEnded,
            },
            { keepalive: true },
          );
        } catch (e) {
          if (!disposed) {
            player.current?.pauseVideo();
            active.current = false;
            setError((e as Error).message);
          }
        }
      });
    }
    const host = document.createElement("iframe");
    const startSeconds =
      historyAllowed && !data.video.progress?.completed_at
        ? Math.floor(data.video.progress?.current_time_seconds || 0)
        : 0;
    host.src = youtubeEmbedUrl(
      data.video.youtube_video_id,
      window.location.origin,
      {
        autoplay: false,
        enableJsApi: true,
        startSeconds,
      },
    );
    host.title = data.video.title;
    host.allow =
      "accelerometer; autoplay; encrypted-media; gyroscope; fullscreen";
    host.allowFullscreen = true;
    host.referrerPolicy = "strict-origin-when-cross-origin";
    host.setAttribute("sandbox", SAFE_PLAYER_SANDBOX);
    // A frame load is a navigation signal, not the provider readiness signal.
    // Slow subresources may delay load after the official API can already attach.
    // Keep containment armed before insertion, without waiting on those resources.
    let documentLoaded = false;
    const guardedFrame = host;
    const guardedLoad = () => {
      if (!isLive()) return;
      try {
        if (host.contentWindow?.location.href === "about:blank") return;
      } catch {
        // The expected provider document is cross-origin. The DOM src is not
        // proof of its current URL; never permit another load based on src.
      }
      if (documentLoaded) stopUnauthorized(player.current || undefined);
      else documentLoaded = true;
    };
    guardedFrame.addEventListener("load", guardedLoad);
    mount.current.replaceChildren(host);
    function failStartup(reason: string) {
      if (!isLive()) return;
      stopped = true;
      window.clearTimeout(startupTimer);
      console.warn("[watchnest-player] monitored startup failed", {
        phase: startupPhase,
        reason,
        videoId: data?.video.id,
      });
      try {
        player.current?.destroy();
      } catch {}
      player.current = null;
      mount.current?.replaceChildren();
      host.remove();
      setErrorKind("initialization");
      setError("The video player could not start safely. Please try again.");
      setReady(false);
      active.current = false;
    }
    const startupTimer = window.setTimeout(
      () => failStartup("youtube-ready-timeout"),
      20000,
    );
    loadPlayer()
      .then((YT) => {
        if (!isLive()) return;
        if (!host.isConnected) {
          failStartup("detached-frame");
          return;
        }
        startupPhase = "player-construction";
        const constructed = new YT.Player(host, {
          events: {
            onReady: (event) => {
              if (!isLive()) return;
              try {
                const frame = event.target.getIframe();
                if (
                  frame !== host ||
                  new URL(frame.src).origin !==
                    "https://www.youtube-nocookie.com" ||
                  new URL(frame.src).pathname !== `/embed/${approvedVideoId}`
                ) {
                  stopUnauthorized(event.target);
                  return;
                }
                frame.setAttribute("sandbox", SAFE_PLAYER_SANDBOX);
                event.target.setVolume(volumeRef.current);
                verifyIdentity(event.target, false);
                if (!isLive()) return;
                // The navigation guard was armed before insertion.
                // Do not depend exclusively on provider state-event timing.
                // Poll the official current-video URL for silent related-video
                // replacement; unreadable identity fails closed only while
                // media is actually playing or paused.
                identityWatch = window.setInterval(() => {
                  if (!isLive() || !player.current) return;
                  let state = -1;
                  try {
                    state = player.current.getPlayerState();
                  } catch {}
                  verifyIdentity(player.current, state === 1 || state === 2);
                }, 250);
                window.clearTimeout(startupTimer);
                startupPhase = "ready";
                setReady(true);
              } catch (e) {
                failStartup(e instanceof Error ? e.message : "readiness-error");
              }
            },
            onStateChange: (e) => {
              if (!isLive()) return;
              // Reject every explicit identity mismatch, including related
              // videos entering UNSTARTED/CUED. Only enforce an unreadable
              // identity timeout after Playing/Paused; slow WebKit buffering
              // does not have a documented identity-readiness deadline.
              verifyIdentity(e.target, e.data === 1 || e.data === 2);
              if (!isLive()) return;
              if (e.data === 1) {
                setStarted(true);
                setEnded(false);
              }
              if (e.data === 2) void save();
              if (e.data === 0) {
                window.clearTimeout(identityTimer);
                identityTimer = undefined;
                stopped = true;
                completed = true;
                setEnded(true);
                void save();
                active.current = false;
                try {
                  e.target.destroy();
                } catch {}
                player.current = null;
              }
            },
            onError: (event) => {
              if (isLive()) {
                stopped = true;
                window.clearTimeout(startupTimer);
                try {
                  player.current?.destroy();
                } catch {}
                player.current = null;
                host.remove();
                const failure = classifyYouTubePlayerError(event.data);
                console.warn("[watchnest-player] YouTube playback failed", {
                  kind: failure.kind,
                  code: failure.code,
                  videoId: data.video.id,
                });
                setErrorKind(
                  failure.kind === "video-unavailable"
                    ? "unavailable"
                    : failure.kind === "embedding-disabled"
                      ? "embedding"
                      : failure.kind === "client-identity"
                        ? "initialization"
                        : failure.kind === "player-service"
                          ? "provider"
                          : "unknown",
                );
                setError(failure.childMessage);
                active.current = false;
              }
            },
            onAutoplayBlocked: () => {
              if (isLive()) setPlayerNotice("Tap Play in the video to begin.");
            },
          },
        });
        if (!isLive()) {
          constructed.destroy();
          return;
        }
        player.current = constructed;
        if (constructed.getIframe() !== host || !host.isConnected) {
          failStartup("unexpected-frame-replacement");
          return;
        }
        if (startupPhase !== "ready") startupPhase = "provider-ready";
      })
      .catch((e) => failStartup(e instanceof Error ? e.message : "unknown"));
    const bookmark = historyAllowed
      ? setInterval(() => void save(), 15000)
      : undefined;
    function visibility() {
      if (document.hidden) {
        player.current?.pauseVideo();
        void save();
      }
    }
    function pagehide() {
      void save();
    }
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", pagehide);
    return () => {
      void save();
      disposed = true;
      stopped = true;
      window.clearTimeout(startupTimer);
      host.remove();
      active.current = false;
      window.clearTimeout(identityTimer);
      window.clearInterval(identityWatch);
      if (guardedFrame && guardedLoad)
        guardedFrame.removeEventListener("load", guardedLoad);
      clearInterval(bookmark);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", pagehide);
      player.current?.destroy();
      player.current = null;
    };
  }, [data, videoId, timeUp]);
  useEffect(() => {
    if (!data) return;
    let disposed = false;
    let timer: number | undefined;
    let inFlight = false;
    let latestRevision = data.session_access?.revision || 0;
    const revalidate = async () => {
      if (inFlight || disposed) return;
      inFlight = true;
      const requestStarted = Date.now();
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetch("/api/child/session-access", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            revision: latestRevision,
            playback_active: Boolean(player.current && active.current),
          }),
          cache: "no-store",
          signal: controller.signal,
        });
        const latest = await response.json();
        if (!response.ok)
          throw new Error(
            latest.error || "WatchNest could not confirm session time.",
          );
        const access = latest.session_access as PlaybackAccess;
        if (disposed || !access) return;
        if (access.revision < latestRevision) return;
        latestRevision = access.revision;
        if (!access.allowed) {
          stopForTimeUp(access.state === "paused" ? "paused" : "expired");
          return;
        }
        if (remoteBlock.current) {
          remoteBlock.current = null;
          setError("");
          setTimeUp(false);
          setReplay((value) => value + 1);
          return;
        }
        // Parent changes are server-authoritative. Replacing only the access
        // snapshot reschedules the local deadline without recreating the
        // cross-origin player or losing its native iPad play gesture.
        setSessionAccessState({
          ...access,
          localReceivedAt: Date.now(),
          safetyMs: Date.now() - requestStarted,
        });
      } catch {
        if (!disposed) {
          remoteBlock.current = "network";
          active.current = false;
          player.current?.pauseVideo();
          player.current?.destroy();
          player.current = null;
          setErrorKind("network");
          setError(
            "WatchNest could not confirm session time. Ask Parent for help.",
          );
        }
      } finally {
        inFlight = false;
        window.clearTimeout(timeout);
        if (!disposed) timer = window.setTimeout(revalidate, 2000);
      }
    };
    timer = window.setTimeout(revalidate, 500);
    const resume = () => {
      if (!document.hidden) void revalidate();
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("online", resume);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
    };
  }, [data, videoId]);
  if (sharedViewing && timeUp) return <Stopped />;
  return (
    <main id="main-content" tabIndex={-1} className="child-player-shell">
      <header className="child-player-topbar">
        <Link className="brand" href="/watch/home">
          WatchNest
        </Link>
        <div className="child-player-topbar-actions">
          <Link className="button button-secondary" href="/watch/home">
            ← Back to Library
          </Link>
        </div>
      </header>
      {timeUp ? (
        <section
          className="panel time-up-card"
          aria-labelledby="time-up-heading"
        >
          <p className="eyebrow">WatchNest session</p>
          <h1 id="time-up-heading" tabIndex={-1}>
            {timeBlockKind === "paused"
              ? "Parent paused WatchNest"
              : "Time’s up for now"}
          </h1>
          <p>
            {timeBlockKind === "paused"
              ? "Video has stopped. Parent can resume when it’s time."
              : "Video has stopped. Check your library for available time, or ask Parent."}
          </p>
          <Link className="button" href="/watch/home">
            Back to Library
          </Link>
          <Link className="button button-quiet" href="/watch">
            Choose profile
          </Link>
        </section>
      ) : error ? (
        <section className="panel" style={{ marginTop: 32 }}>
          <p className="eyebrow">Let’s pick something else</p>
          <h1>
            {error.includes("not available for this profile right now")
              ? "WatchNest is closed right now"
              : errorKind === "authorization"
                ? "That video isn’t in your library"
                : errorKind === "unavailable"
                  ? "This video is unavailable"
                  : errorKind === "embedding"
                    ? "This video can’t play here"
                    : errorKind === "network"
                      ? "WatchNest can’t reach the video"
                      : "The video player didn’t start"}
          </h1>
          <p role="alert" className="error">
            {error}
          </p>
          {(errorKind === "network" ||
            errorKind === "initialization" ||
            errorKind === "unknown") && (
            <button
              className="button button-secondary"
              style={{ marginRight: 12 }}
              onClick={() => setReplay((value) => value + 1)}
            >
              Try again
            </button>
          )}
          <Link className="button" href="/watch/home">
            Back to Library
          </Link>
          {errorKind === "authorization" && data && (
            <button
              className="button button-secondary"
              style={{ marginLeft: 12 }}
              onClick={() => setReplay((value) => value + 1)}
            >
              Watch approved video again
            </button>
          )}
          {data && (
            <div style={{ marginTop: 16 }}>
              {helpSent ? (
                <p role="status">
                  Your parent can see your request for help in their Inbox.
                </p>
              ) : (
                <button
                  className="button button-secondary"
                  onClick={askForHelp}
                  disabled={helpBusy}
                >
                  {helpBusy ? "Sending…" : "Ask Parent for help"}
                </button>
              )}
              {helpError && (
                <p role="alert" className="error" style={{ marginTop: 12 }}>
                  {helpError}
                </p>
              )}
            </div>
          )}
        </section>
      ) : !data ? (
        <p role="status" className="panel">
          Opening your video…
        </p>
      ) : (
        <>
          <div className="child-player-heading">
            <p className="eyebrow">
              From {data.profile.display_name}’s library
            </p>
            <h1 style={{ fontSize: "clamp(24px,4vw,36px)" }}>
              {data.video.title}
            </h1>
            <p className="muted">{data.video.channel_title}</p>
          </div>
          {ended ? (
            <section className="panel" aria-live="polite">
              <p className="eyebrow">All finished</p>
              <h2>{data.video.title} has ended</h2>
              <p className="muted">
                Pick another video from your library, or enjoy this one again.
              </p>
              <button
                className="button button-secondary"
                onClick={() => setReplay((value) => value + 1)}
              >
                Watch again
              </button>
            </section>
          ) : (
            <div
              ref={mount}
              className="watchnest-player"
              style={{
                aspectRatio: "16/9",
                background: "#15251F",
                borderRadius: 16,
                overflow: "hidden",
              }}
            />
          )}
          <style>{`.watchnest-player{width:100%;aspect-ratio:16/9;background:#06120f;border:0;border-radius:18px;overflow:hidden;display:block;box-shadow:0 24px 80px #0008}.watchnest-player iframe{width:100%;height:100%;display:block;border:0}`}</style>
          {!ended && !ready && (
            <p role="status" className="muted">
              Loading the video player…
            </p>
          )}
          {playerNotice && <p className="notice">{playerNotice}</p>}
          {data.video.made_for_kids === false && (
            <label className="player-volume">
              Volume
              <input
                type="range"
                min="0"
                max="100"
                value={volume}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  volumeRef.current = next;
                  setVolume(next);
                  try {
                    player.current?.setVolume(next);
                  } catch {
                    setPlayerNotice(
                      "Could not change the volume. Try the video’s volume controls.",
                    );
                  }
                  try {
                    window.localStorage.setItem(
                      "watchnest-player-volume",
                      String(next),
                    );
                  } catch {
                    // Keep the selected volume in memory when storage is unavailable.
                  }
                }}
              />
            </label>
          )}
          <p className="safe-playback-note" role="status">
            Safe Playback is always on in Child Mode.
          </p>
          {(started || ended) && (
            <section
              className={`panel child-player-next ${ended ? "is-visible" : ""}`}
              style={{ marginTop: 24 }}
            >
              {data.next ? (
                <>
                  <p className="eyebrow">
                    {ended ? "Ready for another?" : "Next in your library"}
                  </p>
                  <h2>{data.next.title}</h2>
                  <p className="muted">{data.next.channel_title}</p>
                  <Link
                    className="button"
                    href={`/watch/player/${encodeURIComponent(data.next.id)}`}
                    onClick={requestImmersivePlayback}
                  >
                    Watch next →
                  </Link>
                </>
              ) : (
                <>
                  <h2>Want to pick something else?</h2>
                  <Link className="button button-secondary" href="/watch/home">
                    Explore Library
                  </Link>
                </>
              )}
            </section>
          )}
        </>
      )}
    </main>
  );
}
