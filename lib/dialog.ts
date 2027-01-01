import { useSyncExternalStore } from "react";
import { Alert, Platform, type AlertButton } from "react-native";

// React Native Web ships Alert.alert as an empty function, so on web every
// dialog (and every button inside one) silently did nothing. Native keeps the
// system alert; web queues the dialog for <DialogHost /> to render.

export type DialogRequest = {
  id: number;
  title: string;
  message?: string;
  buttons: AlertButton[];
};

let queue: DialogRequest[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function showDialog(title: string, message?: string, buttons?: AlertButton[]) {
  if (Platform.OS !== "web") {
    Alert.alert(title, message, buttons);
    return;
  }
  queue = [...queue, { id: nextId++, title, message, buttons: buttons ?? [{ text: "OK" }] }];
  emit();
}

export function dismissDialog(id: number) {
  queue = queue.filter((dialog) => dialog.id !== id);
  emit();
}

const getCurrent = () => queue[0] ?? null;
const getServerCurrent = () => null;

export function useCurrentDialog() {
  return useSyncExternalStore(subscribe, getCurrent, getServerCurrent);
}
