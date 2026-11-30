import {Dimensions, Image} from "react-native";
import {ImageManipulator, SaveFormat} from "expo-image-manipulator";
import type {MapRef} from "@maplibre/maplibre-react-native";

export type JunctionSnapshot = {
  data: string;
  width: number;
  height: number;
};

const TARGET_WIDTH = 400;
const TARGET_HEIGHT = 225;
const MAX_CROP_WIDTH = 1280;

function imageSize(uri: string): Promise<{width: number; height: number}> {
  return new Promise((resolve, reject) => {
    Image.getSize(
      uri,
      (width, height) => resolve({width, height}),
      (error) => reject(error),
    );
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Grab the live MapLibre viewport, crop a landscape frame around the upcoming
 * maneuver and return a small JPEG that can travel over the watch link.
 */
export async function captureJunctionSnapshot(
  mapRef: {current: MapRef | null},
  at: [number, number] | undefined,
): Promise<JunctionSnapshot | null> {
  const map = mapRef.current;
  if (!map) {
    console.warn("[WatchSnapshot] no map ref");
    return null;
  }

  try {
    const [fileUri, projected] = await Promise.all([
      map.createStaticMapImage({output: "file"}),
      at ? map.project(at).catch(() => null) : Promise.resolve(null),
    ]);

    const size = await imageSize(fileUri);
    if (size.width < 2 || size.height < 2) {
      console.warn("[WatchSnapshot] invalid image size", size);
      return null;
    }

    const cropWidth = Math.min(size.width, MAX_CROP_WIDTH);
    const cropHeight = Math.min(size.height, Math.round((cropWidth * TARGET_HEIGHT) / TARGET_WIDTH));
    const screen = Dimensions.get("window");
    const scale = screen.width > 0 ? size.width / screen.width : 1;
    const anchorX = projected ? projected[0] * scale : size.width / 2;
    const anchorY = projected ? projected[1] * scale : size.height / 2;
    const originX = clamp(anchorX - cropWidth / 2, 0, Math.max(0, size.width - cropWidth));
    const originY = clamp(anchorY - cropHeight * 0.62, 0, Math.max(0, size.height - cropHeight));

    const context = ImageManipulator.manipulate(fileUri)
      .crop({
        originX: Math.round(originX),
        originY: Math.round(originY),
        width: Math.round(cropWidth),
        height: Math.round(cropHeight),
      })
      .resize({width: TARGET_WIDTH, height: TARGET_HEIGHT});
    const image = await context.renderAsync();
    const result = await image.saveAsync({
      base64: true,
      compress: 0.5,
      format: SaveFormat.JPEG,
    });
    if (!result.base64) {
      console.warn("[WatchSnapshot] no base64 result");
      return null;
    }
    console.log("[WatchSnapshot] ok", {
      bytes: result.base64.length,
      width: result.width,
      height: result.height,
      crop: {originX: Math.round(originX), originY: Math.round(originY), cropWidth: Math.round(cropWidth), cropHeight: Math.round(cropHeight)},
    });
    return {data: result.base64, width: result.width, height: result.height};
  } catch (error) {
    console.warn("[WatchSnapshot] failed", error);
    return null;
  }
}
