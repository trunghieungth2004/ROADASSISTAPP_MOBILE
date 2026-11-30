# watch-bridge

Expo native module for the Xiaomi Wearable SDK link used by the RoadAssist
companion watch app.

## Xiaomi SDK

The upstream SDK is `libs/xms-wearable-lib_1.4_release.aar`. Android Gradle
Plugin 9 rejects direct local `.aar` dependencies in an Android library that is
itself packaged as an AAR, so the build uses the extracted
`libs/xms-wearable-lib_1.4_release.jar`. The original AAR is kept in `libs/` for
provenance.

The AAR's manifest `<queries>` entries are copied into
`src/main/AndroidManifest.xml`, and its ProGuard rules are in
`consumer-rules.pro`.
