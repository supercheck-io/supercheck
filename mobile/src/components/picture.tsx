import { useState } from "react";
import { ActivityIndicator, Image, Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button, Txt } from "@/components/ui";
import { usePicture } from "@/lib/queries";
import { useColors } from "@/lib/theme";

/** A failed test's screenshot. A tap opens it full screen, where it can be zoomed on iOS. */
export function Picture({ path, caption }: { path: string; caption: string }) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const picture = usePicture(path);
  const [open, setOpen] = useState(false);
  if (picture.isError) return <Txt kind="small" color="mutedText">The screenshot could not be loaded.</Txt>;
  return (
    <View style={styles.block}>
      <Pressable accessibilityRole="imagebutton" accessibilityLabel={`${caption}. Opens full screen.`} disabled={!picture.data} onPress={() => setOpen(true)} style={[styles.frame, { backgroundColor: colors.card, borderColor: colors.border }]}>
        {picture.data ? <Image source={{ uri: picture.data }} resizeMode="contain" style={styles.image} /> : <ActivityIndicator color={colors.mutedText} />}
      </Pressable>
      <Txt kind="small" color="mutedText">{caption}</Txt>
      {open && picture.data ? (
        <Modal visible animationType="fade" onRequestClose={() => setOpen(false)} supportedOrientations={["portrait", "landscape"]}>
          <View style={[styles.full, { paddingTop: insets.top, paddingBottom: insets.bottom + 12 }]}>
            <ScrollView maximumZoomScale={5} minimumZoomScale={1} contentContainerStyle={styles.zoom}>
              <Image source={{ uri: picture.data }} resizeMode="contain" style={styles.image} accessibilityLabel={caption} />
            </ScrollView>
            <Button label="Close" onPress={() => setOpen(false)} style={styles.close} />
          </View>
        </Modal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  block: { gap: 8 },
  frame: { aspectRatio: 16 / 9, borderRadius: 12, borderWidth: 1, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  image: { width: "100%", height: "100%" },
  full: { flex: 1, backgroundColor: "#000000" },
  zoom: { flex: 1 },
  close: { marginHorizontal: 18 },
});
