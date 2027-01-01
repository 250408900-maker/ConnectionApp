import { Modal, Pressable, StyleSheet, Text, View, type AlertButton } from "react-native";

import { DashboardColors as C, DashboardRadii as R } from "@/constants/dashboard-theme";
import { dismissDialog, useCurrentDialog } from "@/lib/dialog";

// Renders showDialog() requests on web. On native the queue is always empty.
export function DialogHost() {
  const dialog = useCurrentDialog();
  if (!dialog) return null;

  function press(button?: AlertButton) {
    dismissDialog(dialog!.id);
    button?.onPress?.();
  }

  const cancel = dialog.buttons.find((button) => button.style === "cancel");

  return (
    <Modal visible transparent animationType="none" onRequestClose={() => press(cancel)}>
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <Text style={styles.title}>{dialog.title}</Text>
          {dialog.message ? <Text style={styles.message}>{dialog.message}</Text> : null}
          <View style={styles.buttons}>
            {dialog.buttons.map((button, index) => (
              <Pressable
                key={`${button.text}-${index}`}
                accessibilityRole="button"
                style={styles.button}
                onPress={() => press(button)}
              >
                <Text
                  style={[
                    styles.buttonText,
                    button.style === "cancel" && { color: C.textMuted },
                    button.style === "destructive" && { color: C.danger },
                  ]}
                >
                  {button.text}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    backgroundColor: "rgba(0,0,0,0.65)",
  },
  card: {
    width: "100%",
    maxWidth: 380,
    padding: 20,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: R.md,
  },
  title: { color: C.text, fontSize: 17, fontWeight: "700" },
  message: { color: C.textMuted, fontSize: 14, lineHeight: 20, marginTop: 8 },
  buttons: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, marginTop: 20 },
  button: { paddingVertical: 10, paddingHorizontal: 14 },
  buttonText: { color: C.accent, fontSize: 14, fontWeight: "600" },
});
