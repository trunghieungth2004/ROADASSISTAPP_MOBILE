import {useEffect, useRef, useState} from "react";
import type {MapRef} from "@maplibre/maplibre-react-native";
import {addWatchConnectionListener, addWatchMessageListener, WatchBridge} from "watch-bridge";
import {isFlagWarning, isHazardZone, isWidthBlock, type RouteStep} from "../../api/routes";
import type {RouteProgress} from "../../services/navigation";
import {formatDist} from "./navUtils";
import type {Strings} from "../../i18n/en";
import {captureJunctionSnapshot} from "./watchSnapshot";
import {pushWatchLog} from "./watchLog";

type VoiceLike = {
  muted: boolean;
  toggleMute: () => void;
  speak: (text: string) => void;
};

type NavLike = {
  next: {kind: string; street?: string; toGo: number} | null;
  steps: RouteStep[];
  stepProg: number[];
  progress: RouteProgress | null;
  arrived: boolean;
  rerouting: boolean;
  rerouteFailed: boolean;
  speedKmh: number | null;
  headingRef: {current: {value: number; ts: number} | null};
  route: {warnings?: unknown[]; hazards?: unknown[]};
  mapRef: {current: MapRef | null};
  rerouteForConfirm: () => Promise<boolean>;
};

type Options = {
  nav: NavLike;
  voice: VoiceLike;
  t: Strings;
  onExit: () => void;
  enabled: boolean;
};

type WatchPayload = {
  v: number;
  type: "nav";
  seq: number;
  kind: string;
  street?: string;
  toGo: number;
  nextKind?: string;
  nextStreet?: string;
  nextToGo?: number;
  speedKmh?: number | null;
  headingDeg?: number | null;
  muted?: boolean;
  etaSec?: number | null;
  remainingMeters?: number;
  rerouting: boolean;
  rerouteFailed?: boolean;
  arrived: boolean;
  snapKey?: string;
  hazardId?: string;
  hazardType?: "hazard" | "width";
  hazardMeters?: number;
  steps: Array<{kind: string; street?: string; toGo: number}>;
};

type Snapshot = {
  key: string;
  data: string;
  width: number;
  height: number;
};

const DEBUG = true;
const SEND_INTERVAL_MS = 1000;
const SEND_MIN_GAP_MS = 450;
const SNAPSHOT_TRIGGER_METERS = 350;
const SNAPSHOT_RETRY_MS = 12000;
const HAZARD_RANGE_METERS = 700;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function logWatch(event: string, detail?: unknown): void {
  if (!DEBUG) return;
  let detailText = "";
  if (detail !== undefined && detail !== null) {
    if (typeof detail === "string") {
      detailText = ` ${detail}`;
    } else {
      try {
        detailText = ` ${JSON.stringify(detail)}`;
      } catch {
        detailText = ` ${String(detail)}`;
      }
    }
  }
  const line = `[WatchBridge] ${event}${detailText}`;
  pushWatchLog(line);
  console.log(line);
}

function junctionKey(idx: number, step: RouteStep | null, stepProg: number[]): string {
  if (idx < 0 || !step) return "";
  return `${idx}:${step.kind}:${Math.round(stepProg[idx] ?? 0)}`;
}

function hazardAhead(nav: NavLike, progressMeters: number): {id: string; type: "hazard" | "width"; meters: number} | null {
  const found = new Map<string, {id: string; type: "hazard" | "width"; meters: number}>();
  const add = (id: string, type: "hazard" | "width", distanceMeters: number): void => {
    const meters = distanceMeters - progressMeters;
    if (meters > 0 && !found.has(id)) found.set(id, {id, type, meters});
  };
  for (const item of nav.route.hazards ?? []) {
    if (isHazardZone(item)) add(`h:${item.flagId}`, "hazard", item.distanceMeters);
  }
  for (const item of nav.route.warnings ?? []) {
    if (isFlagWarning(item)) add(`h:${item.flagId}`, "hazard", item.distanceMeters);
    else if (isWidthBlock(item)) add(`w:${item.segmentId}`, "width", item.distanceMeters);
  }
  const ahead = [...found.values()].filter((item) => item.meters <= HAZARD_RANGE_METERS).sort((a, b) => a.meters - b.meters);
  return ahead[0] ?? null;
}

export function useWatchBridge({nav, voice, t, onExit, enabled}: Options): {connected: boolean} {
  const navRef = useRef(nav);
  const voiceRef = useRef(voice);
  const tRef = useRef(t);
  const onExitRef = useRef(onExit);
  navRef.current = nav;
  voiceRef.current = voice;
  tRef.current = t;
  onExitRef.current = onExit;

  const [connected, setConnected] = useState(false);
  const connectedRef = useRef(false);
  const bootstrapRef = useRef<(() => Promise<void>) | null>(null);
  const seqRef = useRef(0);
  const enabledRef = useRef(false);
  const lastSentRef = useRef(0);
  const mountedRef = useRef(true);
  const snapshotRef = useRef<Snapshot | null>(null);
  const snapshotInFlightRef = useRef(false);
  const snapshotFailedAtRef = useRef(0);
  const currentKeyRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    let messageSub: {remove: () => void} | null = null;
    let connectionSub: {remove: () => void} | null = null;

    void WatchBridge.getNodeId()
      .then((id) => {
        if (!mountedRef.current) return;
        const next = !!id;
        connectedRef.current = next;
        setConnected(next);
      })
      .catch(() => undefined);

    const sendSnapshot = (key: string): boolean => {
      const cached = snapshotRef.current;
      if (!cached || cached.key !== key) {
        logWatch("snap-miss", {key});
        return false;
      }
      logWatch("snap-resend", {key, bytes: cached.data.length});
      void WatchBridge.send({
        v: 1,
        type: "snap",
        key,
        data: cached.data,
        width: cached.width,
        height: cached.height,
      }).catch((error) => logWatch("snap-send-failed", String(error)));
      return true;
    };

    const captureJunction = (idx: number, key: string, toGo: number, force: boolean): void => {
      if (!key || snapshotInFlightRef.current) return;
      if (!force && toGo > SNAPSHOT_TRIGGER_METERS) return;
      const cached = snapshotRef.current;
      if (cached?.key === key) {
        sendSnapshot(key);
        return;
      }
      if (Date.now() - snapshotFailedAtRef.current < SNAPSHOT_RETRY_MS) return;
      const current = navRef.current;
      const step = current.steps[idx];
      if (!step) return;

      logWatch("snap-capture-start", {key, toGo: Math.round(toGo), force});
      snapshotInFlightRef.current = true;
      void captureJunctionSnapshot(current.mapRef, step.at)
        .then((snapshot) => {
          if (!mountedRef.current || !snapshot) {
            if (!snapshot) {
              snapshotFailedAtRef.current = Date.now();
              logWatch("snap-capture-failed", {key});
            }
            return;
          }
          logWatch("snap-capture-ok", {key, bytes: snapshot.data.length, width: snapshot.width, height: snapshot.height});
          snapshotRef.current = {key, ...snapshot};
          void WatchBridge.send({
            v: 1,
            type: "snap",
            key,
            data: snapshot.data,
            width: snapshot.width,
            height: snapshot.height,
          }).catch((error) => logWatch("snap-send-failed", String(error)));
        })
        .finally(() => {
          snapshotInFlightRef.current = false;
        });
    };

    const sendNow = (): void => {
      if (!mountedRef.current || !enabledRef.current || !connectedRef.current) return;
      const now = Date.now();
      if (now - lastSentRef.current < SEND_MIN_GAP_MS) return;
      lastSentRef.current = now;
      const current = navRef.current;
      const progress = current.progress;
      const progressMeters = progress?.progressMeters ?? 0;
      const idx = current.steps.findIndex((_, i) => current.stepProg[i] > progressMeters + 5);
      const step = idx >= 0 ? current.steps[idx] : null;
      const nextStep = idx >= 0 ? current.steps[idx + 1] : null;
      const toGo = step ? Math.max(0, current.stepProg[idx] - progressMeters) : (current.next?.toGo ?? 0);
      const nextToGo = nextStep ? Math.max(0, current.stepProg[idx + 1] - progressMeters) : undefined;
      const remaining = progress?.remainingMeters;
      const speed = current.speedKmh;
      const heading = current.headingRef.current;
      const headingDeg = heading && now - heading.ts < 15000 && Number.isFinite(heading.value)
        ? Math.round(((heading.value % 360) + 360) % 360)
        : null;
      const etaSec = remaining !== undefined && speed !== null && speed > 1 ? remaining / (speed / 3.6) : undefined;
      const steps = current.steps.slice(Math.max(0, idx), Math.max(0, idx) + 4).map((s, i) => ({
        kind: s.kind,
        street: s.street,
        toGo: Math.max(0, current.stepProg[Math.max(0, idx) + i] - progressMeters)
      }));
      const snapKey = junctionKey(idx, step, current.stepProg);
      currentKeyRef.current = snapKey;
      const hazard = hazardAhead(current, progressMeters);
      const payload: WatchPayload = {
        v: 1,
        type: "nav",
        seq: ++seqRef.current,
        kind: step?.kind ?? current.next?.kind ?? "straight",
        street: step?.street ?? current.next?.street,
        toGo,
        nextKind: nextStep?.kind,
        nextStreet: nextStep?.street,
        nextToGo,
        speedKmh: speed,
        headingDeg,
        muted: voiceRef.current.muted,
        etaSec,
        remainingMeters: remaining,
        rerouting: current.rerouting,
        rerouteFailed: current.rerouteFailed,
        arrived: current.arrived,
        snapKey: snapKey || undefined,
        hazardId: hazard?.id,
        hazardType: hazard?.type,
        hazardMeters: hazard ? Math.round(hazard.meters) : undefined,
        steps
      };
      void WatchBridge.send(payload).catch((error) => logWatch("nav-send-failed", String(error)));
      if (snapKey) captureJunction(idx, snapKey, toGo, false);
    };

    const bootstrap = async (): Promise<void> => {
      try {
        logWatch("permission-request");
        const granted = await WatchBridge.requestPermission();
        if (!mountedRef.current || !enabledRef.current) return;
        logWatch("permission-result", {granted});
        if (!granted) return;
        connectedRef.current = true;
        setConnected(true);
        try {
          const installed = await WatchBridge.isWatchAppInstalled();
          if (!mountedRef.current || !enabledRef.current) return;
          logWatch("watch-app-installed", {installed});
          if (installed) await WatchBridge.launchWatchApp("pages/index");
        } catch (error) {
          // The watch app may not be installed yet; messages still work once it is.
          logWatch("watch-app-check-failed", String(error));
        }
        sendNow();
      } catch (error) {
        logWatch("bootstrap-failed", String(error));
      }
    };

    const handleCommand = (data: string): void => {
      let action = "";
      let key = "";
      try {
        const parsed: unknown = JSON.parse(data);
        if (isRecord(parsed) && parsed.type === "log") {
          const event = typeof parsed.event === "string" ? parsed.event : "log";
          logWatch(`watch:${event}`, parsed.detail);
          return;
        }
        if (isRecord(parsed) && parsed.type === "cmd" && typeof parsed.action === "string") action = parsed.action;
        if (isRecord(parsed) && typeof parsed.key === "string") key = parsed.key;
      } catch (error) {
        logWatch("message-parse-failed", String(error));
        return;
      }
      if (!action) return;
      logWatch("command", {action, key});
      const current = navRef.current;
      const currentVoice = voiceRef.current;
      const strings = tRef.current;
      if (action === "repeat") {
        const next = current.next;
        if (!next) return;
        const label = (strings.nav.turns as Record<string, string>)[next.kind] ?? strings.nav.turns.other;
        const distance = formatDist(next.toGo, strings.route.km, strings.nav.m);
        currentVoice.speak(`${label}${next.street ? `, ${next.street}` : ""}, ${strings.nav.inDistance.replace("{d}", distance)}`);
      } else if (action === "mute") {
        if (!currentVoice.muted) currentVoice.toggleMute();
      } else if (action === "unmute") {
        if (currentVoice.muted) currentVoice.toggleMute();
      } else if (action === "end") {
        onExitRef.current();
      } else if (action === "reroute") {
        void current.rerouteForConfirm();
      } else if (action === "snap") {
        if (!key) return;
        if (sendSnapshot(key)) return;
        if (key !== currentKeyRef.current) return;
        const progressMeters = current.progress?.progressMeters ?? 0;
        const idx = current.steps.findIndex((_, i) => current.stepProg[i] > progressMeters + 5);
        if (idx >= 0) captureJunction(idx, key, 0, true);
      }
    };

    messageSub = addWatchMessageListener((event) => {
      if (typeof event?.data === "string") {
        logWatch("message", {bytes: event.data.length});
        handleCommand(event.data);
      }
    });
    connectionSub = addWatchConnectionListener((event) => {
      const next = !!event?.connected;
      connectedRef.current = next;
      setConnected(next);
      logWatch("connection", event);
      if (next && enabledRef.current) sendNow();
    });

    bootstrapRef.current = bootstrap;
    const interval = setInterval(sendNow, SEND_INTERVAL_MS);
    return () => {
      mountedRef.current = false;
      logWatch("cleanup");
      clearInterval(interval);
      messageSub?.remove();
      connectionSub?.remove();
      void WatchBridge.send({v: 1, type: "end"})
        .catch(() => undefined)
        .finally(() => WatchBridge.disconnect().catch(() => undefined));
    };
  }, []);

  useEffect(() => {
    enabledRef.current = enabled;
    if (!enabled) {
      void WatchBridge.send({v: 1, type: "end"}).catch(() => undefined);
      return;
    }
    void bootstrapRef.current?.();
  }, [enabled]);

  return {connected};
}
