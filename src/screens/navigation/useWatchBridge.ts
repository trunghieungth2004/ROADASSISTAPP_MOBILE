import {useEffect, useRef} from "react";
import type {MapRef} from "@maplibre/maplibre-react-native";
import {addWatchConnectionListener, addWatchMessageListener, WatchBridge} from "watch-bridge";
import {isFlagWarning, isHazardZone, isWidthBlock, type RouteStep} from "../../api/routes";
import type {RouteProgress} from "../../services/navigation";
import {formatDist} from "./navUtils";
import type {Strings} from "../../i18n/en";
import {captureJunctionSnapshot} from "./watchSnapshot";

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
  speedKmh: number | null;
  route: {warnings?: unknown[]; hazards?: unknown[]};
  mapRef: {current: MapRef | null};
  rerouteForConfirm: () => Promise<boolean>;
};

type Options = {
  nav: NavLike;
  voice: VoiceLike;
  t: Strings;
  onExit: () => void;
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
  etaSec?: number | null;
  remainingMeters?: number;
  rerouting: boolean;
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

const SEND_INTERVAL_MS = 1000;
const SEND_MIN_GAP_MS = 450;
const SNAPSHOT_TRIGGER_METERS = 350;
const SNAPSHOT_RETRY_MS = 12000;
const HAZARD_RANGE_METERS = 700;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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

export function useWatchBridge({nav, voice, t, onExit}: Options): void {
  const navRef = useRef(nav);
  const voiceRef = useRef(voice);
  const tRef = useRef(t);
  const onExitRef = useRef(onExit);
  navRef.current = nav;
  voiceRef.current = voice;
  tRef.current = t;
  onExitRef.current = onExit;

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

    const sendSnapshot = (key: string): boolean => {
      const cached = snapshotRef.current;
      if (!cached || cached.key !== key) return false;
      void WatchBridge.send({
        v: 1,
        type: "snap",
        key,
        data: cached.data,
        width: cached.width,
        height: cached.height,
      }).catch(() => undefined);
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

      snapshotInFlightRef.current = true;
      void captureJunctionSnapshot(current.mapRef, step.at)
        .then((snapshot) => {
          if (!mountedRef.current || !snapshot) {
            if (!snapshot) snapshotFailedAtRef.current = Date.now();
            return;
          }
          snapshotRef.current = {key, ...snapshot};
          void WatchBridge.send({
            v: 1,
            type: "snap",
            key,
            data: snapshot.data,
            width: snapshot.width,
            height: snapshot.height,
          }).catch(() => undefined);
        })
        .finally(() => {
          snapshotInFlightRef.current = false;
        });
    };

    const sendNow = (): void => {
      if (!mountedRef.current || !enabledRef.current) return;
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
        etaSec,
        remainingMeters: remaining,
        rerouting: current.rerouting,
        arrived: current.arrived,
        snapKey: snapKey || undefined,
        hazardId: hazard?.id,
        hazardType: hazard?.type,
        hazardMeters: hazard ? Math.round(hazard.meters) : undefined,
        steps
      };
      void WatchBridge.send(payload).catch(() => undefined);
      if (snapKey) captureJunction(idx, snapKey, toGo, false);
    };

    const bootstrap = async (): Promise<void> => {
      try {
        const granted = await WatchBridge.requestPermission();
        if (!mountedRef.current) return;
        if (!granted) return;
        enabledRef.current = true;
        try {
          const installed = await WatchBridge.isWatchAppInstalled();
          if (installed) await WatchBridge.launchWatchApp("pages/index");
        } catch {
          // The watch app may not be installed yet; messages still work once it is.
        }
        sendNow();
      } catch {
        enabledRef.current = false;
      }
    };

    const handleCommand = (data: string): void => {
      let action = "";
      let key = "";
      try {
        const parsed: unknown = JSON.parse(data);
        if (isRecord(parsed) && parsed.type === "cmd" && typeof parsed.action === "string") action = parsed.action;
        if (isRecord(parsed) && typeof parsed.key === "string") key = parsed.key;
      } catch {
        return;
      }
      if (!action) return;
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
      if (typeof event?.data === "string") handleCommand(event.data);
    });
    connectionSub = addWatchConnectionListener((event) => {
      enabledRef.current = !!event?.connected;
      if (event?.connected) {
        sendNow();
        const key = currentKeyRef.current;
        if (key) sendSnapshot(key);
      }
    });

    void bootstrap();
    const interval = setInterval(sendNow, SEND_INTERVAL_MS);
    return () => {
      mountedRef.current = false;
      clearInterval(interval);
      messageSub?.remove();
      connectionSub?.remove();
      void WatchBridge.disconnect().catch(() => undefined);
    };
  }, []);
}
