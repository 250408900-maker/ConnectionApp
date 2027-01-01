import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";

// The name comes from the other device, so it must not be able to change the
// folder the file is written to.
export function safeFileName(name: string) {
  const cleaned = name.replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "").trim();
  return cleaned || "file";
}

function base64ToBlob(base64: string, mimeType: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

/** Stores a received file and returns a URI that can be played or opened. */
export async function saveReceivedFile(base64: string, fileName: string, mimeType: string) {
  if (Platform.OS === "web") {
    // expo-file-system has no storage on web; keep it in memory instead.
    return URL.createObjectURL(base64ToBlob(base64, mimeType));
  }
  const path = `${FileSystem.documentDirectory}${Date.now()}-${encodeURIComponent(safeFileName(fileName))}`;
  await FileSystem.writeAsStringAsync(path, base64, { encoding: FileSystem.EncodingType.Base64 });
  return path;
}

export function downloadOnWeb(uri: string, fileName: string) {
  const link = document.createElement("a");
  link.href = uri;
  link.download = safeFileName(fileName);
  document.body.appendChild(link);
  link.click();
  link.remove();
}
