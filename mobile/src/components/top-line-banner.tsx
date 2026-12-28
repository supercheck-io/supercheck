import { Pressable, StyleSheet, View } from "react-native";

import { ChevronRight, CircleAlert, CircleCheck, CircleX, Clock, Eye, Globe, Megaphone, Siren, Sparkles, TriangleAlert, WifiOff, Wrench } from "@/components/icons";
import { Button, Txt, type Icon } from "@/components/ui";
import { initials } from "@/lib/on-call";
import { TOUCH, useColors, type ColorName } from "@/lib/theme";
import { sentence, type TopLine, type TopLineKind, type TopLineTone } from "@/lib/top-line";

const TONE: Record<TopLineTone, [wash: ColorName, text: ColorName]> = {
  failure: ["failureWash", "failureText"],
  warning: ["warningWash", "warningText"],
  success: ["successWash", "successText"],
  planned: ["purpleWash", "purple"],
  neutral: ["muted", "mutedText"],
};
const ICON: Record<TopLineKind, Icon> = {
  not_live: WifiOff, checks_stopped: Clock, incident: Siren, watching: Eye, down: CircleX, service: CircleX, unknown: TriangleAlert, nothing_watched: Globe,
  pending: Clock, planned: Wrench, nobody_on_call: TriangleAlert, job_failed: TriangleAlert, unchecked: Clock, open_update: Megaphone, clear: CircleCheck,
};

export type BannerButton = { label: string; onPress: () => void; busy?: boolean };

/** What needs this person, in the web home page's words. A newer server may name a kind or tone this app does not know. */
export function TopLineBanner({ line, now, userId, buttons, onOpen }: { line: TopLine; now: number; userId: string | undefined; buttons: BannerButton[]; /** Makes the title open what it is about, so that one button is left: the next step. */ onOpen?: () => void }) {
  const colors = useColors();
  const [wash, text] = TONE[line.tone] ?? TONE.neutral;
  const Kind = ICON[line.kind] ?? CircleAlert;
  return (
    <View style={[styles.box, { backgroundColor: colors[wash] }]}>
      <View style={styles.state}>
        <Kind size={17} color={colors[text]} />
        <Txt kind="strong" color={text} style={styles.fill}>{sentence(line.state, now)}</Txt>
      </View>
      {onOpen ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`Open ${sentence(line.title, now)}`} onPress={onOpen} style={({ pressed }) => [styles.open, pressed && styles.pressed]}>
          <Txt kind="title" numberOfLines={3} style={styles.title}>{sentence(line.title, now)}</Txt>
          <ChevronRight size={22} color={colors[text]} />
        </Pressable>
      ) : <Txt kind="title" numberOfLines={3} accessibilityRole="header">{sentence(line.title, now)}</Txt>}
      <Txt style={styles.text}>{sentence(line.text, now)}</Txt>
      {line.cause ? (
        <View style={styles.cause}>
          <Sparkles size={16} color={colors.ai} />
          <Txt kind="small" numberOfLines={4} style={styles.fill}><Txt kind="strong">Likely cause, from AI: </Txt>{line.cause}</Txt>
        </View>
      ) : null}
      {buttons.length ? (
        <View style={styles.buttons}>
          {buttons.map((button, index) => <Button key={button.label} {...button} primary={index === 0} share />)}
        </View>
      ) : null}
      {line.pager?.map((person, index) => {
        const name = person.id !== null && person.id === userId ? "You" : person.name;
        const note = sentence(person.note, now);
        return (
          <View key={index} accessible accessibilityLabel={`${name}, ${note}`} style={styles.person}>
            <View style={[styles.avatar, { backgroundColor: colors.card }]}>
              <Txt kind="badge" maxFontSizeMultiplier={1.2}>{initials(person.name)}</Txt>
            </View>
            <View style={styles.fill}>
              <Txt kind="strong" numberOfLines={2}>{name}</Txt>
              <Txt kind="small" color="mutedText">{note}</Txt>
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { marginHorizontal: -18, paddingHorizontal: 18, paddingVertical: 22 },
  fill: { flex: 1, minWidth: 0 },
  state: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 },
  open: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: TOUCH },
  title: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
  text: { marginTop: 8 },
  cause: { flexDirection: "row", gap: 8, marginTop: 10 },
  buttons: { flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 16 },
  person: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 14 },
  avatar: { width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center" },
});
