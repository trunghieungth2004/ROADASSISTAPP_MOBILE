import {EventEmitter, requireNativeModule} from "expo-modules-core";

type WatchBridgeNative = {
  getNodeId(): Promise<string | null>;
  requestPermission(): Promise<boolean>;
  send(payload: Record<string, unknown>): Promise<void>;
  isWatchAppInstalled(): Promise<boolean>;
  launchWatchApp(uri?: string): Promise<void>;
  disconnect(): Promise<void>;
};

export type WatchMessageEvent = {data: string};
export type WatchConnectionEvent = {connected: boolean; name?: string; error?: string};

type Events = {
  message: (event: WatchMessageEvent) => void;
  connection: (event: WatchConnectionEvent) => void;
};

type Subscription = {remove: () => void};

let native: WatchBridgeNative | null = null;

function getNative(): WatchBridgeNative {
  if (!native) native = requireNativeModule<WatchBridgeNative>("WatchBridge");
  return native;
}

function makeEmitter() {
  return new EventEmitter<Events>(getNative() as never);
}

type Emitter = ReturnType<typeof makeEmitter>;
let emitter: Emitter | null = null;

function getEmitter(): Emitter {
  if (!emitter) emitter = makeEmitter();
  return emitter;
}

export const WatchBridge = {
  getNodeId: async (): Promise<string | null> => getNative().getNodeId(),
  requestPermission: async (): Promise<boolean> => getNative().requestPermission(),
  send: async (payload: object): Promise<void> => getNative().send(payload as Record<string, unknown>),
  isWatchAppInstalled: async (): Promise<boolean> => getNative().isWatchAppInstalled(),
  launchWatchApp: async (uri = ""): Promise<void> => getNative().launchWatchApp(uri),
  disconnect: async (): Promise<void> => {
    try {
      await getNative().disconnect();
    } catch {
      // Native module is unavailable outside the Android app.
    }
  }
};

export function addWatchMessageListener(listener: (event: WatchMessageEvent) => void): Subscription {
  try {
    return getEmitter().addListener("message", listener);
  } catch {
    return {remove: () => undefined};
  }
}

export function addWatchConnectionListener(listener: (event: WatchConnectionEvent) => void): Subscription {
  try {
    return getEmitter().addListener("connection", listener);
  } catch {
    return {remove: () => undefined};
  }
}
