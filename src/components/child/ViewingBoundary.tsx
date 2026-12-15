"use client";
import { createContext, useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";

export const SharedViewing = createContext(false);
export function Stopped() {
  return (
    <main id="main-content" className="viewing-ended">
      <h1>Time’s up for now</h1>
    </main>
  );
}

// One guard across the whole child route tree, including the picker. Remove the
// subtree on denial so iframe audio, history links and hidden controls go away.
export default function ViewingBoundary({ children }: { children: ReactNode }) {
  const path = usePathname();
  const [screen, setScreen] = useState("checking");
  useEffect(() => {
    let disposed = false,
      epoch = 0,
      poll: number,
      expiry: number,
      controller: AbortController | undefined;
    let blocked = false;
    let profile: string | undefined;

    function stop() {
      blocked = true;
      setScreen("stopped");
      if (document.fullscreenElement)
        void document.exitFullscreen().catch(() => {});
    }
    async function verify() {
      window.clearTimeout(poll);
      controller?.abort();
      const turn = ++epoch;
      const request = new AbortController();
      controller = request;
      const timeout = window.setTimeout(() => request.abort(), 4000);
      const start = performance.now();
      try {
        const response = await fetch("/api/viewing-window", {
          cache: "no-store",
          signal: request.signal,
        });
        if (disposed || epoch !== turn) return;
        if (response.status === 401) {
          window.location.replace("/login");
          return;
        }
        if (!response.ok) throw Error();
        const result = await response.json();
        if (disposed || epoch !== turn) return;
        // Reject stale child tabs after a sibling handoff. Never reuse the old library.
        if (profile && result.profileId !== profile && path !== "/watch") {
          setScreen("checking");
          window.location.replace("/watch/home");
          return;
        }
        profile = result.profileId;
        const now = Date.parse(result.serverNow);
        const left =
          result.expiresAt === null
            ? Infinity
            : Date.parse(result.expiresAt) - now - (performance.now() - start);
        const denied =
          !Number.isFinite(now) || !(left > 0) || result.allowed !== true;
        if (denied) stop();
        if (result.receipts?.length) {
          window.requestAnimationFrame(() => {
            if (disposed || turn !== epoch || document.hidden) return;
            if (
              denied &&
              (!document.querySelector(".viewing-ended h1") ||
                document.querySelector("iframe,video,audio"))
            )
              return;
            void fetch("/api/viewing-receipt", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ receipts: result.receipts }),
              signal: request.signal,
            }).catch(() => {});
          });
        }
        if (denied) return;
        if (blocked && path.includes("/player")) {
          window.location.replace("/watch/home");
          return;
        }
        blocked = false;
        window.clearTimeout(expiry);
        if (Number.isFinite(left))
          expiry = window.setTimeout(stop, Math.min(left, 2147483647));
        setScreen(path);
      } catch {
        if (!disposed && epoch === turn && !blocked) setScreen("unavailable");
      } finally {
        window.clearTimeout(timeout);
        if (!disposed && epoch === turn) poll = window.setTimeout(verify, 2500);
      }
    }
    function suspend() {
      epoch++;
      controller?.abort();
      window.clearTimeout(poll);
      if (!blocked) setScreen("checking");
    }
    function resume() {
      if (!document.hidden) void verify();
    }
    function visibility() {
      if (document.hidden) suspend();
      else resume();
    }
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", resume);
    window.addEventListener("online", resume);
    window.addEventListener("offline", suspend);
    void verify();
    return () => {
      disposed = true;
      controller?.abort();
      window.clearTimeout(expiry);
      window.clearTimeout(poll);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("online", resume);
      window.removeEventListener("offline", suspend);
    };
  }, [path]);
  if (screen === "stopped") return <Stopped />;
  if (screen !== path)
    return (
      <main id="main-content" className="viewing-ended" role="status">
        {screen === "unavailable"
          ? "Waiting for a connection…"
          : "Checking viewing time…"}
      </main>
    );
  return <SharedViewing.Provider value>{children}</SharedViewing.Provider>;
}
