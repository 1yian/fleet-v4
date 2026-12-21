import { Box, Text } from "../elements.ts";
import { TextAttributes } from "@opentui/core";
import type { FleetTheme } from "../theme.ts";
import { SplitBorderChars } from "../theme.ts";

export interface ToastState {
  readonly id: number;
  readonly title?: string;
  readonly message: string;
  readonly variant: "info" | "success" | "warning" | "error";
}

export function ToastOverlay(props: {
  readonly toast: ToastState | null;
  readonly theme: FleetTheme;
  readonly maxWidth: number;
  readonly onDismiss: () => void;
}) {
  if (!props.toast) return null;
  const { toast, theme } = props;
  const accent =
    toast.variant === "success"
      ? theme.success
      : toast.variant === "warning"
        ? theme.warning
        : toast.variant === "error"
          ? theme.error
          : theme.primary;

  return (
    <Box
      position="absolute"
      zIndex={2600}
      bottom={2}
      right={2}
      maxWidth={Math.max(28, Math.min(56, props.maxWidth - 6))}
      border={["left", "right"]}
      borderColor={accent}
      customBorderChars={SplitBorderChars}
      onMouseUp={props.onDismiss}
    >
      <Box
        width="100%"
        paddingLeft={2}
        paddingRight={2}
        paddingTop={1}
        paddingBottom={1}
        backgroundColor={theme.backgroundElement}
        flexDirection="column"
      >
        {toast.title ? (
          <Box flexDirection="row" justifyContent="space-between" gap={2}>
            <Text fg={theme.text} attributes={TextAttributes.BOLD}>
              {toast.title}
            </Text>
            <Text fg={theme.textMuted}>x</Text>
          </Box>
        ) : null}
        <Text fg={toast.title ? theme.textMuted : theme.text} wrapMode="word">
          {toast.message}
        </Text>
      </Box>
    </Box>
  );
}
