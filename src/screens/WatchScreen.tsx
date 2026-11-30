import {useCallback, useEffect, useRef, useState} from "react";
import {Pressable, ScrollView, StyleSheet, View} from "react-native";
import {MaterialIcons} from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import {useFocusEffect, useNavigation} from "@react-navigation/native";
import {useSafeAreaInsets} from "react-native-safe-area-context";
import {AppText as Text} from "../components/ui/AppText";
import ScreenContainer from "../components/ui/ScreenContainer";
import Snack from "../components/ui/Snack";
import {snackBottom} from "../components/ui/snackOffset";
import {useStrings} from "../context/LanguageContext";
import {useAppMode} from "../context/ThemeContext";
import {themeForMode} from "../theme";
import {addWatchConnectionListener, addWatchMessageListener, WatchBridge} from "watch-bridge";
import {clearWatchLogs, getWatchLogs, pushWatchLog, subscribeWatchLogs, watchLogsText, type WatchLogEntry} from "./navigation/watchLog";

type Notice = {text: string; error?: boolean};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function WatchScreen() {
  const {t} = useStrings();
  const navigation = useNavigation();
  const scheme = useAppMode();
  const theme = themeForMode(scheme);
  const insets = useSafeAreaInsets();
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [permission, setPermission] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  const [logs, setLogs] = useState<WatchLogEntry[]>(() => getWatchLogs());
  const refreshingRef = useRef(false);
  const lastConnectedRef = useRef<boolean | null>(null);

  useEffect(() => {
    navigation.setOptions({title: t.watch.title});
  }, [navigation, t]);

  useEffect(() => subscribeWatchLogs(setLogs), []);

  const refresh = useCallback(async (): Promise<void> => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    try {
      const id = await WatchBridge.getNodeId();
      setNodeId(id);
      setBridgeError(null);
      if (!id) {
        setInstalled(null);
        return;
      }
      const appInstalled = await WatchBridge.isWatchAppInstalled().catch(() => null);
      setInstalled(appInstalled);
    } catch (error) {
      setNodeId(null);
      setInstalled(null);
      setBridgeError(errorText(error));
    } finally {
      refreshingRef.current = false;
    }
  }, []);

  useFocusEffect(useCallback(() => {
    void refresh();
  }, [refresh]));

  useEffect(() => {
    if (nodeId) return undefined;
    const timer = setInterval(() => {
      void refresh();
    }, 4000);
    return () => clearInterval(timer);
  }, [nodeId, refresh]);

  useEffect(() => {
    const messageSub = addWatchMessageListener((event) => {
      if (typeof event?.data !== "string") return;
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (parsed && typeof parsed === "object" && (parsed as {type?: unknown}).type === "log") {
          const log = parsed as {event?: unknown; detail?: unknown};
          let detail = "";
          if (log.detail !== undefined) {
            try {
              detail = ` ${JSON.stringify(log.detail)}`;
            } catch {
              detail = "";
            }
          }
          pushWatchLog(`[Watch] ${typeof log.event === "string" ? log.event : "log"}${detail}`);
        }
      } catch {
        // Not a JSON log line; ignore it in the watch panel.
      }
    });
    const connectionSub = addWatchConnectionListener((event) => {
      pushWatchLog(`[WatchBridge] connection ${JSON.stringify(event)}`);
      const next = !!event?.connected;
      if (lastConnectedRef.current === next) return;
      lastConnectedRef.current = next;
      if (next) {
        void refresh();
      } else {
        setNodeId(null);
        setInstalled(null);
      }
    });
    return () => {
      messageSub.remove();
      connectionSub.remove();
    };
  }, [refresh]);

  const ensureNode = async (): Promise<string | null> => {
    try {
      const id = await WatchBridge.getNodeId();
      if (!id) {
        setBridgeError(null);
        setNotice({text: t.watch.connectFirst, error: true});
        return null;
      }
      setBridgeError(null);
      return id;
    } catch (error) {
      const message = errorText(error);
      setBridgeError(message);
      setNotice({text: `${t.watch.bridgeError} ${message}`, error: true});
      return null;
    }
  };

  const onGrant = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const id = await ensureNode();
      if (!id) return;
      const granted = await WatchBridge.requestPermission();
      setPermission(granted);
      setNotice({text: granted ? t.watch.granted : t.watch.permissionDenied, error: !granted});
      await refresh();
    } catch (error) {
      setNotice({text: `${t.watch.permissionDenied} ${errorText(error)}`, error: true});
    } finally {
      setBusy(false);
    }
  };

  const onOpen = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const id = await ensureNode();
      if (!id) return;
      const granted = await WatchBridge.requestPermission();
      setPermission(granted);
      if (!granted) {
        setNotice({text: t.watch.permissionDenied, error: true});
        return;
      }
      await WatchBridge.launchWatchApp("pages/index");
      pushWatchLog("[WatchBridge] launch pages/index requested");
      setNotice({text: t.watch.opened});
    } catch (error) {
      setNotice({text: `${t.watch.openFailed} ${errorText(error)}`, error: true});
    } finally {
      setBusy(false);
    }
  };

  const onCopyLogs = async (): Promise<void> => {
    const text = watchLogsText(logs);
    if (!text) {
      setNotice({text: t.watch.logsEmpty, error: true});
      return;
    }
    await Clipboard.setStringAsync(text);
    setNotice({text: t.watch.copied});
  };

  const connected = nodeId !== null;
  const statusValue = connected ? t.watch.connected : t.watch.disconnected;
  const installedValue = installed === null ? t.watch.unknown : installed ? t.watch.installed : t.watch.notInstalled;
  const permissionValue = permission === null ? t.watch.unknown : permission ? t.watch.granted : t.watch.notGranted;
  const logText = logs.length > 0
    ? logs.slice(-80).map((line) => `[${new Date(line.at).toLocaleTimeString()}] ${line.text}`).join("\n")
    : t.watch.logsEmpty;

  return (
    <ScreenContainer>
      <ScrollView contentContainerStyle={[styles.scroll, {backgroundColor: theme.background}]}>
        <View style={[styles.card, {backgroundColor: theme.paper, borderColor: theme.border}]}>
          <View style={styles.head}>
            <View style={[styles.iconWrap, {backgroundColor: theme.primary}]}>
              <MaterialIcons name="watch" size={26} color="#fff" />
            </View>
            <View style={styles.headText}>
              <Text style={[styles.title, {color: theme.text}]}>{t.watch.title}</Text>
              <Text style={[styles.hint, {color: theme.muted}]}>{t.watch.subtitle}</Text>
            </View>
            <View style={[styles.pill, {backgroundColor: connected ? theme.success : theme.danger}]}>
              <Text style={styles.pillText}>{statusValue}</Text>
            </View>
          </View>
          <View style={[styles.divider, {backgroundColor: theme.divider}]} />
          <View style={styles.row}>
            <MaterialIcons name="link" size={20} color={theme.primary} />
            <Text style={[styles.rowLabel, {color: theme.text}]}>{t.watch.status}</Text>
            <Text style={[styles.rowValue, {color: connected ? theme.success : theme.muted}]}>{statusValue}</Text>
          </View>
          <View style={[styles.divider, {backgroundColor: theme.divider}]} />
          <View style={styles.row}>
            <MaterialIcons name="system-update" size={20} color={theme.primary} />
            <Text style={[styles.rowLabel, {color: theme.text}]}>{t.watch.installed}</Text>
            <Text style={[styles.rowValue, {color: theme.muted}]}>{installedValue}</Text>
          </View>
          <View style={[styles.divider, {backgroundColor: theme.divider}]} />
          <View style={styles.row}>
            <MaterialIcons name="verified-user" size={20} color={theme.primary} />
            <Text style={[styles.rowLabel, {color: theme.text}]}>{t.watch.permission}</Text>
            <Text style={[styles.rowValue, {color: theme.muted}]}>{permissionValue}</Text>
          </View>
          <View style={styles.buttonRow}>
            <Pressable style={[styles.primaryButton, {backgroundColor: theme.primary}, busy && styles.disabled]} disabled={busy} onPress={() => void onOpen()} accessibilityRole="button" accessibilityLabel={t.watch.open}>
              <MaterialIcons name="open-in-new" size={18} color="#fff" />
              <Text style={styles.primaryText}>{busy ? t.watch.opening : t.watch.open}</Text>
            </Pressable>
            <Pressable style={[styles.secondaryButton, {borderColor: theme.border}]} onPress={() => void refresh()} accessibilityRole="button" accessibilityLabel={t.watch.refresh}>
              <MaterialIcons name="refresh" size={18} color={theme.primary} />
              <Text style={[styles.secondaryText, {color: theme.text}]}>{t.watch.refresh}</Text>
            </Pressable>
          </View>
          <View style={styles.buttonRow}>
            <Pressable style={[styles.secondaryButton, {borderColor: theme.border}]} onPress={() => void onGrant()} accessibilityRole="button" accessibilityLabel={t.watch.grant}>
              <MaterialIcons name="verified-user" size={18} color={theme.primary} />
              <Text style={[styles.secondaryText, {color: theme.text}]}>{t.watch.grant}</Text>
            </Pressable>
            <Pressable style={[styles.secondaryButton, {borderColor: theme.border}]} onPress={() => navigation.navigate("Diagnostics" as never)} accessibilityRole="button" accessibilityLabel={t.watch.diagnostics}>
              <MaterialIcons name="bug-report" size={18} color={theme.primary} />
              <Text style={[styles.secondaryText, {color: theme.text}]}>{t.watch.diagnostics}</Text>
            </Pressable>
          </View>
          {bridgeError ? <Text style={[styles.warning, {color: theme.danger}]}>{t.watch.bridgeError} {bridgeError}</Text> : null}
          {!connected ? <Text style={[styles.warning, {color: theme.muted}]}>{t.watch.connectHint}</Text> : null}
          {installed === false ? <Text style={[styles.warning, {color: theme.danger}]}>{t.watch.notInstalledHint}</Text> : null}
        </View>

        <View style={[styles.card, {backgroundColor: theme.paper, borderColor: theme.border}]}>
          <View style={styles.logHead}>
            <Text style={[styles.sectionTitle, {color: theme.text}]}>{t.watch.logs}</Text>
            <Text style={[styles.logCount, {color: theme.muted}]}>{logs.length}</Text>
          </View>
          <View style={styles.logActions}>
            <Pressable style={[styles.secondaryButton, {borderColor: theme.border}]} onPress={() => void onCopyLogs()} accessibilityRole="button" accessibilityLabel={t.watch.copy}>
              <MaterialIcons name="content-copy" size={18} color={theme.primary} />
              <Text style={[styles.secondaryText, {color: theme.text}]}>{t.watch.copy}</Text>
            </Pressable>
            <Pressable style={[styles.secondaryButton, {borderColor: theme.border}]} onPress={() => { clearWatchLogs(); setNotice(null); }} accessibilityRole="button" accessibilityLabel={t.watch.clear}>
              <MaterialIcons name="delete-outline" size={18} color={theme.danger} />
              <Text style={[styles.secondaryText, {color: theme.danger}]}>{t.watch.clear}</Text>
            </Pressable>
          </View>
          <View style={[styles.logBox, {backgroundColor: theme.background, borderColor: theme.border}]}>
            <Text style={[styles.logText, {color: theme.muted}]}>{logText}</Text>
          </View>
        </View>

        <View style={[styles.card, {backgroundColor: theme.paper, borderColor: theme.border}]}>
          <View style={styles.firmwareHead}>
            <MaterialIcons name="description" size={22} color={theme.primary} />
            <Text style={[styles.sectionTitle, {color: theme.text}]}>{t.watch.firmware}</Text>
          </View>
          <Text style={[styles.body, {color: theme.muted}]}>{t.watch.firmwareHint}</Text>
          <Text style={[styles.path, {color: theme.primary}]}>{t.watch.firmwarePath}</Text>
          <Text style={[styles.body, {color: theme.muted}]}>{t.watch.firmwareNote}</Text>
        </View>
      </ScrollView>
      <Snack
        message={notice?.text ?? null}
        severity={notice?.error ? "error" : "confirm"}
        bottom={snackBottom(insets.bottom)}
        accentColor={theme.primary}
        dangerColor={theme.danger}
        onHide={() => setNotice(null)}
      />
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  scroll: {padding: 16, gap: 12},
  card: {borderWidth: 1, borderRadius: 16, overflow: "hidden"},
  head: {flexDirection: "row", alignItems: "center", gap: 12, padding: 16},
  iconWrap: {width: 48, height: 48, borderRadius: 16, alignItems: "center", justifyContent: "center"},
  headText: {flex: 1, gap: 2},
  title: {fontSize: 18, fontWeight: "700"},
  hint: {fontSize: 12},
  pill: {borderRadius: 999, paddingVertical: 5, paddingHorizontal: 10},
  pillText: {color: "#fff", fontSize: 11, fontWeight: "700"},
  divider: {height: 1, marginHorizontal: 16},
  row: {flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 13, paddingHorizontal: 16},
  rowLabel: {flex: 1, fontSize: 14, fontWeight: "500"},
  rowValue: {fontSize: 13, fontWeight: "600"},
  buttonRow: {flexDirection: "row", gap: 8, paddingHorizontal: 16, paddingBottom: 12},
  primaryButton: {flex: 1, borderRadius: 12, paddingVertical: 11, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6},
  primaryText: {color: "#fff", fontSize: 13, fontWeight: "700"},
  secondaryButton: {flex: 1, borderWidth: 1, borderRadius: 12, paddingVertical: 10, paddingHorizontal: 10, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6},
  secondaryText: {fontSize: 12, fontWeight: "600"},
  disabled: {opacity: 0.6},
  warning: {fontSize: 12, paddingHorizontal: 16, paddingBottom: 12},
  logHead: {flexDirection: "row", alignItems: "center", gap: 8, padding: 16, paddingBottom: 8},
  sectionTitle: {flex: 1, fontSize: 15, fontWeight: "700"},
  logCount: {fontSize: 12},
  logActions: {flexDirection: "row", gap: 8, paddingHorizontal: 16, paddingBottom: 8},
  logBox: {borderTopWidth: 1, borderBottomWidth: 1, padding: 12, minHeight: 120, maxHeight: 260},
  logText: {fontSize: 11, fontFamily: "monospace"},
  firmwareHead: {flexDirection: "row", alignItems: "center", gap: 8, padding: 16, paddingBottom: 6},
  body: {fontSize: 12, paddingHorizontal: 16, paddingBottom: 8},
  path: {fontSize: 12, fontFamily: "monospace", paddingHorizontal: 16, paddingBottom: 8},
});
