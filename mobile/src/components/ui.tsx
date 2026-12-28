import { useState, type ComponentType, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, StyleSheet, Switch, Text, useWindowDimensions, View, type StyleProp, type TextProps, type ViewStyle } from "react-native";

import { ChevronDown, ChevronRight, ChevronUp } from "@/components/icons";
import type { Tone } from "@/lib/labels";
import { MAX_TEXT_SCALE, TEXT, TOUCH, useColors, type ColorName, type Colors } from "@/lib/theme";

export type Icon = ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;

export function Txt({ kind = "body", color = "text", style, ...props }: TextProps & { kind?: keyof typeof TEXT; color?: ColorName }) {
  const colors = useColors();
  return <Text maxFontSizeMultiplier={MAX_TEXT_SCALE} {...props} style={[TEXT[kind], { color: colors[color] }, style]} />;
}

export function Heading({ children, first }: { children: ReactNode; first?: boolean }) {
  return <Txt kind="heading" accessibilityRole="header" style={[styles.heading, first && styles.firstHeading]}>{children}</Txt>;
}

/** A group of rows with one line between them. */
export function List({ children }: { children: ReactNode }) {
  const colors = useColors();
  return <View style={[styles.list, { backgroundColor: colors.card }]}>{children}</View>;
}

export type RowProps = {
  title: string;
  detail?: string;
  left?: ReactNode;
  right?: ReactNode;
  /** Shown on the right, or below the words when the text is large, so that they keep their width. */
  badge?: ReactNode;
  onPress?: () => void;
  first?: boolean;
  danger?: boolean;
  disabled?: boolean;
  selected?: boolean;
  /** For a row that opens below itself. */
  expanded?: boolean;
  /** Below the words, inside the row. */
  below?: ReactNode;
  /** Lines of `detail` before it is cut off. */
  lines?: number;
  /** Spoken instead of the title and detail, when `right` holds something a screen reader has to say. */
  label?: string;
};

export function Row({ title, detail, left, right, badge, onPress, first, danger, disabled, selected, expanded, below, lines = 2, label }: RowProps) {
  const colors = useColors();
  // Large text needs more lines for the same words.
  const large = useWindowDimensions().fontScale > 1.3;
  const extra = large ? 2 : 0;
  const content = (
    <>
      {left ? <View style={styles.rowIcon}>{left}</View> : null}
      <View style={styles.fill}>
        <Txt kind="strong" numberOfLines={2 + extra} color={danger ? "failureText" : "text"}>{title}</Txt>
        {detail ? <Txt kind="small" color="mutedText" numberOfLines={lines + extra}>{detail}</Txt> : null}
        {below}
        {large && badge ? <View style={styles.badgeBelow}>{badge}</View> : null}
      </View>
      {large ? null : badge}
      {right === undefined && !badge && onPress ? <ChevronRight size={18} color={colors.mutedText} /> : right}
    </>
  );
  const line = first ? null : { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border };
  if (!onPress) return <View style={[styles.row, line]} {...(label ? { accessible: true, accessibilityLabel: label } : {})}>{content}</View>;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label ?? [title, detail].filter(Boolean).join(", ")}
      accessibilityState={{ disabled, selected, expanded }}
      disabled={disabled}
      onPress={onPress}
      android_ripple={{ color: colors.border }}
      style={({ pressed }) => [styles.row, line, disabled && styles.disabled, pressed && Platform.OS !== "android" && { backgroundColor: colors.muted }]}
    >
      {content}
    </Pressable>
  );
}

export function SwitchRow({ title, detail, value, onChange, first, disabled }: { title: string; detail?: string; value: boolean; onChange: (value: boolean) => void; first?: boolean; disabled?: boolean }) {
  const colors = useColors();
  return (
    <Row
      title={title}
      detail={detail}
      first={first}
      right={
        <Switch
          value={value}
          onValueChange={onChange}
          disabled={disabled}
          accessibilityLabel={title}
          accessibilityHint={detail}
          trackColor={{ true: colors.success, false: colors.border }}
          thumbColor="#ffffff"
          // The browser preview draws its own colour otherwise.
          {...(Platform.OS === "web" ? { activeThumbColor: "#ffffff" } : {})}
        />
      }
    />
  );
}

type ButtonProps = { label: string; onPress: () => void; primary?: boolean; icon?: Icon; busy?: boolean; disabled?: boolean; danger?: boolean; /** Beside a title. */ small?: boolean; /** Shares a row with other buttons, or takes a row of its own when the text is large. */ share?: boolean; style?: StyleProp<ViewStyle> };

export function Button({ label, onPress, primary, icon: IconComponent, busy, disabled, danger, small, share, style }: ButtonProps) {
  const colors = useColors();
  const textScale = Math.min(useWindowDimensions().fontScale, MAX_TEXT_SCALE);
  const color = primary ? colors.onPrimary : danger ? colors.failureText : colors.text;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ busy, disabled: disabled || busy }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => [styles.button, { backgroundColor: primary ? colors.primary : colors.secondary }, small && styles.smallButton, share && { flexGrow: 1, flexShrink: 1, flexBasis: 120 * textScale }, (pressed || disabled || busy) && styles.dim, style]}
    >
      {busy ? <ActivityIndicator size="small" color={color} /> : IconComponent ? <IconComponent size={18} color={color} /> : null}
      <Txt kind="strong" numberOfLines={2} style={{ color, flexShrink: 1, textAlign: "center" }}>{label}</Txt>
    </Pressable>
  );
}

export function IconButton({ label, icon: IconComponent, onPress }: { label: string; icon: Icon; onPress: () => void }) {
  const colors = useColors();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => [styles.iconButton, pressed && styles.dim]}>
      <IconComponent size={22} color={colors.text} />
    </Pressable>
  );
}

/** The largest text in a row of options, so that short words still fit. */
const SEGMENT_SCALE = 1.4;

export function Segments<T extends string>({ label, options, value, onChange }: { label: string; options: readonly (readonly [T, string])[]; value: T; onChange: (value: T) => void }) {
  const colors = useColors();
  const textScale = Math.min(useWindowDimensions().fontScale, SEGMENT_SCALE);
  // Many options go on a second row when the text is large.
  const basis = options.length > 3 ? 52 * textScale : 0;
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={[styles.segments, { backgroundColor: colors.secondary }]}>
      {options.map(([key, text]) => {
        const selected = key === value;
        return (
          <Pressable
            key={key}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            aria-checked={selected}
            accessibilityLabel={text}
            onPress={() => onChange(key)}
            // With the frame around it, the full height of a touch target.
            hitSlop={{ top: 3, bottom: 3 }}
            style={[styles.segment, { flexBasis: basis }, selected && { backgroundColor: colors.selected }]}
          >
            <Txt kind="badge" numberOfLines={1} color={selected ? "text" : "mutedText"} maxFontSizeMultiplier={SEGMENT_SCALE}>{text}</Txt>
          </Pressable>
        );
      })}
    </View>
  );
}

const BADGE: Record<Tone, [background: keyof Colors, text: keyof Colors]> = {
  failure: ["failureWash", "failureText"],
  warning: ["warningWash", "warningText"],
  success: ["successWash", "successText"],
  blue: ["blueWash", "blue"],
  purple: ["purpleWash", "purple"],
  cyan: ["cyanWash", "cyan"],
  neutral: ["muted", "text"],
};

export function Badge({ label, tone }: { label: string; tone: Tone }) {
  const colors = useColors();
  const [background, text] = BADGE[tone];
  return (
    <View style={[styles.badge, { backgroundColor: colors[background] }]}>
      <Txt kind="badge" color={text} numberOfLines={1}>{label}</Txt>
    </View>
  );
}

export function Dot({ color }: { color: ColorName }) {
  return <View style={[styles.dot, { backgroundColor: useColors()[color] }]} />;
}

/** An error in full can fill several screens: the first lines say what broke, the rest is one tap away. */
export function ErrorText({ text, muted }: { text: string; muted?: boolean }) {
  const colors = useColors();
  const [all, setAll] = useState(false);
  const long = text.length > 300 || text.trim().split("\n").length > 6;
  return (
    <View>
      <Txt kind="small" color={muted ? "mutedText" : "text"} selectable numberOfLines={long && !all ? 5 : undefined}>{text}</Txt>
      {long ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: all }} onPress={() => setAll(!all)} hitSlop={8} style={({ pressed }) => [styles.more, pressed && styles.dim]}>
          <Txt kind="badge">{all ? "Show less" : "Show the full error"}</Txt>
          {all ? <ChevronUp size={15} color={colors.mutedText} /> : <ChevronDown size={15} color={colors.mutedText} />}
        </Pressable>
      ) : null}
    </View>
  );
}

/** Label and value pairs below a detail. */
export function Facts({ rows }: { rows: (readonly [string, string | null | undefined])[] }) {
  const colors = useColors();
  const shown = rows.filter(([, value]) => value);
  if (!shown.length) return null;
  return (
    <View style={styles.facts}>
      {shown.map(([name, value]) => (
        <View key={name} accessible accessibilityLabel={`${name}: ${value}`} style={[styles.fact, { borderBottomColor: colors.border }]}>
          <Txt kind="small" color="mutedText">{name}</Txt>
          <Txt kind="small" style={styles.factValue}>{value}</Txt>
        </View>
      ))}
    </View>
  );
}

export function Empty({ title, text, children }: { title: string; text?: string; children?: ReactNode }) {
  return (
    <View style={styles.empty}>
      <Txt kind="strong" style={styles.center}>{title}</Txt>
      {text ? <Txt color="mutedText" style={styles.center}>{text}</Txt> : null}
      {children}
    </View>
  );
}

export const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  center: { textAlign: "center" },
  heading: { marginTop: 26, marginBottom: 10 },
  firstHeading: { marginTop: 4 },
  list: { borderRadius: 14, overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 60, paddingHorizontal: 14, paddingVertical: 10 },
  rowIcon: { minWidth: 22, alignItems: "center" },
  disabled: { opacity: 0.55 },
  dim: { opacity: 0.6 },
  button: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, minHeight: 50, paddingHorizontal: 10, paddingVertical: 10, borderRadius: Platform.OS === "android" ? 25 : 13 },
  smallButton: { minHeight: TOUCH, paddingHorizontal: 14, paddingVertical: 6 },
  iconButton: { width: TOUCH, height: TOUCH, alignItems: "center", justifyContent: "center" },
  segments: { flexDirection: "row", flexWrap: "wrap", borderRadius: 10, padding: 3 },
  segment: { flexGrow: 1, flexShrink: 1, minHeight: TOUCH - 6, borderRadius: 8, alignItems: "center", justifyContent: "center", paddingHorizontal: 1 },
  badge: { borderRadius: 7, paddingHorizontal: 8, paddingVertical: 3, flexShrink: 0 },
  badgeBelow: { alignSelf: "flex-start", marginTop: 6 },
  dot: { width: 9, height: 9, borderRadius: 5 },
  more: { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 32, alignSelf: "flex-start" },
  facts: { marginTop: 16 },
  fact: { flexDirection: "row", justifyContent: "space-between", gap: 16, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  factValue: { flexShrink: 1, textAlign: "right" },
  empty: { alignItems: "center", gap: 6, paddingVertical: 64, paddingHorizontal: 20 },
});
