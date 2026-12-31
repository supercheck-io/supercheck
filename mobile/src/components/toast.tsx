import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { AccessibilityInfo, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Txt } from "@/components/ui";
import { errorText, unclear } from "@/lib/api";
import { useColors } from "@/lib/theme";

type Message = { text: string; failed: boolean };
const ToastContext = createContext<{ message: Message | null; show: (message: Message) => void }>({ message: null, show: () => undefined });

/** A short confirmation or error over the screen, also read out. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState<Message | null>(null);
  const show = useCallback((next: Message) => {
    setMessage(next);
    AccessibilityInfo.announceForAccessibility(next.text);
  }, []);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(null), message.failed ? 6_000 : 3_000);
    return () => clearTimeout(timer);
  }, [message]);
  return (
    <ToastContext value={useMemo(() => ({ message, show }), [message, show])}>
      {children}
      <ToastView />
    </ToastContext>
  );
}

/** Shows the current message. A sheet needs its own: the system draws it above everything in the app. */
export function ToastView() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { message } = useContext(ToastContext);
  if (!message) return null;
  return (
    <View pointerEvents="none" style={[styles.place, { top: insets.top + 8 }]}>
      <View style={[styles.toast, { backgroundColor: message.failed ? colors.failureWash : colors.primary }]}>
        <Txt kind="strong" color={message.failed ? "failureText" : "onPrimary"}>{message.text}</Txt>
      </View>
    </View>
  );
}

export function useToast() {
  const { show } = useContext(ToastContext);
  return useMemo(
    () => ({
      done: (text: string) => show({ text, failed: false }),
      warn: (text: string) => show({ text, failed: true }),
      /** Without a clear answer the change may have been made, so it never says that it was not. */
      failed: (error: unknown) => show({ text: unclear(error) ? "We could not confirm that this went through. Check before you try again." : errorText(error), failed: true }),
    }),
    [show],
  );
}

const styles = StyleSheet.create({
  place: { position: "absolute", left: 16, right: 16, alignItems: "center" },
  toast: { borderRadius: 13, paddingHorizontal: 16, paddingVertical: 12, maxWidth: 520 },
});
