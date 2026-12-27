import type { ReactNode } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, StyleSheet, TextInput, View, type TextInputProps } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ToastView } from "@/components/toast";
import { Txt } from "@/components/ui";
import { MAX_TEXT_SCALE, TEXT, useColors } from "@/lib/theme";

/** A question or a short form over the current screen. A tap outside or Back closes it. */
export function Sheet({ title, text, onClose, children }: { title: string; text?: string; onClose: () => void; children: ReactNode }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  return (
    <Modal transparent visible animationType="fade" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <KeyboardAvoidingView style={styles.fill} behavior={Platform.OS === "ios" ? "padding" : "height"}>
        <Pressable style={styles.veil} onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" />
        <View accessibilityViewIsModal style={[styles.sheet, { backgroundColor: colors.sheet, paddingBottom: Math.max(insets.bottom, 18) }]}>
          {/* Another title is another page of the sheet: it starts at its top. */}
          <ScrollView key={title} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
            <Txt kind="title" style={styles.title} accessibilityRole="header">{title}</Txt>
            {text ? <Txt color="mutedText">{text}</Txt> : null}
            {children}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
      <ToastView />
    </Modal>
  );
}

export function Field({ label, ...props }: TextInputProps & { label: string }) {
  const colors = useColors();
  return (
    <View style={styles.field}>
      <Txt kind="small" color="mutedText">{label}</Txt>
      <TextInput
        accessibilityLabel={label}
        maxFontSizeMultiplier={MAX_TEXT_SCALE}
        placeholderTextColor={colors.mutedText}
        selectionColor={colors.blue}
        {...props}
        style={[TEXT.body, styles.input, props.multiline && styles.multiline, { color: colors.text, backgroundColor: colors.card, borderColor: colors.border }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, justifyContent: "flex-end", alignItems: "center" },
  veil: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(0,0,0,0.5)" },
  sheet: { width: "100%", maxWidth: 680, maxHeight: "88%", borderTopLeftRadius: 22, borderTopRightRadius: 22, paddingHorizontal: 18 },
  content: { gap: 12, paddingTop: 22, paddingBottom: 4 },
  title: { fontSize: 21, lineHeight: 27 },
  field: { gap: 6 },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 11, minHeight: 48 },
  multiline: { minHeight: 104, textAlignVertical: "top" },
});
